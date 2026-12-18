import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RUNNING_STATUSES, type PostEventPayload } from "@coding-lights/shared";
import { isSupportedEventStatus } from "./services.js";
import {
  useDaemonServiceTestLifecycle,
  claudeDesktopEvent,
  claudeWatcherEvent,
  codexEvent,
  codexHookEvent,
  claudeEvent,
} from "./__tests__/event-factory.js";

describe("daemon conversation presentation and desktop retention", () => {
  const {
    makeTempDir, setTaskObservedAtForTests, stateStoreMetricsForTests, taskTimingForTests, getHealth,
    getProjects, getGlobalColor, processEvent, restart, acknowledgeCurrentTask, currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it("isolates three providers' current conversation metadata and preserves lifecycle timing", () => {
    const id = "00000006-0000-4000-8000-000000000006";
    const parentId = "00000009-0000-4000-8000-000000000009";
    const project_id = "provider-hierarchy";
    const cases = [
      {agent: "claude-code", task_id: "claude-task", source: "claude_code_user_prompt_submit_hook", metadata: "claude_desktop_metadata", id: `local_${id}`,
        extra: {client_surface: "desktop" as const, claude_desktop_session_id: `local_${id}`}},
      {agent: "codex-desktop", task_id: id, source: "codex_hook_user_prompt_submit", metadata: "codex_desktop_metadata", id, extra: {client_surface: "desktop" as const}},
      {agent: "grok-build", task_id: `grok-build-hook-${id}`, source: "grok_build_hook_user_prompt_submit", metadata: "grok_build_metadata", id, extra: {}},
    ];
    for (const value of cases) {
      let step = 0;
      const timingFields = () => value.agent === "codex-desktop"
        ? {timestamp: new Date(Date.now() - 1000 + ++step).toISOString().replace("Z", "000000Z")} : {};
      const current = {project_id, task_id: value.task_id, agent: value.agent, platform: "macos" as const, ...value.extra};
      expect(processEvent({...current, status: "running", source: value.source, ...timingFields()}).ok).toBe(true);
      const find = () => getProjects().data?.find(p => p.project_id === project_id)?.tasks.find(t => t.agent === value.agent);
      const before = {...find()!};
      const timing = taskTimingForTests(project_id, value.task_id, value.agent);
      const event = {...current, client_surface: "desktop" as const, source: value.metadata, status: "metadata", expected_generation: before.generation,
        conversation: {id: value.id, title: value.agent, parent_id: value.agent === "claude-code" ? `local_${parentId}` : parentId, relation: "branch" as const}};
      expect(processEvent(event).ok).toBe(true);
      expect(find()).toEqual({...before, conversation: event.conversation});
      expect(taskTimingForTests(project_id, value.task_id, value.agent)).toEqual(timing);
      for (const invalid of [
        {...event, source: value.metadata === "grok_build_metadata" ? "codex_desktop_metadata" : "grok_build_metadata"},
        {...event, expected_generation: "f".repeat(32)},
        {...event, conversation: {...event.conversation, id: parentId}},
        {...event, conversation: {...event.conversation, parent_id: value.id}},
        {...event, conversation: undefined, claude_conversation: event.conversation},
        {...event, conversation: {...event.conversation, relation: ["fork"]}},
      ]) expect(processEvent(invalid as unknown as PostEventPayload).ok).toBe(false);
      expect(find()?.conversation).toEqual(event.conversation);
      expect(processEvent({...event, conversation: null}).ok).toBe(true);
      expect(find()).toEqual(before);
      expect(processEvent(event).ok).toBe(true);
      const completedSource = value.agent === "claude-code" ? "claude_code_stop_hook"
        : value.agent === "grok-build" ? "grok_build_hook_stop" : "codex_hook_stop";
      expect(processEvent({...current, status: "waiting_confirm", source: completedSource, ...timingFields()}).ok).toBe(true);
      expect(processEvent({...current, status: "running", source: value.source, ...timingFields()}).ok).toBe(true);
      expect(find()?.generation).not.toBe(before.generation);
      expect(find()?.conversation).toEqual(event.conversation);
      expect(processEvent(event).ok).toBe(false);
    }
    const tasks = getProjects().data?.find(p => p.project_id === project_id)?.tasks || [];
    expect(new Set(tasks.map(t => t.agent)).size).toBe(3);
    for (const task of tasks) if (task.conversation) expect(task.conversation.title).toBe(task.agent);
  });

  it("never attaches conversation display to unobserved, CLI or presence tasks", () => {
    const id = "00000006-0000-4000-8000-000000000006";
    for (const value of [
      {agent: "codex-desktop", task_id: id, source: "codex-cli-adapter", terminal_tty: "ttys001"},
      {agent: "codex-desktop", task_id: "codex-signal-source", source: "codex-desktop-adapter"},
      {agent: "grok-build", task_id: `grok-build-hook-${id}`, source: "grok_build_macos_watcher"},
      {agent: "grok-build", task_id: `grok-build-hook-${id}`, source: "grok_build_hook_user_prompt_submit", terminal_tty: "ttys001"},
    ]) {
      const common = {project_id: `invalid-display-${value.source}`, platform: "macos" as const, ...value};
      processEvent({...common, status: "running"});
      const before = getProjects();
      const event = {project_id: common.project_id, task_id: common.task_id, agent: common.agent, platform: "macos" as const,
        client_surface: "desktop" as const, source: value.agent === "grok-build" ? "grok_build_metadata" : "codex_desktop_metadata", status: "metadata",
        expected_generation: getProjects().data?.find(p => p.project_id === common.project_id)?.tasks.find(t => t.agent === common.agent)?.generation || "a".repeat(32), conversation: {id, title: "Unavailable"}};
      expect(processEvent(event).ok).toBe(false);
      expect(getProjects()).toEqual(before);
    }
    const before = getProjects();
    expect(processEvent(codexHookEvent({
      project_id: "not-observed",
      task_id: id,
      status: "metadata",
      source: "codex_desktop_metadata",
      expected_generation: "a".repeat(32),
      conversation: {id, title: "Not a task"},
    })).ok).toBe(false);
    expect(getProjects()).toEqual(before);
  });

  it("updates Claude presentation without changing semantic task ownership, generation or liveness", () => {
    const common = {project_id: "presentation-project", task_id: "presentation-task", agent: "claude-code",
      platform: "macos" as const, client_surface: "desktop" as const,
      claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006"};
    expect(processEvent({...common, status: "waiting_input", source: "claude_code_attention_hook"}).ok).toBe(true);
    const current = () => getProjects().data?.find(p => p.project_id === common.project_id)?.tasks[0];
    const before = {...current()!};
    const timing = taskTimingForTests(common.project_id, common.task_id, common.agent);
    const event = {...common, source: "claude_desktop_metadata", status: "metadata", expected_generation: before.generation,
      conversation: {id: common.claude_desktop_session_id, title: "Current title", parent_id: "local_00000009-0000-4000-8000-000000000009", parent_title: "Parent title", relation: "side_session" as const}};
    expect(processEvent(event).data?.state_changed).toBe(true);
    expect(current()).toEqual({...before, conversation: event.conversation});
    expect(taskTimingForTests(common.project_id, common.task_id, common.agent)).toEqual(timing);
    expect(processEvent(event).data?.state_changed).toBe(false);
    processEvent({...common, status: "waiting_input", source: "claude_code_attention_hook"});
    expect(current()?.conversation).toEqual(event.conversation);
    expect(processEvent({...event, conversation: {id: common.claude_desktop_session_id, relation: "side_session", parent_title: "Parent title", title: "Current title", parent_id: event.conversation.parent_id}}).data?.state_changed).toBe(false);
    expect(processEvent({...event, expected_generation: "a".repeat(32)}).ok).toBe(false);
    expect(processEvent({...event, project_id: "wrong-project"}).ok).toBe(false);
    expect(processEvent({...event, claude_desktop_session_id: "local_0000000a-0000-4000-8000-00000000000a"}).ok).toBe(false);
    expect(processEvent({...event, task_id: "unknown-child"}).ok).toBe(false);
    expect(processEvent({...event, conversation: null}).data?.state_changed).toBe(true);
    expect(current()).toEqual(before);
    expect(processEvent(event).ok).toBe(true);
    processEvent({...common, status: "running", source: "claude_code_user_prompt_submit_hook"});
    expect(current()?.conversation).toEqual(event.conversation);
    expect(current()?.generation).not.toBe(before.generation);
    processEvent({...common, status: "running", source: "claude_code_user_prompt_submit_hook",
      claude_desktop_session_id: "local_0000000a-0000-4000-8000-00000000000a"});
    expect(current()?.conversation).toBeUndefined();
  });

  it("rejects invalid presentation source, content and lineage without changing tasks", () => {
    const common = {project_id: "presentation-invalid", task_id: "presentation-task", agent: "claude-code",
      platform: "macos" as const, client_surface: "desktop" as const,
      claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006"};
    processEvent({...common, status: "running", source: "claude_code_user_prompt_submit_hook"});
    const snapshot = getProjects();
    const event = {...common, status: "metadata", source: "claude_desktop_metadata",
      expected_generation: currentTaskGeneration(common.project_id, common.task_id, common.agent), conversation: {id: common.claude_desktop_session_id, title: "Safe title"}};
    const invalid = [
      {...event, source: "claude_code_stop_hook"}, {...event, agent: "grok-build"}, {...event, platform: "windows" as const},
      {...event, client_surface: "terminal" as const}, {...event, message: "private extra"},
      {...event, conversation: {id: common.claude_desktop_session_id, }}, {...event, conversation: {id: common.claude_desktop_session_id, title: undefined}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: undefined, relation: undefined}},
      {...event, conversation: {id: common.claude_desktop_session_id, title: "Safe title", parent_title: undefined}},
      {...event, conversation: {id: common.claude_desktop_session_id, title: "x".repeat(129)}},
      {...event, conversation: {id: common.claude_desktop_session_id, title: " private "}}, {...event, conversation: {id: common.claude_desktop_session_id, title: "line\ntext"}},
      {...event, conversation: {id: common.claude_desktop_session_id, title: "e\u0301"}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: common.claude_desktop_session_id, relation: "fork" as const}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: "local_00000009-0000-4000-8000-000000000009"}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: "local_00000009-0000-4000-8000-000000000009", relation: ["fork"] as unknown as "fork"}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: "local_00000009-0000-4000-8000-000000000009", relation: {type: "fork"} as unknown as "fork"}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_id: "local_00000009-0000-4000-8000-000000000009", relation: {toString: () => "fork"} as unknown as "fork"}},
      {...event, conversation: {id: common.claude_desktop_session_id, parent_title: "Unproven parent"}},
    ];
    for (const value of invalid) { expect(processEvent(value).ok).toBe(false); expect(getProjects()).toEqual(snapshot); }
  });

  it("bounds presentation memory atomically without evicting another current title", () => {
    let rejected = false;
    let accepted = 0;
    for (let index = 0; index < 120; index += 1) {
      const common = {project_id: "presentation-budget", task_id: `presentation-${index}`, agent: "claude-code",
        platform: "macos" as const, client_surface: "desktop" as const,
        claude_desktop_session_id: `local_${index.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`};
      processEvent({...common, status: "running", source: "claude_code_user_prompt_submit_hook"});
      const result = processEvent({...common, status: "metadata", source: "claude_desktop_metadata",
        expected_generation: currentTaskGeneration(common.project_id, common.task_id, common.agent),
        conversation: {id: common.claude_desktop_session_id, title: "名".repeat(128), parent_id: "local_00000018-0000-4000-8000-000000000018", parent_title: "名".repeat(128), relation: "fork"}});
      if (!result.ok) {rejected = true; break;}
      accepted += 1;
    }
    expect(rejected).toBe(true);
    const tasks = getProjects().data?.find(p => p.project_id === "presentation-budget")?.tasks || [];
    expect(tasks.filter(t => t.conversation)).toHaveLength(accepted);
    expect(tasks.find(t => t.task_id === "presentation-0")?.conversation?.title).toBe("名".repeat(128));
  });

  it("uses shared user-facing action wording without reflecting event content", () => {
    const cases = [
      ["running", "Codex is running"],
      ["waiting_input", "Codex needs input"],
      ["waiting_approval", "Codex needs approval"],
      ["waiting_confirm", "New reply"],
      ["failed", "Codex failed"],
    ];
    for (const [status, message] of cases) {
      restart();
      expect(processEvent(codexEvent({
        project_id: "wording-fixture",
        task_id: "wording-thread",
        status,
        message: "PRIVATE_CONTENT_SENTINEL",
      })).ok).toBe(true);
      expect(getProjects().data?.[0]?.last_message).toBe(message);
      expect(JSON.stringify(getProjects())).not.toContain("PRIVATE_CONTENT_SENTINEL");
    }
  });

  it("validates and revokes Claude desktop navigation metadata in memory", () => {
    const event = claudeDesktopEvent({
      project_id: "desktop-identity-state",
      project_name: "Fixture",
      task_id: "cli-session-id",
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });
    expect(processEvent(event).ok).toBe(true);
    const current = () => getProjects().data?.find(project => project.project_id === event.project_id)?.tasks[0];
    const generation = current()?.generation;
    expect(current()?.claude_desktop_session_id).toBe(event.claude_desktop_session_id);
    for (const invalid of [
      { ...event, claude_desktop_session_id: "last" },
      { ...event, agent: "grok-build", source: "grok_build_hook_attention" },
      { ...event, client_surface: "terminal" as const },
      { ...event, platform: "windows" as const },
      { ...event, source: "claude_desktop_watcher" },
    ]) expect(processEvent(invalid).ok).toBe(false);
    expect(current()?.generation).toBe(generation);
    expect(processEvent({ ...event, claude_desktop_session_id: undefined }).ok).toBe(true);
    expect(current()?.claude_desktop_session_id).toBeUndefined();
    expect(current()?.generation).not.toBe(generation);
    expect(current()?.current_color).toBe("yellow");
  });

  it("retires an older Claude desktop project failure only after a new prompt, without replaying it", () => {
    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
    try {
      const common = {
        project_id: "recovered-project", project_name: "Recovered Project",
        agent: "claude-code", platform: "macos" as const,
        client_surface: "desktop" as const,
      };
      const failure = {
        ...common, task_id: "older-host", status: "failed",
        source: "claude_code_stop_failure_hook",
        claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
        timestamp: new Date(startedAt).toISOString(),
      };
      expect(processEvent(failure).ok).toBe(true);
      expect(processEvent({
        ...failure, project_id: "other-project", task_id: "other-host",
        claude_desktop_session_id: "local_00000009-0000-4000-8000-000000000009",
      }).ok).toBe(true);
      vi.setSystemTime(startedAt + 1000);
      expect(processEvent({
        ...common, task_id: "new-host", status: "running",
        source: "claude_code_post_tool_use_hook",
        claude_desktop_session_id: "local_0000000a-0000-4000-8000-00000000000a",
        timestamp: new Date().toISOString(),
      }).ok).toBe(true);
      expect(getProjects().data?.find(project => project.project_id === common.project_id)
        ?.tasks.some(task => task.task_id === failure.task_id)).toBe(true);
      vi.setSystemTime(startedAt + 2000);
      expect(processEvent({
        ...common, task_id: "new-host", status: "running",
        source: "claude_code_user_prompt_submit_hook",
        claude_desktop_session_id: "local_0000000a-0000-4000-8000-00000000000a",
        timestamp: new Date().toISOString(),
      }).ok).toBe(true);
      expect(getProjects().data?.find(project => project.project_id === common.project_id)
        ?.tasks.map(task => task.task_id)).toEqual(["new-host"]);
      expect(getProjects().data?.find(project => project.project_id === "other-project")
        ?.tasks[0]?.current_color).toBe("red");
      expect(processEvent(failure).data?.state_changed).toBe(false);
      expect(getProjects().data?.find(project => project.project_id === common.project_id)
        ?.tasks.map(task => task.task_id)).toEqual(["new-host"]);
      vi.setSystemTime(startedAt + 3000);
      expect(processEvent({
        ...failure, timestamp: new Date(startedAt + 2000).toISOString(),
      }).ok).toBe(true);
      expect(getProjects().data?.find(project => project.project_id === common.project_id)
        ?.tasks.some(task => task.task_id === failure.task_id && task.current_color === "red"))
        .toBe(true);
      vi.setSystemTime(startedAt + 4000);
      expect(processEvent({
        ...common, task_id: "new-host", status: "running",
        source: "claude_code_user_prompt_submit_hook",
        claude_desktop_session_id: "local_0000000a-0000-4000-8000-00000000000a",
        timestamp: new Date(startedAt + 2000).toISOString(),
      }).ok).toBe(true);
      expect(getProjects().data?.find(project => project.project_id === common.project_id)
        ?.tasks.some(task => task.task_id === failure.task_id && task.current_color === "red"))
        .toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not use terminal, unlinked, or timestamp-free Claude prompts to clear a desktop failure", () => {
    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
    try {
      const failure = claudeDesktopEvent({
        project_id: "desktop-failure-scope",
        project_name: "Scope",
        task_id: "desktop-failed-host",
        status: "failed",
        source: "claude_code_stop_failure_hook",
        timestamp: new Date().toISOString(),
      });
      expect(processEvent(failure).ok).toBe(true);
      vi.setSystemTime(startedAt + 1000);
      const prompt = {
        ...failure, task_id: "new-prompt", status: "running",
        source: "claude_code_user_prompt_submit_hook",
        claude_desktop_session_id: "local_00000009-0000-4000-8000-000000000009",
        timestamp: new Date().toISOString(),
      };
      expect(processEvent({
        ...prompt, task_id: "terminal-prompt", client_surface: "terminal" as const,
        claude_desktop_session_id: undefined, terminal_tty: "ttys021",
      }).ok).toBe(true);
      expect(processEvent({ ...prompt, task_id: "timestamp-free", timestamp: undefined }).ok)
        .toBe(true);
      expect(processEvent({
        ...prompt, task_id: "unlinked-prompt", project_id: "claude-code-unlinked",
      }).ok).toBe(true);
      expect(getProjects().data?.find(project => project.project_id === failure.project_id)
        ?.tasks.some(task => task.task_id === failure.task_id && task.current_color === "red"))
        .toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a dormant Claude desktop conversation visible for thirty minutes without replay extension", () => {
    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
    try {
      const session = {
        project_id: "claude-code-unlinked", project_name: "未关联项目",
        task_id: "desktop-dormant-session", agent: "claude-code",
        platform: "macos" as const,
        client_surface: "desktop" as const,
        claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
      };
      expect(processEvent({
        ...session, status: "running", source: "claude_code_user_prompt_submit_hook",
      }).ok).toBe(true);
      const retire = () => processEvent({
        project_id: session.project_id, project_name: session.project_name,
        task_id: session.task_id, agent: session.agent, platform: session.platform,
        status: "inactive", source: "claude_code_session_end_hook",
      });
      expect(retire().ok).toBe(true);
      expect(getProjects().data?.[0]?.tasks[0]).toMatchObject({
        current_status: "idle", current_color: "green",
        claude_desktop_session_id: session.claude_desktop_session_id,
      });
      const generation = currentTaskGeneration(session.project_id, session.task_id);
      expect(processEvent({...session, project_id: "foreign-project", status: "inactive", source: "claude_code_session_end_hook"}).ok).toBe(false);
      expect(processEvent({...session, platform: "windows", status: "inactive", source: "claude_code_session_end_hook"}).ok).toBe(false);
      expect(currentTaskGeneration(session.project_id, session.task_id)).toBe(generation);
      vi.setSystemTime(startedAt + 10 * 60_000);
      expect(retire().ok).toBe(true);
      expect(currentTaskGeneration(session.project_id, session.task_id)).toBe(generation);
      vi.setSystemTime(startedAt + 119 * 60_000);
      expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("idle");
      vi.setSystemTime(startedAt + 120 * 60_000 + 1);
      expect(getProjects().data).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires retained Claude desktop rows when the watcher proves the client exited", () => {
    for (const status of ["running", "completed"]) {
      restart();
      const session = {
        project_id: "closed-desktop", project_name: "Fixture", task_id: "closed-session", agent: "claude-code",
        platform: "macos" as const, client_surface: "desktop" as const,
        claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
      };
      expect(processEvent({...session, status, source: status === "running" ? "claude_code_user_prompt_submit_hook" : "claude_code_stop_hook"}).ok).toBe(true);
      const oldGeneration = currentTaskGeneration(session.project_id, session.task_id);
      expect(processEvent({...session, status: "inactive", source: "claude_code_session_end_hook"}).ok).toBe(true);
      expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe(status === "running" ? "idle" : "completed");
      const retire = {project_id: session.project_id, task_id: session.task_id, agent: session.agent,
        platform: session.platform, status: "inactive", source: "claude_code_watcher"};
      expect(processEvent({...retire, expected_generation: oldGeneration}).ok).toBe(false);
      expect(getProjects().data).toHaveLength(1);
      expect(processEvent({...retire, expected_generation: currentTaskGeneration(session.project_id, session.task_id)}).ok).toBe(true);
      expect(getProjects().data).toHaveLength(0);
    }
  });

  it("keeps a Claude desktop unread reply yellow after SessionEnd until it is viewed", () => {
    const session = {
      project_id: "claude-code-unlinked", project_name: "未关联项目",
      task_id: "desktop-unread-session", agent: "claude-code",
      platform: "macos" as const, client_surface: "desktop" as const,
      claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
    };
    expect(processEvent({ ...session, status: "completed", source: "claude_code_stop_hook" }).ok).toBe(true);
    expect(processEvent({ ...session, status: "inactive", source: "claude_code_session_end_hook" }).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("yellow");
    expect(acknowledgeCurrentTask({
      project_id: session.project_id, project_name: session.project_name,
      task_id: session.task_id, agent: session.agent, platform: session.platform,
    }).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("confirmed");
  });

  it("keeps a viewed Claude desktop conversation green for two hours without a new task", () => {
    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
    try {
      const session = {
        project_id: "claude-viewed-desktop", project_name: "Viewed Desktop",
        task_id: "viewed-desktop-session", agent: "claude-code",
        platform: "macos" as const, client_surface: "desktop" as const,
        claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
      };
      const stop = { ...session, status: "completed", source: "claude_code_stop_hook", timestamp: new Date(startedAt).toISOString() };
      expect(processEvent(stop).ok).toBe(true);
      expect(acknowledgeCurrentTask({
        project_id: session.project_id, project_name: session.project_name,
        task_id: session.task_id, agent: session.agent, platform: session.platform,
      }).ok).toBe(true);
      expect(getProjects().data?.[0]?.tasks[0]).toMatchObject({
        current_status: "confirmed", current_color: "green",
        claude_desktop_session_id: session.claude_desktop_session_id,
      });
      vi.setSystemTime(startedAt + 10 * 60_000);
      expect(processEvent(stop).ok).toBe(true);
      expect(getProjects().data?.[0]?.tasks[0]?.current_status).toBe("confirmed");
      vi.setSystemTime(startedAt + 119 * 60_000);
      expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("green");
      vi.setSystemTime(startedAt + 120 * 60_000 + 1);
      expect(getProjects().data).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a viewed Grok Build conversation and its project visible for two hours", () => {
    const startedAt = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(startedAt);
    try {
      const session = {
        project_id: "cursor-viewed-project", project_name: "Grok Build Project",
        task_id: "grok-build-hook-conversation-123", agent: "grok-build",
        platform: "macos" as const,
        cwd: "/Users/example/cursor-viewed-project",
      };
      expect(processEvent({ ...session, status: "running", source: "grok_build_hook_user_prompt_submit" }).ok).toBe(true);
      expect(processEvent({ ...session, status: "waiting_confirm", source: "grok_build_hook_stop" }).ok).toBe(true);
      expect(acknowledgeCurrentTask({
        project_id: session.project_id, project_name: session.project_name,
        task_id: session.task_id, agent: session.agent, platform: session.platform,
      }).ok).toBe(true);
      expect(getProjects().data?.[0]?.tasks[0]).toMatchObject({
        current_status: "confirmed", current_color: "green",
      });
      vi.setSystemTime(startedAt + 10 * 60_000);
      expect(processEvent({ ...session, status: "inactive", source: "grok_build_hook_session_end" }).ok).toBe(true);
      expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("green");
      vi.setSystemTime(startedAt + 119 * 60_000);
      expect(getProjects().data?.[0]?.tasks[0]?.current_color).toBe("green");
      vi.setSystemTime(startedAt + 120 * 60_000 + 1);
      expect(getProjects().data).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports fixed Codex source-failure guidance without reflecting arbitrary input", () => {
    const payload = { project_id: "codex-source", agent: "codex-desktop", task_id: "codex-signal-source", status: "adapter_failed", source: "codex-desktop-adapter", platform: "macos" } as const;
    processEvent({ ...payload, message: "PRIVATE_CONFIG_SENTINEL" });
    expect(JSON.stringify(getProjects())).not.toContain("PRIVATE_CONFIG_SENTINEL");
    expect(getProjects().data?.[0]?.last_message).toContain("Check local permissions");
    processEvent({ ...payload, message: "Codex unread status is unavailable" });
    expect(getProjects().data?.[0]?.last_message).toContain("Codex unread detection is unavailable");
  });

  it("retains exact desktop process presence but still hides unscoped idle Claude sessions", () => {
    const presence = {
      project_id: "claude-desktop", project_name: "Claude Desktop", agent: "claude-code",
      task_id: `claude-desktop-process-42001-${"a".repeat(32)}`,
      source: "claude_desktop_watcher", platform: "macos", status: "idle", cwd: "",
    } as const;
    expect(processEvent(presence).ok).toBe(true);
    expect(getProjects().data?.[0]?.tasks.map(task => task.task_id)).toEqual([presence.task_id]);
    for (const overrides of [
      { source: "claude_code_notification_hook" }, { project_id: "fake-project" },
      { task_id: "fake-process" }, { cwd: "/tmp/project" }, { platform: "windows" as const },
    ]) {
      restart();
      processEvent({ ...presence, ...overrides });
      expect(getProjects().data).toEqual([]);
    }
  });

  it("reports the bounded in-memory state store in daemon health", () => {
    const health = getHealth();
    expect(health.ok).toBe(true);
    expect(health.data).toEqual({ status: "running", state_store: "memory" });
  });

  it("accepts every status from the shared running contract", () => {
    for (const status of RUNNING_STATUSES) {
      expect(isSupportedEventStatus(status)).toBe(true);
    }
  });

  it("keeps sticky Claude attention while retiring stale green Codex state", () => {
    const previousClaudePath = makeTempDir("renamed-project-previous-");
    const staleCodexPath = path.join(os.tmpdir(), "renamed-project-stale-codex");
    const renamedPath = makeTempDir("renamed-project-current-");

    processEvent({
      project_id: "renamed-project-previous",
      project_name: "renamed-project-previous",
      task_id: "previous-claude-task",
      agent: "claude-code",
      status: "waiting_approval",
      message: "Claude is waiting for your input",
      cwd: previousClaudePath,
      platform: "macos",
    });
    processEvent({
      project_id: "renamed-project-previous",
      project_name: "renamed-project-previous",
      task_id: "previous-codex-recent",
      agent: "codex-desktop",
      status: "idle",
      message: "Codex 最近项目",
      cwd: staleCodexPath,
      platform: "macos",
    });
    processEvent({
      project_id: "renamed-project-current",
      project_name: "renamed-project-current",
      task_id: "current-claude-task",
      agent: "claude-code",
      status: "waiting_approval",
      message: "Claude needs approval",
      cwd: renamedPath,
      platform: "macos",
    });

    expect(setTaskObservedAtForTests(
      "renamed-project-previous",
      "previous-claude-task",
      "claude-code",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);
    expect(setTaskObservedAtForTests(
      "renamed-project-previous",
      "previous-codex-recent",
      "codex-desktop",
      Date.now() - 3 * 60 * 60 * 1000,
    )).toBe(true);

    const result = getProjects();
    expect(result.ok).toBe(true);
    const projects = result.data ?? [];
    const previousProject = projects.find((project) => project.project_id === "renamed-project-previous");
    expect(previousProject?.current_color).toBe("yellow");
    expect(previousProject?.tasks.some((task) => task.task_id === "previous-claude-task")).toBe(true);
    expect(previousProject?.tasks.some((task) => task.task_id === "previous-codex-recent")).toBe(false);
    expect(projects.find((project) => project.project_id === "renamed-project-current")?.current_color).toBe("yellow");
    expect(getGlobalColor()).toBe("yellow");
  });

  it("hides unloaded Codex tasks", () => {
    const projectPath = makeTempDir("inactive-codex-project-");

    processEvent({
      project_id: "inactive-codex-project",
      project_name: "Inactive Codex Project",
      task_id: "inactive-thread",
      agent: "codex-desktop",
      status: "inactive",
      message: "Codex 未加载",
      cwd: projectPath,
      platform: "macos",
    });

    const result = getProjects();
    expect(result.ok).toBe(true);
    const projects = result.data ?? [];
    expect(projects.some((project) => project.project_id === "inactive-codex-project")).toBe(false);
  });

  it("hides only headless Claude idle sessions", () => {
    const headlessPath = makeTempDir("headless-claude-idle-");
    const terminalPath = makeTempDir("terminal-claude-idle-");
    const runningPath = makeTempDir("headless-claude-running-");
    const waitingPath = makeTempDir("headless-claude-waiting-");
    const failedPath = makeTempDir("headless-claude-failed-");

    processEvent(claudeWatcherEvent({
      project_id: "headless-claude-idle",
      project_name: "Headless Claude Idle",
      task_id: "headless-claude-session",
      message: "Claude 后台会话空闲",
      cwd: headlessPath,
    }));
    processEvent(claudeWatcherEvent({
      project_id: "terminal-claude-idle",
      project_name: "Terminal Claude Idle",
      task_id: "terminal-claude-session",
      message: "Claude 终端会话空闲",
      cwd: terminalPath,
      terminal_tty: "/dev/ttys001",
    }));
    processEvent(claudeWatcherEvent({
      project_id: "headless-claude-running",
      project_name: "Headless Claude Running",
      task_id: "headless-claude-running-session",
      status: "running",
      message: "Claude 后台会话运行中",
      cwd: runningPath,
    }));
    processEvent(claudeWatcherEvent({
      project_id: "headless-claude-waiting",
      project_name: "Headless Claude Waiting",
      task_id: "headless-claude-waiting-session",
      status: "waiting_input",
      message: "Claude 后台会话等待输入",
      cwd: waitingPath,
    }));
    processEvent(claudeWatcherEvent({
      project_id: "headless-claude-failed",
      project_name: "Headless Claude Failed",
      task_id: "headless-claude-failed-session",
      status: "failed",
      message: "Claude 后台会话失败",
      cwd: failedPath,
    }));

    const projects = getProjects().data ?? [];
    expect(projects.some((project) => project.project_id === "headless-claude-idle")).toBe(false);
    const terminalProject = projects.find((project) => project.project_id === "terminal-claude-idle");
    expect(terminalProject?.current_status).toBe("idle");
    expect(terminalProject?.tasks[0]?.terminal_tty).toBe("ttys001");
    expect(projects.find((project) => project.project_id === "headless-claude-running")?.current_status).toBe("running");
    expect(projects.find((project) => project.project_id === "headless-claude-waiting")?.current_status).toBe("waiting_input");
    expect(projects.find((project) => project.project_id === "headless-claude-failed")?.current_status).toBe("failed");
  });

  it("keeps a terminal Claude session without project cwd visible as an unlinked task", () => {
    processEvent(claudeWatcherEvent({
      task_id: "unlinked-claude-session",
      status: "running",
      message: "Claude Code 正在运行：未关联项目",
      terminal_tty: "/dev/ttys009",
    }));

    const project = getProjects().data?.find((item) => item.project_id === "claude-code-unlinked");
    expect(project?.project_name).toBe("未关联项目");
    expect(project?.current_status).toBe("running");
    expect(project?.tasks).toHaveLength(1);
    expect(project?.tasks[0]?.task_id).toBe("unlinked-claude-session");
    expect(project?.tasks[0]?.cwd).toBeUndefined();
    expect(project?.tasks[0]?.terminal_tty).toBe("ttys009");
  });

  it("ignores Claude hook quota events as project or task state", () => {
    const projectPath = makeTempDir("claude-hook-quota-");

    processEvent(claudeEvent({
      project_id: "claude-hook-quota-project",
      project_name: "Claude Hook Quota Project",
      task_id: "claude-hook-task",
      status: "quota_limited",
      message: "Claude Code 当前额度受限",
      cwd: projectPath,
      source: "claude_code_notification_hook",
    }));

    const project = getProjects().data?.find((item) => item.project_id === "claude-hook-quota-project");
    expect(project).toBeUndefined();
  });

  it("preserves an existing project status when a non-authoritative quota event arrives", () => {
    const projectPath = makeTempDir("claude-hook-quota-existing-");

    processEvent({
      project_id: "claude-hook-quota-existing-project",
      project_name: "Claude Hook Quota Existing Project",
      task_id: "claude-hook-existing-task",
      agent: "claude-code",
      status: "running",
      message: "Claude Code 正在运行",
      cwd: projectPath,
      platform: "macos",
    });
    processEvent(claudeEvent({
      project_id: "claude-hook-quota-existing-project",
      project_name: "Claude Hook Quota Existing Project",
      task_id: "claude-hook-existing-task",
      status: "quota_limited",
      message: "Claude Code 当前额度受限",
      cwd: projectPath,
      source: "claude_code_notification_hook",
    }));

    const project = getProjects().data?.find((item) => item.project_id === "claude-hook-quota-existing-project");
    expect(project?.current_status).toBe("running");
    expect(project).not.toHaveProperty("quota_source");
    expect(project?.tasks[0]?.current_status).toBe("running");
    expect(project?.tasks[0]).not.toHaveProperty("quota_source");
  });

  it("ignores retired project-scoped quota events", () => {
    for (let index = 0; index < 96; index += 1) {
      processEvent(codexEvent({
        project_id: `bounded-quota-${index}`,
        project_name: `Bounded Quota ${index}`,
        task_id: "codex-settings-quota",
        status: "quota_limited",
        message: `Codex 剩余额度 ${index % 100}%`,
        source: "codex_settings",
      }));
    }

    expect(stateStoreMetricsForTests().quotas).toBe(0);
  });
});
