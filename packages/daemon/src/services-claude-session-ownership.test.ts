import { describe, expect, it, vi } from "vitest";
import {
  useDaemonServiceTestLifecycle,
  claudeEvent,
  claudeSessionStartEvent,
  claudeWatcherEvent,
} from "./__tests__/event-factory.js";

describe("Claude SessionStart ownership and epoch fences", () => {
  const {
    makeTempDir, stateStoreMetricsForTests, getProjects, processEvent, currentTaskGeneration,
  } = useDaemonServiceTestLifecycle();

  it("lets the first exact project Hook replace only an idle unlinked SessionStart owner", () => {
    const linkedProcessTaskId = `claude-cli-process-74582-${"1".repeat(32)}`;
    const projectPath = makeTempDir("claude-provisional-session-owner-");
    getProjects({ watcherLease: "claude-macos" });
    expect(processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys000" })).ok).toBe(true);
    expect(processEvent(claudeSessionStartEvent({
      task_id: "provisional-session-start",
      terminal_tty: "ttys000",
      linked_process_task_id: linkedProcessTaskId,
    })).ok).toBe(true);

    expect(processEvent(claudeEvent({
      project_id: "sample-workspace",
      project_name: "sample_workspace",
      task_id: "current-project-session",
      cwd: projectPath,
      terminal_tty: "ttys000",
      client_surface: "terminal",
      linked_process_task_id: linkedProcessTaskId,
      source: "claude_code_post_tool_use_hook",
    })).data?.state_changed).toBe(true);

    const projects = getProjects().data ?? [];
    expect(projects.find((project) => project.project_id === "claude-code-unlinked"))
      .toBeUndefined();
    const project = projects.find((candidate) => candidate.project_id === "sample-workspace");
    expect(project?.tasks.map((task) => task.task_id).sort()).toEqual([
      linkedProcessTaskId,
      "current-project-session",
    ].sort());
  });

  it("keeps an unlinked SessionStart owner when it has actionable or autonomous state", () => {
    const linkedProcessTaskId = `claude-cli-process-74583-${"2".repeat(32)}`;
    const projectPath = makeTempDir("claude-nonprovisional-session-owner-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys001" }));
    processEvent(claudeSessionStartEvent({
      task_id: "autonomous-unlinked-session",
      terminal_tty: "ttys001",
      linked_process_task_id: linkedProcessTaskId,
    }));
    processEvent(claudeEvent({
      project_id: "claude-code-unlinked",
      project_name: "未关联项目",
      task_id: "autonomous-unlinked-session",
      source: "claude_code_subagent_start_hook",
      autonomous_id: "a".repeat(64),
    }));

    const ignored = processEvent(claudeEvent({
      project_id: "must-not-steal-owner",
      project_name: "Must Not Steal Owner",
      task_id: "different-session",
      cwd: projectPath,
      terminal_tty: "ttys001",
      client_surface: "terminal",
      linked_process_task_id: linkedProcessTaskId,
      source: "claude_code_post_tool_use_hook",
    }));

    expect(ignored.data?.state_changed).toBe(false);
    expect(getProjects().data?.some(
      (project) => project.project_id === "must-not-steal-owner",
    )).toBe(false);
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-code-unlinked",
    )?.tasks.some((task) => task.task_id === "autonomous-unlinked-session")).toBe(true);
  });

  it("uses SessionStart ownership to retire old sessions and ignore their late Hooks", () => {
    const linkedProcessTaskId = `claude-cli-process-74584-${"3".repeat(32)}`;
    const firstPath = makeTempDir("claude-session-owner-first-");
    const secondPath = makeTempDir("claude-session-owner-second-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys002" }));
    const first = {
      project_id: "first-session-project",
      project_name: "First Session Project",
      task_id: "first-session",
      agent: "claude-code",
      cwd: firstPath,
      terminal_tty: "ttys002",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...first,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    processEvent({
      ...first,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });
    const second = {
      project_id: "second-session-project",
      project_name: "Second Session Project",
      task_id: "second-session",
      agent: "claude-code",
      cwd: secondPath,
      terminal_tty: "ttys002",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    expect(processEvent({
      ...second,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    }).ok).toBe(true);

    expect(getProjects().data?.find(
      (project) => project.project_id === "first-session-project",
    )).toBeUndefined();
    expect(getProjects().data?.find(
      (project) => project.project_id === "second-session-project",
    )?.tasks.map((task) => task.task_id).sort()).toEqual([
      linkedProcessTaskId,
      "second-session",
    ].sort());

    for (const late of [
      { source: "claude_code_notification_hook", linked: true },
      { source: "claude_code_post_tool_use_hook", linked: false },
      { source: "claude_code_session_end_hook", linked: true, status: "inactive" },
    ] as const) {
      const result = processEvent({
        ...first,
        status: late.status || "waiting_approval",
        source: late.source,
        ...(late.linked ? {} : { linked_process_task_id: undefined }),
      });
      expect(result.data?.state_changed).toBe(false);
    }
    expect(getProjects().data?.some(
      (project) => project.project_id === "first-session-project",
    )).toBe(false);
  });

  it("rejects owner events whose declared process has a conflicting TTY", () => {
    const linkedProcessTaskId = `claude-cli-process-74594-${"d".repeat(32)}`;
    const ownerPath = makeTempDir("claude-owner-tty-");
    const replacementPath = makeTempDir("claude-owner-tty-replacement-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys013" }));
    const owner = {
      project_id: "claude-owner-tty-project",
      project_name: "Claude Owner TTY Project",
      task_id: "claude-owner-tty-session",
      agent: "claude-code",
      cwd: ownerPath,
      terminal_tty: "ttys013",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...owner,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    processEvent({
      ...owner,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });

    for (const event of [
      {
        ...owner,
        project_id: "claude-wrong-tty-replacement",
        project_name: "Claude Wrong TTY Replacement",
        task_id: "claude-wrong-tty-session",
        cwd: replacementPath,
        terminal_tty: "ttys999",
        status: "idle",
        source: "claude_code_session_start_hook",
        claude_session_start_source: "resume" as const,
      },
      {
        ...owner,
        terminal_tty: "ttys999",
        status: "running",
        source: "claude_code_post_tool_use_hook",
      },
      {
        ...owner,
        terminal_tty: "ttys999",
        status: "inactive",
        source: "claude_code_session_end_hook",
      },
      {
        ...owner,
        project_id: "claude-wrong-tty-unlinked",
        project_name: "Claude Wrong TTY Unlinked",
        cwd: replacementPath,
        terminal_tty: "ttys999",
        linked_process_task_id: undefined,
        status: "running",
        source: "claude_code_post_tool_use_hook",
      },
    ]) {
      expect(processEvent(event).data?.state_changed).toBe(false);
    }

    const ownerTask = getProjects().data?.find(
      (project) => project.project_id === owner.project_id,
    )?.tasks.find((task) => task.task_id === owner.task_id);
    expect(ownerTask).toMatchObject({
      current_status: "waiting_approval",
      terminal_tty: "ttys013",
      linked_process_task_id: linkedProcessTaskId,
    });
    expect(getProjects().data?.some(
      (project) => project.project_id === "claude-wrong-tty-replacement",
    )).toBe(false);
    expect(getProjects().data?.some(
      (project) => project.project_id === "claude-wrong-tty-unlinked",
    )).toBe(false);
  });

  it("retires an exact prior owner after its task link was cleared and blocks unlinked replay", () => {
    const linkedProcessTaskId = `claude-cli-process-74595-${"e".repeat(32)}`;
    const firstPath = makeTempDir("claude-cleared-link-first-");
    const secondPath = makeTempDir("claude-cleared-link-second-");
    processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys014" }));
    const first = {
      project_id: "claude-cleared-link-first",
      project_name: "Claude Cleared Link First",
      task_id: "claude-cleared-link-first-session",
      agent: "claude-code",
      cwd: firstPath,
      terminal_tty: "ttys014",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...first,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    expect(processEvent({
      ...first,
      linked_process_task_id: undefined,
      status: "running",
      source: "claude_code_post_tool_use_hook",
    }).data?.state_changed).toBe(true);
    expect(getProjects().data?.find(
      (project) => project.project_id === first.project_id,
    )?.tasks.find((task) => task.task_id === first.task_id)?.linked_process_task_id)
      .toBeUndefined();

    const second = {
      project_id: "claude-cleared-link-second",
      project_name: "Claude Cleared Link Second",
      task_id: "claude-cleared-link-second-session",
      agent: "claude-code",
      cwd: secondPath,
      terminal_tty: "ttys014",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    expect(processEvent({
      ...second,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    }).data?.state_changed).toBe(true);
    expect(getProjects().data?.some(
      (project) => project.project_id === first.project_id,
    )).toBe(false);

    expect(processEvent({
      ...first,
      linked_process_task_id: undefined,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    }).data?.state_changed).toBe(false);
    expect(processEvent({
      ...first,
      linked_process_task_id: undefined,
      terminal_tty: "",
      client_surface: undefined,
      status: "running",
      source: "claude_code_post_tool_use_hook",
    }).data?.state_changed).toBe(false);
    expect(processEvent({
      ...second,
      linked_process_task_id: undefined,
      status: "inactive",
      source: "claude_code_session_end_hook",
    }).data?.state_changed).toBe(true);
    expect(processEvent({
      ...second,
      linked_process_task_id: undefined,
      status: "running",
      source: "claude_code_post_tool_use_hook",
    }).data?.state_changed).toBe(false);
    expect(processEvent({
      ...first,
      linked_process_task_id: undefined,
      status: "running",
      source: "claude_code_post_tool_use_hook",
    }).data?.state_changed).toBe(false);
    expect(getProjects().data?.some(
      (project) => project.project_id === first.project_id,
    )).toBe(false);
  });

  it("keeps the same session id isolated across distinct process identities and TTYs", () => {
    const firstProcessTaskId = `claude-cli-process-74599-${"3".repeat(32)}`;
    const secondProcessTaskId = `claude-cli-process-74600-${"4".repeat(32)}`;
    const firstPath = makeTempDir("claude-cross-process-first-");
    const secondPath = makeTempDir("claude-cross-process-second-");
    const firstSession = {
      project_id: "claude-cross-process-first",
      project_name: "Claude Cross Process First",
      task_id: "shared-session-id",
      agent: "claude-code",
      cwd: firstPath,
      terminal_tty: "ttys018",
      client_surface: "terminal" as const,
      linked_process_task_id: firstProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...firstSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    expect(processEvent({
      ...firstSession,
      project_id: "claude-cross-process-second",
      project_name: "Claude Cross Process Second",
      cwd: secondPath,
      terminal_tty: "ttys019",
      linked_process_task_id: secondProcessTaskId,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    }).data?.state_changed).toBe(false);
    expect(getProjects().data?.some(
      (project) => project.project_id === "claude-cross-process-second",
    )).toBe(false);

    expect(processEvent({
      ...firstSession,
      task_id: "replacement-session-id",
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "clear",
    }).data?.state_changed).toBe(true);
    const secondSession = {
      ...firstSession,
      project_id: "claude-cross-process-second",
      project_name: "Claude Cross Process Second",
      cwd: secondPath,
      terminal_tty: "ttys019",
      linked_process_task_id: secondProcessTaskId,
    };
    expect(processEvent({
      ...secondSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    }).data?.state_changed).toBe(true);
    expect(processEvent({
      ...secondSession,
      linked_process_task_id: undefined,
      status: "running",
      source: "claude_code_post_tool_use_hook",
    }).data?.state_changed).toBe(true);
    expect(processEvent({
      ...firstSession,
      linked_process_task_id: undefined,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    }).data?.state_changed).toBe(false);
    expect(getProjects().data?.find(
      (project) => project.project_id === secondSession.project_id,
    )?.tasks.find((task) => task.task_id === secondSession.task_id)).toMatchObject({
      current_status: "running",
      terminal_tty: "ttys019",
    });
  });

  it("treats repeated startup resume and clear for the same owner as liveness only", () => {
    const cases = [
      {
        processTaskId: `claude-cli-process-74596-${"f".repeat(32)}`,
        terminalTty: "ttys015",
        status: "waiting_approval",
        source: "claude_code_notification_hook",
        refresh: "startup",
      },
      {
        processTaskId: `claude-cli-process-74597-${"1".repeat(32)}`,
        terminalTty: "ttys016",
        status: "running",
        source: "claude_code_user_prompt_submit_hook",
        refresh: "resume",
      },
      {
        processTaskId: `claude-cli-process-74598-${"2".repeat(32)}`,
        terminalTty: "ttys017",
        status: "error",
        source: "claude_code_stop_failure_hook",
        refresh: "clear",
      },
    ] as const;

    for (const [index, testCase] of cases.entries()) {
      const projectPath = makeTempDir(`claude-session-refresh-${index}-`);
      const session = {
        project_id: `claude-session-refresh-${index}`,
        project_name: `Claude Session Refresh ${index}`,
        task_id: `claude-session-refresh-${index}-session`,
        agent: "claude-code",
        cwd: projectPath,
        terminal_tty: testCase.terminalTty,
        client_surface: "terminal" as const,
        linked_process_task_id: testCase.processTaskId,
        platform: "macos" as const,
      };
      processEvent(claudeWatcherEvent({ task_id: testCase.processTaskId, terminal_tty: testCase.terminalTty }));
      processEvent({
        ...session,
        status: "idle",
        source: "claude_code_session_start_hook",
        claude_session_start_source: "startup",
      });
      processEvent({
        ...session,
        status: testCase.status,
        source: testCase.source,
      });
      processEvent({
        ...session,
        linked_process_task_id: undefined,
        status: testCase.status,
        source: testCase.source,
      });
      expect(getProjects().data?.find(
        (project) => project.project_id === session.project_id,
      )?.tasks.find((task) => task.task_id === session.task_id))
        .not.toHaveProperty("linked_process_task_id");
      const generation = currentTaskGeneration(
        session.project_id,
        session.task_id,
        session.agent,
      );

      expect(processEvent({
        ...session,
        status: "idle",
        source: "claude_code_session_start_hook",
        claude_session_start_source: testCase.refresh,
      }).data?.state_changed).toBe(false);
      expect(getProjects().data?.find(
        (project) => project.project_id === session.project_id,
      )?.tasks.find((task) => task.task_id === session.task_id)).toMatchObject({
        current_status: testCase.status,
        generation,
      });
    }
  });

  it("expires orphaned retired-session tombstones after their process evidence is gone", () => {
    const linkedProcessTaskId = `claude-cli-process-74601-${"5".repeat(32)}`;
    const projectPath = makeTempDir("claude-retired-tombstone-expiry-");
    const firstSession = {
      project_id: "claude-retired-tombstone-expiry",
      project_name: "Claude Retired Tombstone Expiry",
      task_id: "retired-tombstone-first",
      agent: "claude-code",
      cwd: projectPath,
      terminal_tty: "ttys022",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...firstSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    const secondSession = { ...firstSession, task_id: "retired-tombstone-second" };
    processEvent({
      ...secondSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    });
    processEvent({
      ...secondSession,
      status: "inactive",
      source: "claude_code_session_end_hook",
    });
    expect(stateStoreMetricsForTests()).toMatchObject({
      claudeProcessBindings: 0,
      claudeRetiredSessions: 2,
    });

    const beforeExpiry = Date.now();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(beforeExpiry + 31 * 60 * 1000);
      getProjects();
      expect(stateStoreMetricsForTests().claudeRetiredSessions).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a live Claude process epoch fence while its watcher lease is renewed", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const nowMs = Date.parse("2026-09-01T02:00:00.000Z");
      vi.setSystemTime(nowMs);
      const linkedProcessTaskId = `claude-cli-process-74602-${"6".repeat(32)}`;
      const firstPath = makeTempDir("claude-live-epoch-first-");
      const secondPath = makeTempDir("claude-live-epoch-second-");
      getProjects({ watcherLease: "claude-macos" });
      processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys023" }));
      const firstSession = {
        project_id: "claude-live-epoch-first",
        project_name: "Claude Live Epoch First",
        task_id: "claude-live-epoch-first-session",
        agent: "claude-code",
        cwd: firstPath,
        terminal_tty: "ttys023",
        client_surface: "terminal" as const,
        linked_process_task_id: linkedProcessTaskId,
        platform: "macos" as const,
      };
      processEvent({
        ...firstSession,
        status: "idle",
        source: "claude_code_session_start_hook",
        claude_session_start_source: "startup",
      });
      const secondSession = {
        ...firstSession,
        project_id: "claude-live-epoch-second",
        project_name: "Claude Live Epoch Second",
        task_id: "claude-live-epoch-second-session",
        cwd: secondPath,
      };
      processEvent({
        ...secondSession,
        status: "idle",
        source: "claude_code_session_start_hook",
        claude_session_start_source: "resume",
      });

      vi.setSystemTime(nowMs + 31 * 60 * 1000);
      getProjects({ watcherLease: "claude-macos" });
      expect(stateStoreMetricsForTests()).toMatchObject({
        claudeProcessBindings: 1,
        claudeRetiredSessions: 1,
      });
      expect(processEvent({
        ...firstSession,
        status: "waiting_approval",
        source: "claude_code_notification_hook",
      }).data?.state_changed).toBe(false);
      expect(getProjects().data?.some(
        (project) => project.project_id === firstSession.project_id,
      )).toBe(false);
      expect(getProjects().data?.find(
        (project) => project.project_id === secondSession.project_id,
      )?.tasks.some((task) => task.task_id === secondSession.task_id)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the session owner across exact project-bearing process heartbeats", () => {
    const linkedProcessTaskId = `claude-cli-process-74591-${"a".repeat(32)}`;
    const firstPath = makeTempDir("claude-project-heartbeat-first-");
    const secondPath = makeTempDir("claude-project-heartbeat-second-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys010" }));
    const firstSession = {
      project_id: "project-heartbeat-first",
      project_name: "Project Heartbeat First",
      task_id: "project-heartbeat-first-session",
      agent: "claude-code",
      cwd: firstPath,
      terminal_tty: "ttys010",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...firstSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    processEvent({
      ...firstSession,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });

    const heartbeat = processEvent(claudeWatcherEvent({
      project_id: "project-heartbeat-first",
      project_name: "Project Heartbeat First",
      task_id: linkedProcessTaskId,
      cwd: firstPath,
      terminal_tty: "ttys010",
    }));
    expect(heartbeat.ok).toBe(true);

    const replacement = processEvent(claudeSessionStartEvent({
      project_id: "project-heartbeat-second",
      project_name: "Project Heartbeat Second",
      task_id: "project-heartbeat-second-session",
      cwd: secondPath,
      terminal_tty: "ttys010",
      linked_process_task_id: linkedProcessTaskId,
      claude_session_start_source: "resume",
    }));

    expect(replacement.ok).toBe(true);
    expect(getProjects().data?.some(
      (project) => project.project_id === "project-heartbeat-first",
    )).toBe(false);
    expect(getProjects().data?.find(
      (project) => project.project_id === "project-heartbeat-second",
    )?.tasks.map((task) => task.task_id).sort()).toEqual([
      linkedProcessTaskId,
      "project-heartbeat-second-session",
    ].sort());
  });

  it("fails visibly at the bounded session switch limit and recovers on a fresh process", () => {
    const linkedProcessTaskId = `claude-cli-process-74592-${"b".repeat(32)}`;
    const replacementProcessTaskId = `claude-cli-process-74593-${"c".repeat(32)}`;
    const projectPath = makeTempDir("claude-session-switch-capacity-");
    const limitMessage = "Claude reached the session switch limit for this process. Restart Claude Code to continue.";
    const limitError = { project_color: "red", project_status: "error", project_message: limitMessage };
    const sessionBase = {
      project_id: "session-switch-capacity-project",
      project_name: "Session Switch Capacity Project",
      agent: "claude-code" as const,
      cwd: projectPath,
      terminal_tty: "ttys011",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    const watcherBase = {
      project_id: "claude-code-unlinked",
      project_name: "Unlinked",
      agent: "claude-code" as const,
      status: "idle" as const,
      cwd: "",
      platform: "macos" as const,
      source: "claude_code_watcher" as const,
    };

    getProjects({ watcherLease: "claude-macos" });
    processEvent({ ...watcherBase, task_id: linkedProcessTaskId, terminal_tty: "ttys011" });
    for (let index = 0; index <= 64; index += 1) {
      expect(processEvent({
        ...sessionBase,
        task_id: `bounded-session-${index}`,
        status: "idle",
        source: "claude_code_session_start_hook",
        claude_session_start_source: index === 0 ? "startup" : "resume",
      }).ok).toBe(true);
    }

    const blocked = processEvent({
      ...sessionBase,
      task_id: "bounded-session-65",
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    });
    expect(blocked.ok).toBe(true);
    expect(blocked.data).toMatchObject({ state_changed: true, ...limitError });
    const exhaustedProject = getProjects().data?.find((p) => p.project_id === sessionBase.project_id);
    expect(exhaustedProject?.tasks.find((t) => t.task_id === "bounded-session-64")).toMatchObject({
      current_status: "error", current_color: "red", last_message: limitMessage,
    });
    expect(processEvent({
      ...sessionBase, task_id: "bounded-session-64", status: "running", source: "claude_code_post_tool_use_hook",
    }).data?.state_changed).toBe(false);
    expect(processEvent({
      ...sessionBase, task_id: "bounded-session-64", status: "running",
      linked_process_task_id: undefined, source: "claude_code_post_tool_use_hook",
    }).data).toMatchObject({ state_changed: false, ...limitError });

    for (const linked of [true, false]) {
      expect(processEvent({
        ...sessionBase,
        task_id: "bounded-session-64",
        status: "inactive",
        terminal_tty: linked ? "ttys011" : undefined,
        client_surface: linked ? "terminal" : "unknown",
        linked_process_task_id: linked ? linkedProcessTaskId : undefined,
        source: "claude_code_session_end_hook",
      }).data).toMatchObject({ state_changed: false, ...limitError });
    }
    expect(processEvent({
      ...sessionBase,
      task_id: "bounded-session-66",
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "clear",
    }).data).toMatchObject({ state_changed: false, ...limitError });

    for (const terminalTty of [undefined, "ttys999"]) {
      expect(processEvent({ ...watcherBase, task_id: linkedProcessTaskId, terminal_tty: terminalTty }).ok).toBe(true);
      expect(getProjects().data?.find((p) => p.project_id === sessionBase.project_id)).toMatchObject({
        current_color: "red", current_status: "error", last_message: limitMessage,
      });
    }

    const beforeBindingExpiry = Date.now();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(beforeBindingExpiry + 31 * 60 * 1000);
      expect(processEvent({
        ...sessionBase, task_id: "bounded-session-64", status: "running", source: "claude_code_post_tool_use_hook",
      }).data).toMatchObject({ state_changed: false, ...limitError });
    } finally {
      vi.useRealTimers();
    }

    const processGeneration = exhaustedProject?.tasks.find((t) => t.task_id === linkedProcessTaskId)?.generation;
    expect(processGeneration).toMatch(/^[0-9a-f]{32}$/u);
    expect(processEvent({
      ...watcherBase,
      project_id: sessionBase.project_id,
      project_name: sessionBase.project_name,
      cwd: projectPath,
      terminal_tty: "ttys011",
      task_id: linkedProcessTaskId,
      status: "inactive",
      expected_generation: processGeneration,
    }).ok).toBe(true);
    expect(getProjects().data?.some((p) => p.project_id === sessionBase.project_id)).toBe(false);

    processEvent({ ...watcherBase, task_id: replacementProcessTaskId, terminal_tty: "ttys012" });
    expect(processEvent({
      ...sessionBase,
      project_id: "fresh-process-project",
      project_name: "Fresh Process Project",
      task_id: "fresh-process-session",
      status: "idle",
      terminal_tty: "ttys012",
      linked_process_task_id: replacementProcessTaskId,
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    }).ok).toBe(true);
  });

  it("never revives a retired session while the replacement owner is provisional", () => {
    const linkedProcessTaskId = `claude-cli-process-74590-${"9".repeat(32)}`;
    const firstPath = makeTempDir("claude-retired-owner-first-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeWatcherEvent({ task_id: linkedProcessTaskId, terminal_tty: "ttys009" }));
    const retiredSession = {
      project_id: "retired-session-project",
      project_name: "Retired Session Project",
      task_id: "retired-session",
      agent: "claude-code",
      cwd: firstPath,
      terminal_tty: "ttys009",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...retiredSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    processEvent({
      ...retiredSession,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });
    const replacementSession = {
      project_id: "claude-code-unlinked",
      project_name: "未关联项目",
      task_id: "replacement-provisional-session",
      agent: "claude-code",
      cwd: "",
      terminal_tty: "ttys009",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...replacementSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "resume",
    });

    const lateNotification = processEvent({
      ...retiredSession,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });
    const lateImplicitPostTool = processEvent({
      ...retiredSession,
      linked_process_task_id: undefined,
      status: "running",
      source: "claude_code_post_tool_use_hook",
    });
    const lateSessionStart = processEvent({
      ...retiredSession,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });

    expect(lateNotification.data?.state_changed).toBe(false);
    expect(lateImplicitPostTool.data?.state_changed).toBe(false);
    expect(lateSessionStart.data?.state_changed).toBe(false);
    expect(getProjects().data?.some(
      (project) => project.project_id === "retired-session-project",
    )).toBe(false);
    expect(getProjects().data?.find(
      (project) => project.project_id === "claude-code-unlinked",
    )?.tasks.map((task) => task.task_id).sort()).toEqual([
      linkedProcessTaskId,
      "replacement-provisional-session",
    ].sort());

    processEvent({
      ...replacementSession,
      status: "inactive",
      source: "claude_code_session_end_hook",
    });
    const lateAfterReplacementEnd = processEvent({
      ...retiredSession,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });
    expect(lateAfterReplacementEnd.data?.state_changed).toBe(false);
    expect(processEvent({
      ...retiredSession,
      project_id: "next-session-project",
      project_name: "Next Session Project",
      task_id: "next-session",
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "clear",
    }).data?.state_changed).toBe(true);
  });

  it("treats compact as a same-session refresh without changing status", () => {
    const linkedProcessTaskId = `claude-cli-process-74585-${"4".repeat(32)}`;
    const projectPath = makeTempDir("claude-compact-owner-");
    getProjects({ watcherLease: "claude-macos" });
    processEvent(claudeEvent({
      project_id: "claude-code-unlinked",
      project_name: "未关联项目",
      task_id: linkedProcessTaskId,
      status: "idle",
      terminal_tty: "ttys003",
      source: "claude_code_watcher",
    }));
    const session = {
      project_id: "compact-session-project",
      project_name: "Compact Session Project",
      task_id: "compact-session",
      agent: "claude-code",
      cwd: projectPath,
      terminal_tty: "ttys003",
      client_surface: "terminal" as const,
      linked_process_task_id: linkedProcessTaskId,
      platform: "macos" as const,
    };
    processEvent({
      ...session,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "startup",
    });
    processEvent({
      ...session,
      status: "waiting_approval",
      source: "claude_code_notification_hook",
    });
    const generation = currentTaskGeneration(
      session.project_id,
      session.task_id,
      session.agent,
    );

    expect(processEvent({
      ...session,
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "compact",
    }).data?.state_changed).toBe(false);
    const task = getProjects().data?.find(
      (project) => project.project_id === session.project_id,
    )?.tasks.find((candidate) => candidate.task_id === session.task_id);
    expect(task?.current_status).toBe("waiting_approval");
    expect(task?.generation).toBe(generation);

    expect(processEvent({
      ...session,
      task_id: "different-compact-session",
      status: "idle",
      source: "claude_code_session_start_hook",
      claude_session_start_source: "compact",
    }).data?.state_changed).toBe(false);
    expect(getProjects().data?.some((project) => project.tasks.some(
      (candidate) => candidate.task_id === "different-compact-session",
    ))).toBe(false);
  });
});
