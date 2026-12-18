import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CODEX_DAEMON_OWNED_ROW_LIMIT,
  CODEX_RECONCILIATION_REPORT_LIMIT,
  CodexReportTracker,
  codexDesktopPresenceReports,
  codexReportSignature,
  markInactiveCodexTasks,
  projectIdFromPath,
  retireCodexSignalIssue,
} from "./watcher.js";
import { inspectCodexDesktopStateHealth, readCodexDesktopState } from "./cold-boot-unread-enhancer.js";
import {
  LOCAL_PROJECT_A,
  UNREAD_BINDING,
  unreadState,
  processRow,
  reconcileCodexSnapshot,
  codexAcknowledgementRow,
  codexDaemonTaskRow,
} from "./__tests__/watcher-fixture.js";

test("fails task reconciliation when project loading or an inactive delivery fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const projectResponse = {
    ok: true,
    status: 200,
    data: {
      ok: true,
      data: [{
        project_id: "codex-example",
        project_name: "Example",
        repo_path: "/tmp/example",
        tasks: [codexDaemonTaskRow({
          project_id: "codex-example",
          task_id: "codex-desktop-codex-example",
          cwd: "/tmp/example",
          updated_at: "2026-08-03T00:00:00.000Z",
        })],
      }],
    },
  } as never;
  const reports: string[] = [];

  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => projectResponse,
    async (
      projectName,
      status,
      _message,
      cwd = "",
      taskId = "codex-main",
      _source = "codex-desktop-adapter",
      _terminalTty = "",
      _timestamp = "",
      force = false,
      _completionId = "",
      expectedGeneration = "",
    ) => {
      reports.push(`${projectName}:${status}:${cwd}:${taskId}:${force}:${expectedGeneration}`);
      return "delivered";
    },
  ), true);
  assert.deepEqual(reports, [
    `Example:inactive:/tmp/example:codex-desktop-codex-example:true:${"a".repeat(32)}`,
  ]);

  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => ({ ok: false, status: 503, data: { ok: false } }),
  ), false);
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => projectResponse,
    async () => "failed",
  ), false);
});

test("performs zero reconciliation when the Codex source snapshot is not authoritative", async () => {
  let loadCalls = 0;
  let reportCalls = 0;
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => {
      loadCalls += 1;
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          data: [{
            project_id: "codex-existing",
            project_name: "Existing",
            repo_path: "/tmp/existing",
            tasks: [codexDaemonTaskRow({
              project_id: "codex-existing",
              task_id: "codex-desktop-codex-existing",
              cwd: "/tmp/existing",
              updated_at: "2026-08-03T00:00:00.000Z",
            })],
          }],
          acknowledged_completions: [codexAcknowledgementRow({
            project_id: "codex-existing",
            project_name: "Existing",
            task_id: "existing-ack",
            completion_id: "b".repeat(64),
            cwd: "/tmp/existing",
            generation: "c".repeat(32),
          })],
        },
      } as never;
    },
    async () => {
      reportCalls += 1;
      return "delivered";
    },
    [],
    new CodexReportTracker(),
    "none",
  ), false);
  assert.equal(loadCalls, 0);
  assert.equal(reportCalls, 0);
});

test("a healthy empty Codex snapshot retires both task and minimal acknowledgement by generation", async () => {
  const taskGeneration = "4".repeat(32);
  const acknowledgementGeneration = "5".repeat(32);
  const reports: Array<{
    projectName: string;
    cwd: string;
    taskId: string;
    generation: string;
  }> = [];
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [{
          project_id: "codex-gone",
          project_name: "Gone",
          repo_path: "/tmp/gone",
          tasks: [codexDaemonTaskRow({
            project_id: "codex-gone",
            task_id: "codex-desktop-codex-gone",
            cwd: "/tmp/gone",
            generation: taskGeneration,
            updated_at: "2026-08-03T00:00:00.000Z",
          })],
        }],
        acknowledged_completions: [codexAcknowledgementRow({
          project_id: "codex-gone",
          task_id: "gone-ack",
          completion_id: "6".repeat(64),
          generation: acknowledgementGeneration,
        })],
      },
    } as never),
    async (
      projectName,
      _status,
      _message,
      cwd,
      taskId,
      _source,
      _terminalTty,
      _timestamp,
      _force,
      _completionId,
      expectedGeneration,
    ) => {
      if (typeof taskId !== "string" || typeof expectedGeneration !== "string") {
        throw new Error("Codex reconciliation must provide task identity and generation");
      }
      reports.push({
        projectName: String(projectName || ""),
        cwd: String(cwd || ""),
        taskId,
        generation: expectedGeneration,
      });
      return "delivered";
    },
  ), true);
  assert.deepEqual(reports, [
    {
      projectName: "codex-gone",
      cwd: "",
      taskId: "gone-ack",
      generation: acknowledgementGeneration,
    },
    {
      projectName: "Gone",
      cwd: "/tmp/gone",
      taskId: "codex-desktop-codex-gone",
      generation: taskGeneration,
    },
  ]);
});

test("retires a native CLI session only when a newer process snapshot proves the instance exited", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const generation = "1".repeat(32);
  const started = "Mon Aug 3 00:00:00 2026";
  const birth = Date.parse(started + " UTC");
  const task = {project_id: "cli-project", cwd: "/tmp/cli", task_id: id, generation, updated_at: new Date(birth + 1000).toISOString(),
    agent: "codex-desktop", source: "codex_hook_user_prompt_submit", current_status: "running", platform: "macos",
    client_surface: "terminal", terminal_tty: "ttys001", codex_process_instance: `123:${birth + 50}`};
  const snapshot = async () => ({ok: true, status: 200,
    data: {ok: true, data: [{project_id: task.project_id, project_name: "CLI", tasks: [task]}]}} as never);
  const reports: unknown[] = [];
  const processes = new Map([[123, {pid: 123, executable: "/usr/local/bin/codex", terminalTty: task.terminal_tty, startedAtMs: birth, startIdentity: started}]]);
  const poll = (at: number) => markInactiveCodexTasks(new Set(), undefined, snapshot, async (...args) => {
    reports.push([args[1], args[4], args[10]]);
    return "delivered";
  }, [], new CodexReportTracker(), "complete", undefined, {processSnapshotAtMs: at, desktopRunning: false,
    processes, views: new Map(), mapped: new Set(), unread: new Set(), observedUnread: new Map()});
  assert.equal(await poll(birth + 2000), true);
  processes.clear();
  assert.equal(await poll(birth), true);
  assert.deepEqual(reports, []);
  processes.set(123, {pid: 123, executable: "/usr/local/bin/codex", terminalTty: task.terminal_tty, startedAtMs: birth + 3000, startIdentity: "Mon Aug 3 00:00:03 2026"});
  assert.equal(await poll(birth + 4000), true);
  assert.deepEqual(reports, [["inactive", id, generation]]);
});

test("bounds Codex owned rows independently and caps one reconciliation round", async () => {
  const tasks = Array.from({ length: CODEX_DAEMON_OWNED_ROW_LIMIT }, (_, index) => ({
    project_id: "codex-capacity",
    agent: "codex-desktop",
    platform: "macos",
    source: "codex-cli-adapter",
    task_id: `codex-cli-process-${index + 1}-${(index + 1).toString(16).padStart(16, "0")}`,
    cwd: "/tmp/capacity",
    generation: index.toString(16).padStart(32, "0"),
    updated_at: "2026-08-03T00:00:00.000Z",
  }));
  const acknowledgements = Array.from(
    { length: CODEX_DAEMON_OWNED_ROW_LIMIT },
    (_, index) => ({
      project_id: "codex-capacity",
      project_name: "Capacity",
      agent: "codex-desktop",
      platform: "macos",
      source: "ui_user_ack",
      task_id: `ack-${index}`,
      completion_id: (index + 1).toString(16).padStart(64, "0"),
      cwd: "/tmp/capacity",
      generation: (index + 1).toString(16).padStart(32, "0"),
    }),
  );
  assert.deepEqual(await reconcileCodexSnapshot({
    data: [{
      project_id: "codex-capacity",
      project_name: "Capacity",
      repo_path: "/tmp/capacity",
      tasks,
    }],
    acknowledged_completions: acknowledgements,
  }), { accepted: true, reports: CODEX_RECONCILIATION_REPORT_LIMIT });
});

test("rejects 257 Codex tasks or acknowledgements before any report", async () => {
  const task = (index: number) => ({
    project_id: "codex-overflow",
    agent: "codex-desktop",
    platform: "macos",
    source: "codex-cli-adapter",
    task_id: `codex-cli-process-${index + 1}-${(index + 1).toString(16).padStart(16, "0")}`,
    cwd: "/tmp/overflow",
    generation: (index + 1).toString(16).padStart(32, "0"),
    updated_at: "2026-08-03T00:00:00.000Z",
  });
  const acknowledgement = (index: number) => ({
    project_id: "codex-overflow",
    project_name: "Overflow",
    agent: "codex-desktop",
    platform: "macos",
    source: "ui_user_ack",
    task_id: `ack-${index}`,
    completion_id: (index + 1).toString(16).padStart(64, "0"),
    generation: (index + 1).toString(16).padStart(32, "0"),
  });
  for (const overflowTarget of ["tasks", "acknowledgements"] as const) {
    assert.deepEqual(await reconcileCodexSnapshot({
      data: [{
        project_id: "codex-overflow",
        project_name: "Overflow",
        repo_path: "/tmp/overflow",
        tasks: overflowTarget === "tasks"
          ? Array.from({ length: CODEX_DAEMON_OWNED_ROW_LIMIT + 1 }, (_, index) => task(index))
          : [],
      }],
      acknowledged_completions: overflowTarget === "acknowledgements"
        ? Array.from(
          { length: CODEX_DAEMON_OWNED_ROW_LIMIT + 1 },
          (_, index) => acknowledgement(index),
        )
        : [],
    }), { accepted: false, reports: 0 }, overflowTarget);
  }
});

test("rejects an invalid owned Codex tail before any bounded report", async () => {
  const acknowledgements = Array.from(
    { length: CODEX_DAEMON_OWNED_ROW_LIMIT },
    (_, index) => ({
      project_id: "codex-tail",
      project_name: "Tail",
      agent: "codex-desktop",
      platform: "macos",
      source: "ui_user_ack",
      task_id: `ack-${index}`,
      completion_id: (index + 1).toString(16).padStart(64, "0"),
      generation: index === CODEX_DAEMON_OWNED_ROW_LIMIT - 1
        ? "invalid"
        : (index + 1).toString(16).padStart(32, "0"),
    }),
  );
  assert.deepEqual(await reconcileCodexSnapshot({
    data: [],
    acknowledged_completions: acknowledgements,
  }), { accepted: false, reports: 0 });
});

test("macOS Codex reconciliation ignores explicit Windows tasks and acknowledgements", async () => {
  assert.deepEqual(await reconcileCodexSnapshot({
    data: [{
      project_id: "codex-windows",
      project_name: "Windows",
      repo_path: "C:\\work\\windows",
      tasks: [{
        project_id: "codex-windows",
        agent: "codex-desktop",
        platform: "windows",
        source: "windows_platform_watcher",
        task_id: "codex-windows-process-42-202608030000000",
        cwd: "C:\\work\\windows",
        generation: "a".repeat(32),
        updated_at: "2026-08-03T00:00:00.000Z",
      }],
    }],
    acknowledged_completions: [{
      project_id: "codex-windows",
      project_name: "Windows",
      agent: "codex-desktop",
      platform: "windows",
      source: "ui_user_ack",
      task_id: "windows-ack",
      completion_id: "b".repeat(64),
      generation: "c".repeat(32),
    }],
  }), { accepted: true, reports: 0 });
});

test("macOS Codex reconciliation rejects unknown platform or source ownership", async () => {
  for (const invalidTarget of [
    "task-platform-missing",
    "task-platform-unknown",
    "ack-platform-missing",
    "ack-platform-unknown",
    "task-source",
    "task-source-id-cli",
    "task-source-id-unread",
    "task-agent-alias",
    "task-agent-case",
    "task-agent-cross",
    "ack-source-missing",
    "ack-source-unknown",
    "ack-source-cross-tool",
    "ack-agent-alias",
    "ack-agent-case",
    "ack-agent-cross",
  ] as const) {
    const task: Record<string, unknown> = {
      project_id: "codex-owned",
      agent: "codex-desktop",
      platform: invalidTarget === "task-platform-unknown" ? "linux" : "macos",
      source: invalidTarget === "task-source" ? "grok_build_macos_watcher" : "codex-desktop-adapter",
      task_id: "codex-desktop-codex-owned",
      cwd: "/tmp/owned",
      generation: "d".repeat(32),
      updated_at: "2026-08-03T00:00:00.000Z",
    };
    const acknowledgement: Record<string, unknown> = {
      project_id: "codex-owned",
      project_name: "Owned",
      agent: "codex-desktop",
      platform: invalidTarget === "ack-platform-unknown" ? "linux" : "macos",
      source: invalidTarget === "ack-source-unknown"
        ? "codex_evil_ack"
        : invalidTarget === "ack-source-cross-tool"
        ? "claude_code_visible_ack_hook"
        : "ui_user_ack",
      task_id: "owned-ack",
      completion_id: "e".repeat(64),
      generation: "f".repeat(32),
    };
    if (invalidTarget === "task-platform-missing") delete task.platform;
    if (invalidTarget === "ack-platform-missing") delete acknowledgement.platform;
    if (invalidTarget === "ack-source-missing") delete acknowledgement.source;
    if (invalidTarget === "task-source-id-cli") task.source = "codex-cli-adapter";
    if (invalidTarget === "task-source-id-unread") task.source = "codex_desktop_unread";
    if (invalidTarget === "task-agent-alias") task.agent = "codex";
    if (invalidTarget === "task-agent-case") task.agent = "CODEX-DESKTOP";
    if (invalidTarget === "task-agent-cross") task.agent = "grok-build";
    if (invalidTarget === "ack-agent-alias") acknowledgement.agent = "codex";
    if (invalidTarget === "ack-agent-case") acknowledgement.agent = "CODEX-DESKTOP";
    if (invalidTarget === "ack-agent-cross") {
      acknowledgement.agent = "grok-build";
      acknowledgement.source = "codex_desktop_view_ack";
    }
    assert.deepEqual(await reconcileCodexSnapshot({
      data: [{
        project_id: "codex-owned",
        project_name: "Owned",
        repo_path: "/tmp/owned",
        tasks: [task],
      }],
      acknowledged_completions: [acknowledgement],
    }), { accepted: false, reports: 0 }, invalidTarget);
  }
});

test("prevalidates all Codex tasks and acknowledgements before any inactive post", async () => {
  assert.deepEqual(await reconcileCodexSnapshot({
    data: [{
      project_id: "codex-example",
      project_name: "Example",
      repo_path: "/tmp/example",
      tasks: [{
        project_id: "codex-example",
        agent: "codex-desktop",
        task_id: "codex-desktop-codex-example",
        cwd: "/tmp/example",
      }],
    }],
    acknowledged_completions: [codexAcknowledgementRow({
      project_id: "codex-example",
      project_name: "Example",
      task_id: "existing-ack",
      source: "codex_desktop_view_ack",
      completion_id: "d".repeat(64),
      cwd: "/tmp/example",
      generation: "e".repeat(32),
    })],
  }), { accepted: false, reports: 0 });
});

test("retires the Codex signal task only with its exact daemon generation", async () => {
  const generation = "b".repeat(32);
  const observed: string[] = [];
  assert.equal(await retireCodexSignalIssue(
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [{
          project_id: "codex-codex-status-source",
          project_name: "Codex status source",
          current_status: "adapter_failed",
          current_color: "red",
          tasks: [{
            project_id: "codex-codex-status-source",
            agent: "codex-desktop",
            task_id: "codex-signal-source",
            current_status: "adapter_failed",
            current_color: "red",
            host: "direct",
            generation,
          }],
        }],
      },
    }),
    async (
      _projectName,
      status,
      _message,
      _cwd,
      taskId,
      _source,
      _terminalTty,
      _timestamp,
      force,
      _completionId,
      expectedGeneration,
    ) => {
      observed.push(`${status}:${taskId}:${force}:${expectedGeneration}`);
      return "delivered";
    },
  ), "delivered");
  assert.deepEqual(observed, [
    `inactive:codex-signal-source:true:${generation}`,
  ]);
});

test("fails Codex signal retirement closed when its daemon generation is absent", async () => {
  let reportCalls = 0;
  assert.equal(await retireCodexSignalIssue(
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [{
          project_id: "codex-codex-status-source",
          project_name: "Codex status source",
          current_status: "adapter_failed",
          current_color: "red",
          tasks: [{
            project_id: "codex-codex-status-source",
            agent: "codex-desktop",
            task_id: "codex-signal-source",
            current_status: "adapter_failed",
            current_color: "red",
          }],
        }],
      },
    } as never),
    async () => {
      reportCalls += 1;
      return "delivered";
    },
  ), "failed");
  assert.equal(reportCalls, 0);
});

test("reconciles restart, missing, and transitioned current state without duplicate posts", async () => {
  const projectPath = "/Users/fixture/work/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const currentKeys = new Set([`${projectId}:${taskId}`]);
  const currentReports = [{
    projectName: "Project A",
    status: "idle",
    message: "Codex connected",
    projectPath,
    taskId,
    source: "codex-desktop-adapter",
  }];
  const idle = { current_status: "idle", current_color: "green", last_message: "Codex connected" };
  const stored = (generation: string) => ({
    project_id: projectId, project_name: "Project A", repo_path: projectPath, ...idle,
    tasks: [{
      project_id: projectId, agent: "codex-desktop", platform: "macos", task_id: taskId,
      source: "codex-desktop-adapter", cwd: projectPath, ...idle, generation,
      updated_at: "2026-08-03T00:00:00.000Z",
    }],
  });
  const unread = { ...currentReports[0], status: "waiting_confirm",
    message: "New reply", source: "codex_desktop_unread" };
  for (const { data, reports, expected } of [
    { data: [], reports: currentReports, expected: [true] },
    { data: [stored("1".repeat(32))], reports: currentReports, expected: [] },
    // Cold-start unread can only create a missing thread.
    { data: [stored("2".repeat(32))], reports: [unread], expected: [] },
  ]) {
    const forced: boolean[] = [];
    assert.equal(await markInactiveCodexTasks(
      currentKeys, undefined,
      async () => ({ ok: true, status: 200, data: { ok: true, data } } as never),
      async (...args) => { forced.push(args[8] ?? false); return "delivered"; },
      reports,
    ), true);
    assert.deepEqual(forced, expected);
  }
});

test("Codex desktop presence is restored once and retired only after its exact process exits", async () => {
  const [presence] = codexDesktopPresenceReports(
    [processRow(99867, "??", "Sun Aug 2 02:58:46 2026", "/Applications/Codex.app/Contents/MacOS/Codex")],
  );
  const task = {
    project_id: "codex-desktop-presence", agent: "codex-desktop", platform: "macos",
    source: "codex-desktop-adapter", task_id: presence.taskId,
    cwd: "", current_status: "idle", current_color: "green",
    // The daemon summarizes this presence as idle. Wording alone must not force another post.
    last_message: "Codex is idle", generation: "1".repeat(32),
    updated_at: "2026-08-03T00:00:00.000Z",
  };
  let daemonTasks: typeof task[] = [];
  const reports: unknown[][] = [];
  const load = async () => ({
    ok: true, status: 200, data: { ok: true, data: daemonTasks.length ? [{
      project_id: "codex-desktop-presence", project_name: "Codex",
      tasks: daemonTasks,
    }] : [], acknowledged_completions: [] },
  } as never);
  const report = async (...args: unknown[]) => {
    reports.push(args);
    return "delivered" as const;
  };
  const keys = new Set([`codex-desktop-presence:${presence.taskId}`]);
  assert.equal(await markInactiveCodexTasks(keys, undefined, load, report, [presence]), true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.[1], "idle");
  assert.equal(reports[0]?.[11], "codex-desktop-presence");
  reports.length = 0;
  daemonTasks = [task];
  assert.equal(await markInactiveCodexTasks(keys, undefined, load, report, [presence]), true);
  assert.deepEqual(reports, []);
  assert.equal(await markInactiveCodexTasks(new Set(), undefined, load, report, []), true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.[1], "inactive");
  assert.equal(reports[0]?.[11], "codex-desktop-presence");
});

test("successful reconciliation releases report signatures missing locally and in daemon", async () => {
  const tracker = new CodexReportTracker();
  tracker.remember("project-a:codex-desktop-project-a", "current");
  tracker.remember("project-gone:thread-gone", "stale");
  const projectPath = "/Users/fixture/work/project-a";
  const currentKeys = new Set(["project-a:codex-desktop-project-a"]);
  const daemonSnapshot = {
    ok: true,
    status: 200,
    data: {
      ok: true,
      data: [{
        project_id: "project-a",
        project_name: "Project A",
        repo_path: projectPath,
        tasks: [codexDaemonTaskRow({
          project_id: "project-a",
          task_id: "codex-desktop-project-a",
          cwd: projectPath,
          current_status: "idle",
          generation: "3".repeat(32),
          updated_at: "2026-08-03T00:00:00.000Z",
        })],
      }],
    },
  } as never;

  assert.equal(await markInactiveCodexTasks(
    currentKeys,
    undefined,
    async () => daemonSnapshot,
    async () => "delivered",
    [],
    tracker,
  ), true);
  assert.equal(tracker.size, 1);
  assert.equal(tracker.has("project-a:codex-desktop-project-a"), true);
  assert.equal(tracker.has("project-gone:thread-gone"), false);

  tracker.remember("project-gone:thread-gone", "retry");
  assert.equal(await markInactiveCodexTasks(
    currentKeys,
    undefined,
    async () => ({ ok: false, status: 503, data: { ok: false } }),
    async () => "delivered",
    [],
    tracker,
  ), false);
  assert.equal(tracker.size, 2);
});

test("does not treat an idle observation timestamp as a Codex state change", () => {
  const idle = {
    taskId: "thread-1",
    status: "idle",
    message: "Codex connected",
    projectPath: "/Users/fixture/work/project",
    source: "codex-desktop-adapter",
    terminalTty: "",
  };
  assert.equal(
    codexReportSignature({ ...idle, timestamp: "2026-07-16T00:00:00Z" }),
    codexReportSignature({ ...idle, timestamp: "2026-07-16T00:00:05Z" }),
  );
  assert.notEqual(
    codexReportSignature({ ...idle, status: "waiting_confirm", timestamp: "2026-07-16T00:00:00Z" }),
    codexReportSignature({ ...idle, status: "waiting_confirm", timestamp: "2026-07-16T00:00:05Z" }),
  );
  assert.notEqual(
    codexReportSignature({
      ...idle,
      status: "waiting_confirm",
      timestamp: "",
      completionId: "a".repeat(64),
    }),
    codexReportSignature({
      ...idle,
      status: "waiting_confirm",
      timestamp: "",
      completionId: "b".repeat(64),
    }),
  );
});

test("accepts a loaded Codex desktop state with no current projects", async () => {
  const emptyLoadedState = {
    projectNamesByPath: new Map<string, string>(),
    threadProjectPathsById: new Map<string, string>(),
    unreadThreadIds: new Set<string>(),
    unreadStateLoaded: true,
    localProjectsLoaded: true,
    threadProjectAssignmentsLoaded: true,
    threadProjectMappingsComplete: true,
    loaded: true,
  };
  assert.deepEqual(await inspectCodexDesktopStateHealth(emptyLoadedState), { ok: true });
  assert.equal((await inspectCodexDesktopStateHealth({ ...emptyLoadedState, loaded: false })).ok, false);
  assert.deepEqual(await inspectCodexDesktopStateHealth({
    ...emptyLoadedState,
    unreadStateLoaded: false,
  }), { ok: false, message: "Codex unread status is unavailable" });
  assert.equal((await inspectCodexDesktopStateHealth({
    ...emptyLoadedState,
    localProjectsLoaded: false,
  })).ok, false);
  assert.equal((await inspectCodexDesktopStateHealth({
    ...emptyLoadedState,
    threadProjectAssignmentsLoaded: false,
  })).ok, false);
  assert.equal((await inspectCodexDesktopStateHealth({
    ...emptyLoadedState,
    threadProjectMappingsComplete: false,
  })).ok, false);
});

test("partial process evidence rejects desktop lifecycle reports", async () => {
  const calls: unknown[][] = [];
  const current = {
    projectName: "Fixture", projectPath: "/tmp/codex-partial", taskId: "current-thread",
    status: "working", message: "Codex is running", source: "codex-desktop-adapter",
  };
  const snapshot = async () => ({ ok: true, status: 200, data: {
    ok: true, data: [], acknowledged_completions: [codexAcknowledgementRow({
      project_id: "old-project",
      task_id: "old-thread",
      completion_id: "a".repeat(64),
    })],
  }});
  const report = async (...args: unknown[]) => { calls.push(args); return "delivered" as const; };
  assert.equal(await markInactiveCodexTasks(new Set(), undefined, snapshot, report, [current], new CodexReportTracker(), "positive_only"), false);
  assert.equal(calls.length, 0);
  for (const overrides of [
    { status: "inactive" }, { status: "confirmed" }, { status: "waiting_confirm" },
    { source: "codex_desktop_unread" }, { source: "codex_desktop_view_ack" },
  ]) {
    calls.length = 0;
    assert.equal(await markInactiveCodexTasks(new Set(), undefined, snapshot, report, [{ ...current, ...overrides }], new CodexReportTracker(), "positive_only"), false);
    assert.equal(calls.length, 0);
  }
});

test("malformed skipped Codex state cannot retire tasks or acknowledgements", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-skipped-reconciliation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, "state.json");
  fs.writeFileSync(statePath, '{"local-projects":{},"thread-project-assignments":{},'
    + `${JSON.stringify(unreadState([])).slice(1, -1)},`
    + '"ignored":"PRIVATE_SKIPPED_STRING\\x"}');
  const state = readCodexDesktopState(statePath);
  const health = await inspectCodexDesktopStateHealth(state);
  assert.equal(health.ok, false);
  let snapshotLoads = 0;
  let reportCalls = 0;
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => {
      snapshotLoads += 1;
      throw new Error("invalid state cannot become an authoritative empty snapshot");
    },
    async () => {
      reportCalls += 1;
      return "delivered";
    },
    [],
    undefined,
    health.ok ? "complete" : "none",
  ), false);
  assert.equal(snapshotLoads, 0);
  assert.equal(reportCalls, 0);
});

test("keeps old daemon task and acknowledgement when raw Codex unread state has no project mapping", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-unmapped-unread-"));
  const statePath = path.join(root, ".codex-global-state.json");
  const threadId = "00000002-0000-7000-a000-000000000002";
  fs.writeFileSync(statePath, JSON.stringify({
    "local-projects": {},
    "thread-project-assignments": {
      [threadId]: { projectId: LOCAL_PROJECT_A, projectKind: "local" },
    },
    ...unreadState([threadId]),
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const state = readCodexDesktopState(statePath, undefined, UNREAD_BINDING);
  assert.equal(state.loaded, true);
  assert.deepEqual([...state.unreadThreadIds], [threadId]);
  assert.equal(state.threadProjectPathsById.has(threadId), false);
  const health = await inspectCodexDesktopStateHealth(state);
  assert.deepEqual(health, {
    ok: false,
    message: "Current Codex thread has no project mapping",
  });

  let snapshotLoads = 0;
  let reportCalls = 0;
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => {
      snapshotLoads += 1;
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          data: [{
            project_id: "old-project",
            project_name: "Old Project",
            repo_path: "/tmp/old-project",
            tasks: [codexDaemonTaskRow({
              project_id: "old-project",
              source: "codex_desktop_unread",
              task_id: threadId,
              cwd: "/tmp/old-project",
              updated_at: "2026-08-03T00:00:00.000Z",
            })],
          }],
          acknowledged_completions: [codexAcknowledgementRow({
            project_id: "old-project",
            project_name: "Old Project",
            task_id: threadId,
            completion_id: "b".repeat(64),
            generation: "c".repeat(32),
          })],
        },
      } as never;
    },
    async () => {
      reportCalls += 1;
      return "delivered";
    },
    [],
    undefined,
    health.ok ? "complete" : "none",
  ), false);
  assert.equal(snapshotLoads, 0);
  assert.equal(reportCalls, 0);
});
