import { describe, expect, it, vi } from "vitest";
import {
  useDaemonServiceTestLifecycle,
  codexEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

describe("Codex and Grok Build service lifecycle", () => {
  const {
    makeTempDir, setTaskObservedAtForTests, stateStoreMetricsForTests, getProjects, getGlobalColor,
    processEvent, acknowledgeCurrentTask, currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it.each(["ui_user_ack", "codex_desktop_view_ack"])("retains the first Codex desktop confirmation for two hours with %s", ack => {
    vi.useFakeTimers({toFake: ["Date"]});
    const now = Date.now();
    const base = {agent: "codex-desktop", task_id: "00000006-0000-4000-8000-000000000006", platform: "macos" as const,
      project_id: "fixture-codex", client_surface: "desktop" as const};
    const hook = (name: string, status: string, offset: number, turn: string) => processEvent({...base,
      source: "codex_hook_" + name, status, codex_turn_id: turn.repeat(64),
      timestamp: new Date(now + offset).toISOString().replace("Z", "000001Z")});
    try {
      const task = () => getProjects().data?.[0]?.tasks[0];
      expect(hook("user_prompt_submit", "running", -3, "a").ok).toBe(true);
      expect(hook("stop", "waiting_confirm", -1, "a").ok).toBe(true);
      const done = task()!;
      const view = {project_id: base.project_id, agent: base.agent, task_id: base.task_id, platform: base.platform,
        source: ack, status: "confirmed", completion_id: done.completion_id, expected_generation: done.generation};
      expect(processEvent(view).ok).toBe(true);
      expect(task()?.current_status).toBe("confirmed");
      const generation = task()?.generation;
      vi.setSystemTime(now + 119 * 60_000);
      expect(processEvent(view).ok).toBe(false);
      expect(hook("stop", "waiting_confirm", 0, "a").ok).toBe(true);
      expect(task()?.generation).toBe(generation);
      vi.setSystemTime(now + 120 * 60_000);
      expect(task()).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it.each(["codex_hook_user_prompt_submit", "codex_hook_pre_model_request"])("applies a future Codex completion that arrived before %s without finishing the current turn", source => {
    const base = {agent: "codex-desktop", task_id: "00000006-0000-4000-8000-000000000006", project_id: "codex-reorder",
      platform: "macos" as const, client_surface: "desktop" as const};
    const prefix = new Date(Date.now() - 1000).toISOString().slice(0, -1);
    const submit = {...base, status: "running", source: "codex_hook_user_prompt_submit"};
    expect(processEvent({...submit, timestamp: prefix + "000001Z", codex_turn_id: "a".repeat(64)}).ok).toBe(true);
    const stop = {...base, source: "codex_hook_stop", status: "waiting_confirm", codex_turn_id: "b".repeat(64), timestamp: prefix + "000003Z"};
    expect(processEvent(stop).data?.state_changed).toBe(false);
    expect(getProjects().data?.[0].tasks[0].current_status).toBe("running");
    expect(processEvent({...submit, source, codex_turn_id: stop.codex_turn_id, timestamp: prefix + "000002Z"}).ok).toBe(true);
    expect(getProjects().data?.[0].tasks[0].current_status).toBe("waiting_confirm");
  });

  it("only Codex Hooks can advance an existing thread, including after a delayed cold-start observation", () => {
    vi.useFakeTimers({toFake: ["Date"]});
    const base = {agent: "codex-desktop", task_id: "00000006-0000-4000-8000-000000000006", project_id: "codex-trust",
      platform: "macos" as const, client_surface: "desktop" as const};
    const task = () => getProjects().data?.[0]?.tasks[0];
    const advance = () => {
      vi.setSystemTime(Date.now() + 1000);
      return new Date().toISOString();
    };
    const log = (status: string, completion?: string) => processEvent({...base, status, timestamp: advance(),
      source: completion ? "codex_desktop_unread" : "codex-desktop-adapter", completion_id: completion, expected_generation: task()?.generation});
    const hook = (source: string, status: string, turn: string) => processEvent({...base, status, source,
      timestamp: advance().replace("Z", "000001Z"), codex_turn_id: turn.repeat(64)});
    try {
      expect(log("running").data?.state_changed).toBe(false);
      expect(task()).toBeUndefined();
      expect(hook("codex_hook_stop", "waiting_confirm", "a").ok).toBe(true);
      expect(task()?.current_status).toBe("waiting_confirm");
      expect(hook("codex_hook_user_prompt_submit", "running", "b").ok).toBe(true);
      expect(task()?.current_status).toBe("running");
      expect(log("waiting_confirm", "1".repeat(64)).ok).toBe(true);
      expect(task()?.current_status).toBe("running");
      expect(log("waiting_confirm", "2".repeat(64)).data?.state_changed).toBe(false);
      expect(hook("codex_hook_stop", "waiting_confirm", "b").ok).toBe(true);
      expect(task()?.current_status).toBe("waiting_confirm");
    } finally { vi.useRealTimers(); }
  });

  it("rejects old Codex turn and terminal instance events after a surface switch", () => {
    const base = {agent: "codex-desktop", task_id: "00000006-0000-4000-8000-000000000006", project_id: "codex-order",
      platform: "macos" as const, client_surface: "terminal" as const, terminal_tty: "ttys001", codex_process_instance: "12:1800000000000"};
    const timestamp = (n: number) => new Date(Date.now() - 20).toISOString().replace("Z", n.toString().padStart(6, "0") + "Z");
    const begin = {...base, status: "running", source: "codex_hook_user_prompt_submit", timestamp: timestamp(1), codex_turn_id: "a".repeat(64)};
    expect(processEvent(begin).ok).toBe(true);
    const end = {...base, status: "inactive", source: "codex_hook_session_end", timestamp: timestamp(2)};
    expect(processEvent({...end, codex_process_instance: "12:1800000001000"}).ok).toBe(false);
    expect(processEvent({...end, terminal_tty: "ttys002"}).ok).toBe(false);
    const desktop = {...begin, client_surface: "desktop" as const, terminal_tty: undefined, codex_process_instance: undefined,
      codex_turn_id: "b".repeat(64), timestamp: timestamp(3)};
    expect(processEvent(desktop).ok).toBe(true);
    for (const [name, status] of [["stop", "waiting_confirm"], ["interrupt", "idle"], ["pre_tool_use", "waiting_input"]]) {
      expect(processEvent({...desktop, codex_turn_id: begin.codex_turn_id, source: "codex_hook_" + name, status, timestamp: timestamp(4)}).ok).toBe(true);
    }
    expect(processEvent({...end, timestamp: timestamp(5)}).ok).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0]).toMatchObject({client_surface: "desktop", current_status: "running"});
  });

  it.each(["pre_model_request", "post_tool_use"])("resumes a new Codex turn on %s even without a prompt hook", source => {
    const base = {agent: "codex-desktop", task_id: "00000008-0000-4000-8000-000000000008", project_id: "codex-resume",
      platform: "macos" as const, client_surface: "desktop" as const};
    const prefix = new Date(Date.now() - 1000).toISOString().slice(0, -1);
    const hook = (name: string, status: string, turn: string, tick: number) => processEvent({...base,
      source: "codex_hook_" + name, status, codex_turn_id: turn.repeat(64), timestamp: prefix + "00000" + tick + "Z"});
    const task = () => getProjects().data?.[0].tasks[0];
    expect(hook("user_prompt_submit", "running", "a", 1).ok).toBe(true);
    expect(hook("stop", "waiting_confirm", "a", 3).data?.task_completed).toBe(true);
    const first = task()!;
    expect(hook(source, "running", "b", 2).data?.state_changed).toBe(false);
    expect(task()?.generation).toBe(first.generation);
    expect(hook(source, "running", "b", 4).ok).toBe(true);
    expect(task()).toMatchObject({current_status: "running", current_color: "green"});
    expect(task()?.completion_id).toBeUndefined();
    expect(getGlobalColor()).toBe("green");
    expect(hook("stop", "waiting_confirm", "a", 5).data?.state_changed).toBe(false);
    expect(hook("stop", "waiting_confirm", "b", 6).data?.task_completed).toBe(true);
    expect(hook(source, "running", "a", 7).data?.state_changed).toBe(false);
    expect(task()).toMatchObject({current_status: "waiting_confirm", current_color: "yellow"});
    expect(task()?.completion_id).not.toBe(first.completion_id);
  });

  it("does not replay an earlier Codex Stop after the same turn resumes and uses a tool", () => {
    const base = {agent: "codex-desktop", task_id: "00000008-0000-4000-8000-000000000008", project_id: "codex-resume",
      platform: "macos" as const, client_surface: "desktop" as const, codex_turn_id: "a".repeat(64)};
    const prefix = new Date(Date.now() - 1000).toISOString().slice(0, -1);
    const hook = (name: string, status: string, tick: number) => processEvent({...base,
      source: "codex_hook_" + name, status, timestamp: prefix + "00000" + tick + "Z"});
    hook("user_prompt_submit", "running", 1);
    expect(hook("stop", "waiting_confirm", 2).data?.task_completed).toBe(true);
    hook("pre_model_request", "running", 3);
    hook("post_tool_use", "running", 5);
    expect(hook("stop", "waiting_confirm", 2).data?.state_changed).toBe(false);
    expect(getGlobalColor()).toBe("green");
    expect(hook("stop", "waiting_confirm", 4).data?.task_completed).toBe(true);
    expect(getGlobalColor()).toBe("yellow");
  });

  it("resumes running on Codex PostToolUse from waiting states and tolerates async helper timestamp jitter", () => {
    const base = {
      agent: "codex-desktop", task_id: "00000008-0000-4000-8000-000000000008", project_id: "codex-post-tool",
      platform: "macos" as const, client_surface: "desktop" as const,
    };
    const ts = (n: number) => new Date(Date.now() - 20).toISOString().replace("Z", n.toString().padStart(6, "0") + "Z");
    const turnA = "a".repeat(64);
    // Standalone PostToolUse without an active turn is ignored.
    expect(processEvent({...base, source: "codex_hook_post_tool_use", status: "running", codex_turn_id: turnA, timestamp: ts(1)}).data?.state_changed).toBe(false);
    // Desktop SessionStart does not create phantom idle rows (prevents internal guardian/subagent leaks).
    expect(processEvent({...base, source: "codex_hook_session_start", status: "idle", timestamp: ts(5)}).data?.state_changed).toBe(false);
    expect(getProjects().data).toHaveLength(0);
    // CLI terminal SessionStart still binds a terminal session row and tolerates minor timestamp jitter before Submit.
    const terminalBase = {
      ...base, task_id: "00000007-0000-4000-8000-000000000007", project_id: "codex-cli-session-start",
      client_surface: "terminal" as const, terminal_tty: "ttys003", codex_process_instance: "42:1796365586180",
    };
    expect(processEvent({...terminalBase, source: "codex_hook_session_start", status: "idle", timestamp: ts(5)}).data?.state_changed).toBe(true);
    expect(processEvent({...terminalBase, source: "codex_hook_user_prompt_submit", status: "running", codex_turn_id: turnA, timestamp: ts(4)}).data?.state_changed).toBe(true);
    expect(getProjects().data?.find(p => p.project_id === "codex-cli-session-start")?.tasks[0]?.current_status).toBe("running");
    expect(processEvent({...base, source: "codex_hook_user_prompt_submit", status: "running", codex_turn_id: turnA, timestamp: ts(4)}).data?.state_changed).toBe(true);
    expect(getProjects().data?.find(p => p.project_id === "codex-post-tool")?.tasks[0]?.current_status).toBe("running");
    // An explicit question needs the user until the tool has returned.
    expect(processEvent({...base, source: "codex_hook_pre_tool_use", status: "waiting_input", codex_turn_id: turnA, timestamp: ts(6)}).data?.state_changed).toBe(true);
    expect(getProjects().data?.find(p => p.project_id === "codex-post-tool")?.tasks[0]?.current_status).toBe("waiting_input");
    expect(processEvent({...base, source: "codex_hook_post_tool_use", status: "running", codex_turn_id: turnA, timestamp: ts(7)}).data?.state_changed).toBe(true);
    expect(getProjects().data?.find(p => p.project_id === "codex-post-tool")?.tasks[0]?.current_status).toBe("running");
    // Same-turn Stop with minor async jitter earlier than PostToolUse still completes the turn.
    expect(processEvent({...base, source: "codex_hook_stop", status: "waiting_confirm", codex_turn_id: turnA, timestamp: ts(6)}).data?.state_changed).toBe(true);
    expect(getProjects().data?.find(p => p.project_id === "codex-post-tool")?.tasks[0]?.current_status).toBe("waiting_confirm");
    // Trailing PostToolUse after Stop cannot overwrite waiting_confirm.
    expect(processEvent({...base, source: "codex_hook_post_tool_use", status: "running", codex_turn_id: turnA, timestamp: ts(9)}).data?.state_changed).toBe(false);
    expect(getProjects().data?.find(p => p.project_id === "codex-post-tool")?.tasks[0]?.current_status).toBe("waiting_confirm");
  });

  it("keeps Grok Build process events visible while running and hides them when inactive", () => {
    const projectPath = makeTempDir("cursor-project-");

    processEvent(grokBuildEvent({
      project_id: "cursor-project",
      project_name: "Grok Build Project",
      task_id: "grok-build-macos-process-5100",
      message: "Grok Build macOS 会话运行中",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
    }));

    let projects = getProjects().data ?? [];
    let project = projects.find((item) => item.project_id === "cursor-project");
    expect(project?.current_status).toBe("running");
    expect(project?.current_color).toBe("green");
    expect(project?.tasks[0]?.agent).toBe("grok-build");

    processEvent(grokBuildEvent({
      project_id: "cursor-project",
      project_name: "Grok Build Project",
      task_id: "grok-build-macos-process-5100",
      status: "inactive",
      message: "Grok Build macOS 会话已结束",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
      expected_generation: currentTaskGeneration(
        "cursor-project",
        "grok-build-macos-process-5100",
        "grok-build",
      ),
    }));

    projects = getProjects().data ?? [];
    project = projects.find((item) => item.project_id === "cursor-project");
    expect(project).toBeUndefined();
  });

  it("keeps Grok Build idle green instead of inferring completion confirmation", () => {
    const projectPath = makeTempDir("cursor-idle-project-");

    processEvent(grokBuildEvent({
      project_id: "cursor-idle-project",
      project_name: "Grok Build Idle Project",
      task_id: "grok-build-macos-agent-idle",
      message: "Grok Build Agent 会话运行中",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
    }));
    processEvent(grokBuildEvent({
      project_id: "cursor-idle-project",
      project_name: "Grok Build Idle Project",
      task_id: "grok-build-macos-agent-idle",
      status: "idle",
      message: "Grok Build macOS 已打开",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
    }));

    const project = getProjects().data?.find((item) => item.project_id === "cursor-idle-project");
    expect(project?.current_status).toBe("idle");
    expect(project?.current_color).toBe("green");
    expect(project?.tasks[0]?.current_status).toBe("idle");
    expect(project?.tasks[0]?.current_color).toBe("green");
  });

  it("keeps Grok Build attention yellow after a view receipt", () => {
    const projectPath = makeTempDir("cursor-attention-project-");

    processEvent(grokBuildEvent({
      project_id: "cursor-attention-project",
      project_name: "Grok Build Attention Project",
      task_id: "grok-build-macos-agent-attention",
      status: "needs_attention",
      message: "Grok Build Agent 等待计划确认",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
    }));
    processEvent(grokBuildEvent({
      project_id: "cursor-attention-project",
      project_name: "Grok Build Attention Project",
      task_id: "grok-build-macos-agent-attention",
      message: "Grok Build Agent 会话运行中",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
    }));

    let project = getProjects().data?.find((item) => item.project_id === "cursor-attention-project");
    expect(project?.current_status).toBe("needs_attention");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.last_message).toBe("Grok Build needs plan approval");

    expect(acknowledgeCurrentTask({
      project_id: "cursor-attention-project",
      project_name: "Grok Build Attention Project",
      task_id: "grok-build-macos-agent-attention",
      agent: "grok-build",
      message: "任务完成，已查看",
      cwd: projectPath,
      platform: "macos",
    })).toMatchObject({ok: false, error: "Stale acknowledgement"});
    processEvent(grokBuildEvent({
      project_id: "cursor-attention-project",
      project_name: "Grok Build Attention Project",
      task_id: "grok-build-macos-agent-attention",
      status: "needs_attention",
      message: "Grok Build Agent 等待计划确认",
      cwd: projectPath,
      source: "grok_build_macos_watcher",
    }));

    project = getProjects().data?.find((item) => item.project_id === "cursor-attention-project");
    expect(project?.current_status).toBe("needs_attention");
  });

  it("keeps Grok Build hook completion yellow until a new user prompt starts", () => {
    const projectPath = makeTempDir("grok-build-hook-project-");
    const common = {
      project_id: "grok-build-hook-project",
      project_name: "Grok Build Hook Project",
      task_id: "grok-build-hook-conversation-123",
      agent: "grok-build",
      cwd: projectPath,
      platform: "macos",
    } as const;

    processEvent({
      ...common,
      status: "running",
      message: "Grok Build Agent 开始处理请求",
      source: "grok_build_hook_user_prompt_submit",
    });
    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "Grok Build Agent 已完成，等待你查看",
      source: "grok_build_hook_stop",
    });
    processEvent({
      ...common,
      status: "running",
      message: "Grok Build Agent 会话运行中",
      source: "grok_build_hook_activity",
    });

    let project = getProjects().data?.find((item) => item.project_id === "grok-build-hook-project");
    expect(project?.current_status).toBe("waiting_confirm");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.last_message).toBe("New reply from Grok Build");

    processEvent({
      ...common,
      status: "running",
      message: "Grok Build Agent 开始处理请求",
      source: "grok_build_hook_user_prompt_submit",
    });

    project = getProjects().data?.find((item) => item.project_id === "grok-build-hook-project");
    expect(project?.current_status).toBe("running");
    expect(project?.current_color).toBe("green");
  });

  it("keeps Codex idle green instead of inferring completion confirmation", () => {
    const projectPath = makeTempDir("codex-idle-project-");

    processEvent({
      project_id: "codex-idle-project",
      project_name: "Codex Idle Project",
      task_id: "codex-thread",
      agent: "codex-desktop",
      status: "running",
      message: "Codex 正在运行",
      cwd: projectPath,
      platform: "macos",
    });
    processEvent({
      project_id: "codex-idle-project",
      project_name: "Codex Idle Project",
      task_id: "codex-thread",
      agent: "codex-desktop",
      status: "idle",
      message: "Codex 空闲",
      cwd: projectPath,
      platform: "macos",
    });

    const project = getProjects().data?.find((item) => item.project_id === "codex-idle-project");
    expect(project?.current_status).toBe("idle");
    expect(project?.current_color).toBe("green");
    expect(project?.tasks[0]?.current_status).toBe("idle");
    expect(project?.tasks[0]?.current_color).toBe("green");
  });

  it("keeps a clicked Codex completion confirmed without hiding a newer completion", () => {
    const projectPath = makeTempDir("codex-ack-project-");
    const oldCompletionId = "3".repeat(64);
    const newerCompletionId = "4".repeat(64);

    processEvent(codexEvent({
      project_id: "codex-ack-project",
      project_name: "Codex Ack Project",
      task_id: "codex-ack-thread",
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      cwd: projectPath,
      source: "codex_desktop_unread",
      completion_id: oldCompletionId,
    }));
    acknowledgeCurrentTask({
      project_id: "codex-ack-project",
      project_name: "Codex Ack Project",
      task_id: "codex-ack-thread",
      agent: "codex-desktop",
      message: "任务完成，已查看",
      cwd: projectPath,
      platform: "macos",
      completion_id: oldCompletionId,
    });
    processEvent(codexEvent({
      project_id: "codex-ack-project",
      project_name: "Codex Ack Project",
      task_id: "codex-ack-thread",
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      cwd: projectPath,
      source: "codex_desktop_unread",
      completion_id: oldCompletionId,
    }));

    let project = getProjects().data?.find((item) => item.project_id === "codex-ack-project");
    expect(project).toBeUndefined();

    processEvent(codexEvent({
      project_id: "codex-ack-project",
      project_name: "Codex Ack Project",
      task_id: "codex-ack-thread",
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      cwd: projectPath,
      source: "codex_desktop_unread",
      completion_id: newerCompletionId,
    }));

    project = getProjects().data?.find((item) => item.project_id === "codex-ack-project");
    expect(project?.current_status).toBe("waiting_confirm");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("waiting_confirm");
    expect(project?.tasks[0]?.current_color).toBe("yellow");
  });

  it("keeps stale Codex waiting confirmation visible until user acknowledgement", () => {
    const projectPath = makeTempDir("codex-stale-confirm-project-");

    processEvent({
      project_id: "codex-stale-confirm-project",
      project_name: "Codex Stale Confirm Project",
      task_id: "codex-stale-confirm-thread",
      agent: "codex-desktop",
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      cwd: projectPath,
      platform: "macos",
    });

    expect(setTaskObservedAtForTests(
      "codex-stale-confirm-project",
      "codex-stale-confirm-thread",
      "codex-desktop",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);

    const project = getProjects().data?.find((item) => item.project_id === "codex-stale-confirm-project");
    expect(project?.current_status).toBe("waiting_confirm");
    expect(project?.current_color).toBe("yellow");
    expect(project?.tasks[0]?.current_status).toBe("waiting_confirm");
    expect(project?.tasks[0]?.current_color).toBe("yellow");
  });

  it("keeps a project yellow when only one of two Codex threads was acknowledged", () => {
    const projectPath = makeTempDir("codex-multi-thread-confirm-project-");
    const firstCompletionId = "5".repeat(64);
    const secondCompletionId = "6".repeat(64);
    const common = {
      project_id: "codex-multi-thread-confirm-project",
      project_name: "Codex Multi Thread Confirm Project",
      agent: "codex-desktop",
      cwd: projectPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      task_id: "first-thread",
      status: "waiting_confirm",
      message: "第一个线程完成，等待确认",
      source: "codex_desktop_unread",
      completion_id: firstCompletionId,
    });
    processEvent({
      ...common,
      task_id: "second-thread",
      status: "waiting_confirm",
      message: "第二个线程完成，等待确认",
      source: "codex_desktop_unread",
      completion_id: secondCompletionId,
    });
    acknowledgeCurrentTask({
      ...common,
      task_id: "first-thread",
      message: "第一个线程已查看",
      completion_id: firstCompletionId,
    });
    processEvent({
      ...common,
      task_id: "first-thread",
      status: "waiting_confirm",
      message: "第一个线程完成，等待确认",
      source: "codex_desktop_unread",
      completion_id: firstCompletionId,
    });

    const project = getProjects().data?.find((item) => item.project_id === common.project_id);
    const firstTask = project?.tasks.find((task) => task.task_id === "first-thread");
    const secondTask = project?.tasks.find((task) => task.task_id === "second-thread");
    expect(project?.current_status).toBe("waiting_confirm");
    expect(project?.current_color).toBe("yellow");
    expect(firstTask).toBeUndefined();
    expect(secondTask?.current_status).toBe("waiting_confirm");
    expect(secondTask?.current_color).toBe("yellow");
  });

  it("suppresses a current completion only after explicit user acknowledgement", () => {
    const projectPath = makeTempDir("codex-user-ack-only-project-");
    const completionId = "e".repeat(64);
    const common = {
      project_id: "codex-user-ack-only-project",
      project_name: "Codex User Ack Only Project",
      task_id: "user-ack-only-thread",
      agent: "codex-desktop",
      cwd: projectPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "任务完成，等待确认",
      source: "codex_desktop_unread",
      completion_id: completionId,
    });
    const generationBeforeRejectedConfirmation = currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    );
    expect(processEvent({
      ...common,
      status: "confirmed",
      message: "非用户来源不得创建水位",
      source: "codex-desktop-adapter",
    })).toEqual({
      ok: false,
      error: "Invalid acknowledgement source",
    });
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);
    expect(currentTaskGeneration(
      common.project_id,
      common.task_id,
      common.agent,
    )).toBe(generationBeforeRejectedConfirmation);
    const task = getProjects().data
      ?.find((item) => item.project_id === common.project_id)
      ?.tasks.find((item) => item.task_id === common.task_id);
    expect(task?.current_status).toBe("waiting_confirm");
    expect(task?.current_color).toBe("yellow");
  });

  it("suppresses the same unread Codex lifecycle across watcher restart and preserves confirmed across passive idle until the next turn", () => {
    const projectPath = makeTempDir("codex-completion-identity-project-");
    const completionId = "a".repeat(64);
    const common = {
      project_id: "codex-completion-identity-project",
      project_name: "Codex Completion Identity Project",
      task_id: "0000000d-0000-4000-9000-00000000000d",
      agent: "codex-desktop",
      cwd: projectPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "Codex 有未读结果",
      source: "codex_desktop_unread",
      completion_id: completionId,
    });
    let task = getProjects().data
      ?.find((item) => item.project_id === common.project_id)
      ?.tasks.find((item) => item.task_id === common.task_id);
    expect(task?.completion_id).toBe(completionId);

    acknowledgeCurrentTask({
      ...common,
      message: "任务完成，已精确跳转确认",
      completion_id: completionId,
    });
    processEvent({
      ...common,
      status: "waiting_confirm",
      message: "Codex 有未读结果",
      source: "codex_desktop_unread",
      completion_id: completionId,
    });

    task = getProjects().data
      ?.find((item) => item.project_id === common.project_id)
      ?.tasks.find((item) => item.task_id === common.task_id);
    expect(task?.current_status).toBe("confirmed");
    expect(stateStoreMetricsForTests().acknowledgements).toBe(1);

    processEvent({
      ...common,
      status: "idle",
      message: "Codex 已连接",
      source: "codex-desktop-adapter",
    });
    expect(stateStoreMetricsForTests().acknowledgements).toBe(1);
    expect(processEvent({...common, source: "codex_hook_user_prompt_submit", status: "running",
      client_surface: "desktop", timestamp: new Date(Date.now() + 1).toISOString().replace("Z", "000000Z")}).ok).toBe(true);
    expect(stateStoreMetricsForTests().acknowledgements).toBe(0);
    expect(processEvent({...common, source: "codex_desktop_unread", status: "waiting_confirm",
      completion_id: completionId}).data?.state_changed).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0].current_status).toBe("running");
  });

  it("an unanchored cold-start completion cannot replace an acknowledged result", () => {
    const projectPath = makeTempDir("codex-new-completion-identity-project-");
    const common = {
      project_id: "codex-new-completion-identity-project",
      project_name: "Codex New Completion Identity Project",
      task_id: "0000000f-0000-4000-9000-00000000000f",
      agent: "codex-desktop",
      cwd: projectPath,
      platform: "macos" as const,
    };

    processEvent({
      ...common,
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "b".repeat(64),
    });
    acknowledgeCurrentTask({
      ...common,
      completion_id: "b".repeat(64),
    });
    processEvent({
      ...common,
      status: "waiting_confirm",
      source: "codex_desktop_unread",
      completion_id: "c".repeat(64),
    });

    const task = getProjects().data
      ?.find((item) => item.project_id === common.project_id)
      ?.tasks.find((item) => item.task_id === common.task_id);
    expect(task?.current_status).toBe("confirmed");
    expect(task?.completion_id).toBe("b".repeat(64));
    expect(getProjects().acknowledged_completions).toHaveLength(1);
    expect(stateStoreMetricsForTests().acknowledgements).toBe(1);
  });

  it("a stale recovery snapshot cannot migrate an acknowledged Codex thread", () => {
    const completionId = "f".repeat(64);
    const common = {
      task_id: "00000012-0000-4000-9000-000000000012",
      agent: "codex-desktop",
      platform: "macos" as const,
      source: "codex_desktop_unread",
      completion_id: completionId,
    };
    processEvent({
      ...common,
      project_id: "codex-ack-scope-a",
      project_name: "Codex Ack Scope A",
      status: "waiting_confirm",
    });
    acknowledgeCurrentTask({
      ...common,
      project_id: "codex-ack-scope-a",
      project_name: "Codex Ack Scope A",
    });
    processEvent({
      ...common,
      project_id: "codex-ack-scope-b",
      project_name: "Codex Ack Scope B",
      status: "waiting_confirm",
    });

    const project = getProjects().data
      ?.find((item) => item.project_id === "codex-ack-scope-b");
    expect(project).toBeUndefined();
    expect(getProjects().acknowledged_completions).toMatchObject([{project_id: "codex-ack-scope-a", completion_id: completionId}]);
  });

  it("keeps Codex adapter failures visible as red infrastructure status", () => {
    processEvent({
      project_id: "codex-signal-source",
      project_name: "Codex 状态源",
      task_id: "codex-signal-source",
      agent: "codex-desktop",
      status: "adapter_failed",
      message: "Codex 信号源异常：未找到状态库",
      platform: "macos",
    });

    const project = getProjects().data?.find((item) => item.project_id === "codex-signal-source");
    expect(project?.current_status).toBe("adapter_failed");
    expect(project?.current_color).toBe("red");
    expect(project?.tasks[0]?.current_status).toBe("adapter_failed");
    expect(project?.tasks[0]?.current_color).toBe("red");
  });

  it("retains Codex desktop app presence without a project and retires its exact generation", () => {
    const event = codexEvent({
      project_id: "codex-desktop-presence",
      project_name: "Codex",
      task_id: "codex-desktop-process-99867-f810f5e15dc200c9",
      status: "idle",
      cwd: "",
      message: "Codex 已打开",
    });
    expect(processEvent(event).ok).toBe(true);
    const task = getProjects().data?.find(project => project.project_id === event.project_id)?.tasks[0];
    expect(task?.current_status).toBe("idle");
    expect(task?.cwd).toBeUndefined();
    expect(getGlobalColor()).toBe("green");
    expect(processEvent({
      ...event, status: "inactive", expected_generation: task?.generation,
    }).ok).toBe(true);
    expect(getProjects().data?.some(project => project.project_id === event.project_id)).toBe(false);
  });

  it("keeps a running Codex task as the project representative when a newer idle task exists", () => {
    const projectPath = makeTempDir("mixed-codex-running-project-");

    processEvent({
      project_id: "mixed-codex-running-project",
      project_name: "Mixed Codex Running Project",
      task_id: "codex-process",
      agent: "codex-desktop",
      status: "running",
      message: "Codex 正在运行",
      cwd: projectPath,
      platform: "macos",
    });
    processEvent({
      project_id: "mixed-codex-running-project",
      project_name: "Mixed Codex Running Project",
      task_id: "claude-idle-task",
      agent: "claude-code",
      status: "idle",
      message: "Claude 空闲",
      cwd: projectPath,
      platform: "macos",
    });

    const project = getProjects().data?.find((item) => item.project_id === "mixed-codex-running-project");
    expect(project?.current_status).toBe("running");
    expect(project?.current_color).toBe("green");
    expect(project?.last_message).toBe("Codex is running");
  });
});
