import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  useDaemonServiceTestLifecycle,
  claudeEvent,
  claudeWatcherEvent,
  antigravityEvent,
  grokBuildEvent,
} from "./__tests__/event-factory.js";

describe("delegated workers and Antigravity subagent isolation", () => {
  const {
    makeTempDir, getProjects, getGlobalColor, processEvent, restart, runtime,
  } = useDaemonServiceTestLifecycle();

  it("folds delegated workers into one unambiguous running parent and surfaces blockers or ambiguous parents", () => {
    const parent = {
      project_id: "proj-main",
      project_name: "Main Repo",
      task_id: "claude-parent",
      agent: "claude-code",
      platform: "macos" as const,
      source: "claude_code_user_prompt_submit_hook",
      cwd: "/tmp/proj-main",
    };
    processEvent({ ...parent, status: "running", message: "Claude 开始处理请求" });

    // Same-project delegated Codex worker binds to the unique running parent
    const worker1 = {
      project_id: "proj-main",
      project_name: "Main Repo",
      task_id: "codex-cli-tty-ttys010-1111111111111111",
      agent: "codex-desktop",
      platform: "macos" as const,
      source: "codex-cli-adapter",
      cwd: "/tmp/proj-main",
      terminal_tty: "ttys010",
      orchestrator_agent: "claude-code" as const,
      delegation_origin: "agent_executor" as const,
    };
    const worker2 = {
      ...worker1,
      task_id: "codex-cli-tty-ttys011-2222222222222222",
      terminal_tty: "ttys011",
    };
    const added1 = processEvent({ ...worker1, status: "idle", message: "Codex CLI 已连接" });
    expect(added1.data?.state_changed).toBe(true);
    processEvent({ ...worker2, status: "idle", message: "Codex CLI 已连接" });

    // UI snapshot hides delegated child project and projects deduplicated delegated_agents on parent
    const uiProjects = getProjects().data ?? [];
    expect(uiProjects.map((p) => p.project_id)).toEqual(["proj-main"]);
    expect(uiProjects[0]?.tasks[0]?.delegated_agents).toEqual(["codex-desktop"]);

    // Watcher reconciliation snapshot still exposes delegated tasks with exact generation
    const watcherProjects = getProjects({ watcherLease: "codex-macos" }).data ?? [];
    const projectInWatcher = watcherProjects.find((p) => p.project_id === "proj-main");
    expect(projectInWatcher?.tasks).toHaveLength(3);
    const gen1 = projectInWatcher!.tasks.find((t) => t.task_id === worker1.task_id)!.generation!;
    const gen2 = projectInWatcher!.tasks.find((t) => t.task_id === worker2.task_id)!.generation!;

    // Retiring worker 1 keeps the Codex suffix while worker 2 is still alive
    processEvent({ ...worker1, status: "inactive", expected_generation: gen1 });
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual(["codex-desktop"]);

    // Parent intermediate running events (e.g. PostToolUse rotating generation) preserve live delegation
    processEvent({
      ...parent,
      source: "claude_code_post_tool_use_hook",
      status: "running",
      message: "执行中: Bash",
    });
    expect(getProjects().data?.map((p) => p.project_id)).toEqual(["proj-main"]);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual(["codex-desktop"]);

    // Provider-level Codex quota_blocked remains visible in UI & global red even while Codex CLI is delegated
    // (Private runtime config enforcement relies on POSIX 0600/uid/O_NOFOLLOW semantics.)
    if (process.platform !== "win32") {
      const configPath = path.join(makeTempDir("quota-fixture-"), "runtime.json");
      fs.writeFileSync(configPath, JSON.stringify({schemaVersion: 1, codex: {quotaNetworkAccessEnabled: true}}), {mode: 0o600});
      vi.stubEnv("CODING_LIGHT_RUNTIME_CONFIG_FILE", configPath);
      try {
        runtime().platformQuotas.observe({platform: "codex-desktop", sample: {windows: [], blocked: true}});
        expect(getGlobalColor()).toBe("red");
        expect(getProjects().quotas[0]?.status).toBe("quota_blocked");
        expect(getProjects().data?.flatMap(p => p.tasks).some(t => t.agent === "codex-desktop")).toBe(false);
        runtime().platformQuotas.observe({platform: "codex-desktop", clear: true});
      } finally { vi.unstubAllEnvs(); }
    }

    // Retiring worker 2 removes the suffix and flags state_changed
    const retired2 = processEvent({ ...worker2, status: "inactive", expected_generation: gen2 });
    expect(retired2.data?.state_changed).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toBeUndefined();

    // Delegated child normal completion is suppressed without firing a yellow reminder
    const cursorWorker = {
      project_id: "proj-main",
      project_name: "Main Repo",
      task_id: "grok-build-hook-delegated-1",
      agent: "grok-build",
      platform: "macos" as const,
      source: "grok_build_hook_activity",
      cwd: "/tmp/proj-main",
      orchestrator_agent: "claude-code" as const,
      delegation_origin: "agent_executor" as const,
    };
    processEvent({ ...cursorWorker, status: "running" });
    expect(getProjects().data?.[0]?.tasks).toHaveLength(1);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual(["grok-build"]);
    const cursorDone = processEvent({
      ...cursorWorker,
      source: "grok_build_hook_stop",
      status: "waiting_confirm",
    });
    expect(cursorDone.data?.task_completed).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toBeUndefined();
    expect(getGlobalColor()).toBe("green");

    // Blocking/error child immediately surfaces as independent visible actionable task
    processEvent({ ...cursorWorker, task_id: "grok-build-hook-delegated-2", status: "running" });
    processEvent({
      ...cursorWorker,
      task_id: "grok-build-hook-delegated-2",
      source: "grok_build_hook_attention",
      status: "waiting_input",
    });
    const surfaced = getProjects().data?.[0]?.tasks ?? [];
    expect(surfaced.some((t) => t.task_id === "grok-build-hook-delegated-2" && t.current_status === "waiting_input")).toBe(true);
    expect(getGlobalColor()).toBe("yellow");

    // Two concurrent running parents in the same project make ownership ambiguous -> keep child independent
    processEvent({ ...parent, task_id: "claude-parent-2", status: "running" });
    processEvent({ ...worker1, task_id: "codex-cli-tty-ttys012-3333333333333333", status: "idle" });
    expect(getProjects().data?.flatMap(p => p.tasks).some(t => t.task_id === "codex-cli-tty-ttys012-3333333333333333")).toBe(true);
  });

  it("folds same-project multi-repo delegation uniquely while rejecting cross-repo/same-repo ambiguity and unbound completion suppression", () => {
    // Scenario 1: Claude A runs in proj-a, Claude B runs in proj-b.
    // A delegated Grok Build worker in proj-b uniquely matches proj-b's single running parent.
    processEvent(claudeEvent({
      project_id: "proj-a",
      project_name: "Repo A",
      task_id: "claude-a",
      cwd: "/tmp/proj-a",
    }));
    processEvent(claudeEvent({
      project_id: "proj-b",
      project_name: "Repo B",
      task_id: "claude-b",
      cwd: "/tmp/proj-b",
    }));
    const delegatedInB = {
      project_id: "proj-b",
      project_name: "Repo B",
      task_id: "grok-build-hook-same-b",
      agent: "grok-build",
      platform: "macos" as const,
      source: "grok_build_hook_activity",
      cwd: "/tmp/proj-b",
      orchestrator_agent: "claude-code" as const,
      delegation_origin: "agent_executor" as const,
    };
    processEvent({ ...delegatedInB, status: "running" });
    const projB = getProjects().data?.find((p) => p.project_id === "proj-b");
    expect(projB?.tasks.some((t) => t.task_id === "grok-build-hook-same-b")).toBe(false);
    expect(projB?.tasks.find((t) => t.task_id === "claude-b")?.delegated_agents).toEqual(["grok-build"]);

    // Cross-repo child in proj-c while BOTH proj-a and proj-b run is ambiguous -> stays independent
    const delegatedInC = {
      project_id: "proj-c",
      project_name: "Repo C",
      task_id: "grok-build-hook-cross-c",
      agent: "grok-build",
      platform: "macos" as const,
      source: "grok_build_hook_activity",
      cwd: "/tmp/proj-c",
      orchestrator_agent: "claude-code" as const,
      delegation_origin: "agent_executor" as const,
    };
    processEvent({ ...delegatedInC, status: "running" });
    const projC = getProjects().data?.find((p) => p.project_id === "proj-c");
    expect(projC?.tasks.some((t) => t.task_id === "grok-build-hook-cross-c")).toBe(true);

    // Completion of an unbound child MUST NOT be swallowed even if one parent exits later
    processEvent(claudeEvent({
      project_id: "proj-a",
      project_name: "Repo A",
      task_id: "claude-a",
      source: "claude_code_session_end_hook",
      status: "inactive",
    }));
    const done = processEvent({
      ...delegatedInC,
      source: "grok_build_hook_stop",
      status: "waiting_confirm",
    });
    expect(done.data?.task_completed).toBe(true);
    expect(
      getProjects().data?.find((p) => p.project_id === "proj-c")
        ?.tasks.some((t) => t.task_id === "grok-build-hook-cross-c" && t.current_status === "waiting_confirm"),
    ).toBe(true);

    // Unbound direct completion event never suppresses yellow reminder on-the-fly
    const coldCompletion = processEvent(grokBuildEvent({
      project_id: "proj-b",
      project_name: "Repo B",
      task_id: "grok-build-hook-cold-stop",
      source: "grok_build_hook_stop",
      status: "waiting_confirm",
      cwd: "/tmp/proj-b",
      orchestrator_agent: "claude-code",
      delegation_origin: "agent_executor",
    }));
    expect(coldCompletion.data?.task_completed).toBe(true);
  });

  it("never re-claims orphaned children onto another running parent or across a new user turn", () => {
    const parentB = {
      project_id: "proj-b",
      project_name: "Repo B",
      task_id: "claude-b",
      agent: "claude-code",
      platform: "macos" as const,
      source: "claude_code_user_prompt_submit_hook",
      cwd: "/tmp/proj-b",
    };
    const parentA = {
      project_id: "proj-a",
      project_name: "Repo A",
      task_id: "claude-a",
      agent: "claude-code",
      platform: "macos" as const,
      source: "claude_code_user_prompt_submit_hook",
      cwd: "/tmp/proj-a",
    };
    const child = {
      project_id: "proj-b",
      project_name: "Repo B",
      task_id: "grok-build-hook-child",
      agent: "grok-build",
      platform: "macos" as const,
      source: "grok_build_hook_activity",
      cwd: "/tmp/proj-b",
      orchestrator_agent: "claude-code" as const,
      delegation_origin: "agent_executor" as const,
    };

    // Bind child to sole running parent B, then start unrelated parent A
    processEvent({ ...parentB, status: "running" });
    processEvent({ ...child, status: "running" });
    expect(getProjects().data?.find((p) => p.project_id === "proj-b")?.tasks[0]?.delegated_agents).toEqual(["grok-build"]);
    processEvent({ ...parentA, status: "running" });

    // Parent B finishes -> child MUST surface independently and NEVER re-attach to A
    processEvent({ ...parentB, source: "claude_code_stop_hook", status: "waiting_confirm" });
    const afterBStop = getProjects().data ?? [];
    expect(afterBStop.find((p) => p.project_id === "proj-a")?.tasks[0]?.delegated_agents).toBeUndefined();
    expect(afterBStop.find((p) => p.project_id === "proj-b")?.tasks.some((t) => t.task_id === "grok-build-hook-child")).toBe(true);

    // Even a subsequent intermediate event from the released child must not re-attach to A
    processEvent({ ...child, status: "running" });
    expect(getProjects().data?.find((p) => p.project_id === "proj-a")?.tasks[0]?.delegated_agents).toBeUndefined();
    expect(getProjects().data?.find((p) => p.project_id === "proj-b")?.tasks.some((t) => t.task_id === "grok-build-hook-child")).toBe(true);

    // New user turn (UserPromptSubmit) on a bound parent releases the child from the previous turn
    restart();
    processEvent({ ...parentA, status: "running" });
    const child2 = { ...child, project_id: "proj-a", project_name: "Repo A", cwd: "/tmp/proj-a", task_id: "grok-build-hook-child-2" };
    processEvent({ ...child2, status: "running" });
    expect(getProjects().data?.find((p) => p.project_id === "proj-a")?.tasks[0]?.delegated_agents).toEqual(["grok-build"]);
    processEvent({ ...parentA, status: "running", message: "新一轮请求" });
    const afterNewTurn = getProjects().data?.find((p) => p.project_id === "proj-a")?.tasks ?? [];
    expect(afterNewTurn.find((t) => t.task_id === "claude-a")?.delegated_agents).toBeUndefined();
    expect(afterNewTurn.some((t) => t.task_id === "grok-build-hook-child-2")).toBe(true);

    // Bound -> waiting_input -> parent stops or starts new turn -> child resumes running MUST NOT be re-claimed
    restart();
    processEvent({ ...parentB, status: "running" });
    processEvent({ ...child, status: "running" });
    expect(getProjects().data?.find((p) => p.project_id === "proj-b")?.tasks[0]?.delegated_agents).toEqual(["grok-build"]);
    processEvent({ ...child, source: "grok_build_hook_attention", status: "waiting_input" });
    processEvent({ ...parentA, status: "running" });
    processEvent({ ...parentB, source: "claude_code_stop_hook", status: "waiting_confirm" });
    // Even if child resumes running without new delegation fields, it stays independent and keeps its completion alert
    processEvent({
      project_id: child.project_id,
      project_name: child.project_name,
      task_id: child.task_id,
      agent: child.agent,
      platform: child.platform,
      source: "grok_build_hook_activity",
      cwd: child.cwd,
      status: "running",
    });
    expect(getProjects().data?.find((p) => p.project_id === "proj-a")?.tasks[0]?.delegated_agents).toBeUndefined();
    expect(getProjects().data?.find((p) => p.project_id === "proj-b")?.tasks.some((t) => t.task_id === child.task_id)).toBe(true);
    const resumedDone = processEvent({
      project_id: child.project_id,
      project_name: child.project_name,
      task_id: child.task_id,
      agent: child.agent,
      platform: child.platform,
      source: "grok_build_hook_stop",
      cwd: child.cwd,
      status: "waiting_confirm",
    });
    expect(resumedDone.data?.task_completed).toBe(true);

    // Child arriving before any running parent MUST NOT be retroactively claimed by a later-starting unrelated parent
    restart();
    processEvent({ ...child, status: "running" });
    processEvent({ ...parentA, status: "running" });
    expect(getProjects().data?.find((p) => p.project_id === "proj-a")?.tasks[0]?.delegated_agents).toBeUndefined();
    expect(getProjects().data?.find((p) => p.project_id === "proj-b")?.tasks.some((t) => t.task_id === child.task_id)).toBe(true);
  });

  it.each([
    {agent: "codex-desktop", source: "codex-cli-adapter", task_id: "codex-cli-process-42-aaaaaaaaaaaaaaaa"},
    {agent: "grok-build", source: "grok_build_macos_watcher", task_id: `grok-build-macos-process-42-${"a".repeat(32)}`, client_surface: "unknown" as const},
  ])("keeps early $agent process rows lease-only and binds them when the parent starts", child => {
    const worker = {...child, project_id: "parent", platform: "macos" as const, status: "idle",
      orchestrator_agent: "antigravity" as const, delegation_origin: "agent_executor" as const};
    expect(processEvent(worker).ok).toBe(true);
    expect(getProjects().data).toEqual([]);
    const observed = getProjects({watcherLease: "codex-macos"}).data?.[0]?.tasks[0];
    expect(observed?.task_id).toBe(child.task_id);
    expect(observed?.generation).toMatch(/^[0-9a-f]{32}$/u);
    const started = Date.now();
    const parent = antigravityEvent({
      project_id: "parent",
      task_id: "synthetic-parent-session",
      timestamp: new Date(started).toISOString(),
    });
    expect(processEvent(parent).ok).toBe(true);
    expect(getProjects().data?.map(p => p.project_id)).toEqual(["parent"]);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual([child.agent]);
    expect(processEvent({...parent, source: "antigravity_hook_stop", status: "idle",
      timestamp: new Date(started + 1).toISOString()}).ok).toBe(true);
    processEvent({...parent, timestamp: new Date(started + 2).toISOString()});
    processEvent(worker);
    expect(getProjects().data?.map(p => p.project_id)).toEqual(["parent"]);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toBeUndefined();
  });

  it("exposes no-TTY delegated Claude child processes to watcher reconciliation without leaking them to UI", () => {
    const codexParent = {
      project_id: "proj-codex",
      project_name: "Codex Repo",
      task_id: "11111111-1111-4111-8111-111111111111",
      agent: "codex-desktop",
      platform: "macos" as const,
      source: "codex_desktop_watcher",
      cwd: "/tmp/proj-codex",
    };
    processEvent({ ...codexParent, status: "running", message: "Codex is running" });

    const claudeChild1 = claudeWatcherEvent({
      project_id: "proj-codex",
      project_name: "Codex Repo",
      task_id: "claude-cli-process-41001-1730000000000",
      cwd: "/tmp/proj-codex",
      terminal_tty: "",
      orchestrator_agent: "codex-desktop" as const,
      delegation_origin: "agent_executor" as const,
    });
    const claudeChild2 = {
      ...claudeChild1,
      task_id: "claude-cli-process-41002-1730000001000",
    };
    processEvent(claudeChild1);
    processEvent(claudeChild2);

    // UI hides raw no-TTY process rows and shows delegated Claude suffix on parent
    const uiProjects = getProjects().data ?? [];
    expect(uiProjects.map((p) => p.project_id)).toEqual(["proj-codex"]);
    expect(uiProjects[0]?.tasks[0]?.delegated_agents).toEqual(["claude-code"]);

    // Watcher reconciliation (with lease) sees both no-TTY process rows with exact generation
    const watcherSub = getProjects({ watcherLease: "claude-macos" }).data
      ?.find((p) => p.project_id === "proj-codex");
    expect(watcherSub?.tasks).toHaveLength(3);
    const gen1 = watcherSub!.tasks.find((t) => t.task_id === claudeChild1.task_id)!.generation!;
    const gen2 = watcherSub!.tasks.find((t) => t.task_id === claudeChild2.task_id)!.generation!;

    // Wrong generation MUST be rejected without retiring the child
    const wrongGen = processEvent({
      ...claudeChild1,
      status: "inactive",
      expected_generation: "0".repeat(32),
    });
    expect(wrongGen.ok).toBe(false);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual(["claude-code"]);

    // Retiring first child keeps the suffix; retiring second removes it; UI never leaks process rows
    processEvent({ ...claudeChild1, status: "inactive", expected_generation: gen1 });
    expect(getProjects().data?.map((p) => p.project_id)).toEqual(["proj-codex"]);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual(["claude-code"]);

    const retiredLast = processEvent({ ...claudeChild2, status: "inactive", expected_generation: gen2 });
    expect(retiredLast.data?.state_changed).toBe(true);
    expect(getProjects().data?.map((p) => p.project_id)).toEqual(["proj-codex"]);
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toBeUndefined();
  });

  it("rejects duplicate Stop replay after a delegated Antigravity child completion is suppressed", () => {
    const parent = {
      project_id: "proj-parent",
      project_name: "Parent Repo",
      task_id: "claude-parent-ag",
      agent: "claude-code",
      platform: "macos" as const,
      source: "claude_code_user_prompt_submit_hook",
      cwd: "/tmp/proj-parent",
    };
    processEvent({ ...parent, status: "running" });

    const agChild = {
      project_id: "proj-parent",
      project_name: "Parent Repo",
      task_id: "ag-delegated-child-1",
      agent: "antigravity",
      platform: "macos" as const,
      client_surface: "desktop" as const,
      cwd: "/tmp/proj-parent",
      orchestrator_agent: "claude-code" as const,
      delegation_origin: "agent_executor" as const,
    };
    const t0 = new Date(Date.now() - 2000).toISOString();
    const t1 = new Date(Date.now() - 1000).toISOString();
    processEvent({
      ...agChild,
      source: "antigravity_hook_pre_invocation",
      status: "running",
      timestamp: t0,
    });
    expect(getProjects().data?.[0]?.tasks[0]?.delegated_agents).toEqual(["antigravity"]);

    const stopPayload = {
      ...agChild,
      source: "antigravity_hook_stop",
      status: "waiting_confirm",
      antigravity_execution_num: 1,
      timestamp: t1,
    };
    const firstStop = processEvent(stopPayload);
    expect(firstStop.data?.task_completed).toBe(false);
    expect(getGlobalColor()).toBe("green");

    // Replaying the identical Stop must not resurrect a standalone yellow completion
    const duplicateStop = processEvent(stopPayload);
    expect(duplicateStop.data?.state_changed).toBe(false);
    expect(duplicateStop.data?.task_completed).toBe(false);
    expect(getGlobalColor()).toBe("green");
    expect(getProjects().data?.[0]?.tasks.some((t) => t.task_id === agChild.task_id)).toBe(false);
  });

  it("ignores untracked Antigravity subagent hooks while allowing tracked main conversation Stop", () => {
    const t0 = new Date(Date.now() - 3000).toISOString();
    const t1 = new Date(Date.now() - 2000).toISOString();
    const t2 = new Date(Date.now() - 1000).toISOString();
    const base = {
      project_id: "proj-inner",
      project_name: "inner_voice",
      agent: "antigravity",
      platform: "macos" as const,
      client_surface: "desktop" as const,
      cwd: "/tmp/inner_voice",
    };
    // Main conversation is user-initiated -> tracked as green running
    processEvent({
      ...base,
      task_id: "ag-main-1",
      source: "antigravity_hook_pre_invocation",
      status: "running",
      antigravity_user_initiated: true,
      timestamp: t0,
    });
    // Subagent hooks arrive with antigravity_user_initiated=false -> ignored completely
    const subRun = processEvent({
      ...base,
      task_id: "ag-sub-1",
      source: "antigravity_hook_pre_invocation",
      status: "running",
      antigravity_user_initiated: false,
      timestamp: t1,
    });
    const subStop = processEvent({
      ...base,
      task_id: "ag-sub-1",
      source: "antigravity_hook_stop",
      status: "waiting_confirm",
      antigravity_execution_num: 1,
      antigravity_user_initiated: false,
      timestamp: t2,
    });
    expect(subRun.data?.state_changed).toBe(false);
    expect(subStop.data?.state_changed).toBe(false);
    expect(subStop.data?.task_completed).toBe(false);
    const proj = getProjects().data?.find((p) => p.project_id === "proj-inner");
    expect(proj?.tasks.map((t) => t.task_id)).toEqual(["ag-main-1"]);
    expect(proj?.current_color).toBe("green");

    // Already-tracked main conversation still transitions cleanly on Stop even if user_initiated is false
    const mainStop = processEvent({
      ...base,
      task_id: "ag-main-1",
      source: "antigravity_hook_stop",
      status: "waiting_confirm",
      antigravity_execution_num: 1,
      antigravity_user_initiated: false,
      timestamp: new Date(Date.now() - 500).toISOString(),
    });
    expect(mainStop.data?.task_completed).toBe(true);
    expect(getProjects().data?.find((p) => p.project_id === "proj-inner")?.current_color).toBe("yellow");
  });
});
