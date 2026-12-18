import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTestRuntime } from "./__tests__/event-factory.js";
import { resolveJumpTarget as resolveWithHandle } from "./jump.js";
import { antigravityTerminalApp } from "./adapters/antigravity.js";
import { getCodexThreadId } from "./adapters/codex.js";
import { terminalAppForProcess, uniqueSessionForCwd } from "./adapters/terminal.js";

const { runtime } = useTestRuntime();
const handle = "a".repeat(64);
const resolveJumpTarget = (target: Parameters<typeof resolveWithHandle>[0]) => resolveWithHandle(target, handle, runtime().planner);

describe("terminal ownership", () => {
  it("walks process ancestry instead of guessing between Terminal and iTerm", () => {
    const rows = [
      {
        pid: 100,
        ppid: 1,
        tty: "??",
        command: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
      },
      { pid: 101, ppid: 100, tty: "ttys000", command: "login" },
      { pid: 102, ppid: 101, tty: "ttys000", command: "Claude" },
      {
        pid: 200,
        ppid: 1,
        tty: "??",
        command: "/Applications/iTerm.app/Contents/MacOS/iTerm2",
      },
      { pid: 201, ppid: 200, tty: "ttys001", command: "-zsh" },
      { pid: 202, ppid: 201, tty: "ttys001", command: "codex" },
      { pid: 300, ppid: 1, tty: "ttys002", command: "claude" },
    ];

    expect(terminalAppForProcess(102, rows)).toBe("terminal");
    expect(terminalAppForProcess(202, rows)).toBe("iterm2");
    expect(terminalAppForProcess(300, rows)).toBeNull();
  });

  it("finds only a live agy on the exact TTY beneath Terminal or iTerm", () => {
    const rows = [
      { pid: 10, ppid: 1, tty: "??", command: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
      { pid: 20, ppid: 10, tty: "ttys010", command: "/bin/zsh" },
      { pid: 21, ppid: 20, tty: "ttys010", command: "/fixture/bin/agy" },
      { pid: 22, ppid: 20, tty: "ttys011", command: "/fixture/bin/helper agy" },
      { pid: 23, ppid: 1, tty: "ttys012", command: "/fixture/bin/agy" },
    ];
    expect(antigravityTerminalApp("ttys010", rows)).toBe("iterm2");
    expect(antigravityTerminalApp("ttys011", rows)).toBeNull();
    expect(antigravityTerminalApp("ttys012", rows)).toBeNull();
  });

  it("refuses to guess when multiple live sessions have the same cwd", () => {
    const sessions = [
      { cwd: "/tmp/shared-project", tty: "ttys000", terminalApp: "terminal" as const },
      { cwd: "/tmp/shared-project", tty: "ttys001", terminalApp: "terminal" as const },
    ];

    expect(uniqueSessionForCwd(sessions, "/tmp/shared-project")).toBeNull();
    expect(uniqueSessionForCwd(sessions.slice(0, 1), "/tmp/shared-project")).toEqual(sessions[0]);
  });

  it("treats wrapper and CLI process rows on one terminal tab as one session", () => {
    const sessions = [
      { cwd: "/tmp/shared-project", tty: "ttys000", terminalApp: "terminal" as const, pid: 100 },
      { cwd: "/tmp/shared-project", tty: "/dev/ttys000", terminalApp: "terminal" as const, pid: 101 },
    ];

    expect(uniqueSessionForCwd(sessions, "/tmp/shared-project")).toEqual(sessions[0]);
  });
});

describe("jump target resolution", () => {
  it("uses the exact Antigravity desktop ID without guessing from the project or cwd", async () => {
    const target = { agent: "antigravity", projectName: "Fixture", clientSurface: "desktop" as const };
    const taskId = "Thread-1._x";
    expect(await resolveJumpTarget({ ...target, taskId })).toEqual({
      ok: true, data: { handle, target_label: "Antigravity", planned_precision: "exact_session", bundle_id: "com.google.antigravity", kind: "ax_focus", detail: taskId, projectName: "Fixture" },
    });
    expect(await resolveJumpTarget({ ...target, taskId, projectName: "" })).toEqual({
      ok: true, data: { handle, target_label: "Antigravity", planned_precision: "exact_session", bundle_id: "com.google.antigravity", kind: "ax_focus", detail: taskId },
    });
    const resolved = (cwd: string) => resolveJumpTarget({ ...target, taskId, cwd });
    expect((await resolved("/synthetic/folder-name/")).data).toMatchObject({ workspaceName: "folder-name" });
    for (const cwd of ["", "relative/folder", "/", "/synthetic/Fixture", "/synthetic/Antigravity", "/synthetic/Unlinked project"]) {
      expect((await resolved(cwd)).data).not.toHaveProperty("workspaceName");
    }
    for (const taskId of ["antigravity-app", "antigravity-app-process-50-Thu Jul 30 12:34:56 2026",
      "legacy/id", "legacy..id", "会话"]) {
      expect(await resolveJumpTarget({ ...target, taskId })).toEqual({
        ok: true, data: { handle, target_label: "Antigravity", planned_precision: taskId.startsWith("antigravity-app") ? "window" : "exact_session", bundle_id: "com.google.antigravity", kind: "app_window" },
      });
    }
    for (const taskId of ["unknown", "antigravity-app-process-invalid", "", " thread "]) {
      expect((await resolveJumpTarget({ ...target, taskId })).ok).toBe(false);
    }
    expect((await resolveJumpTarget({ ...target, taskId, clientSurface: undefined })).ok).toBe(false);
    expect(await resolveJumpTarget({
      agent: "antigravity",
      projectId: "antigravity-unlinked",
      projectName: "未关联项目",
      cwd: "",
      taskId,
      clientSurface: "desktop",
    })).toEqual({
      ok: true,
      data: { handle, target_label: "Antigravity", planned_precision: "exact_session", bundle_id: "com.google.antigravity", kind: "ax_focus", detail: taskId, unlinked: true },
    });
    expect(await resolveJumpTarget({
      agent: "antigravity",
      projectId: "linked-project-named-like-unlinked",
      projectName: "未关联项目",
      cwd: "/synthetic/actual-workspace",
      sidebarProjectId: "38e2f1c0-aef6-4700-8768-33073bc0854f",
      taskId,
      clientSurface: "desktop",
    })).toEqual({
      ok: true,
      data: {
        handle, target_label: "Antigravity", planned_precision: "exact_session", bundle_id: "com.google.antigravity", kind: "ax_focus",
        detail: taskId,
        projectName: "未关联项目",
        workspaceName: "actual-workspace",
        sidebarProjectId: "38e2f1c0-aef6-4700-8768-33073bc0854f",
      },
    });
  });

  it("resolves projectless jump targets across Codex, Claude, and Grok Build without guessing a directory", async () => {
    const codexThread = "00000001-0000-7000-9000-000000000001";
    expect(await resolveJumpTarget({
      agent: "codex-desktop",
      cwd: "",
      projectName: "未关联项目",
      taskId: codexThread,
    })).toEqual({ ok: true, data: { kind: "deep_link_uri", handle, target_label: "Codex", planned_precision: "exact_session", uri: `codex://threads/${codexThread}` } });

    const claudeId = "local_00000006-0000-4000-8000-000000000006";
    expect(await resolveJumpTarget({
      agent: "claude-code",
      cwd: "",
      projectName: "未关联项目",
      taskId: "unlinked-claude-task",
      clientSurface: "desktop",
      desktopHostId: claudeId,
    })).toEqual({ ok: true, data: { kind: "deep_link_uri", handle, target_label: "Claude Code", planned_precision: "exact_session", uri: `claude://code/continue?session=${claudeId}` } });

    expect(await resolveJumpTarget({
      agent: "grok-build",
      cwd: "",
      projectName: "未关联项目",
      taskId: "grok-build-hook-unlinked",
    })).toEqual({ ok: true, data: { kind: "app_window", handle, target_label: "Grok Build", planned_precision: "window", bundle_id: "com.todesktop.230313mzl4w4u92" } });

    const cursorId = "00000017-0000-4000-a000-000000000017";
    const grokWorkspace = path.resolve("/tmp/example");
    expect(await resolveJumpTarget({
      agent: "grok-build",
      cwd: grokWorkspace,
      projectName: "example",
      taskId: `grok-build-hook-${cursorId}`,
      conversationTitle: "Chat introduction",
    })).toEqual({
      ok: true,
      data: {
        kind: "ax_focus", handle, target_label: "Grok Build", planned_precision: "exact_session", bundle_id: "com.todesktop.230313mzl4w4u92",
        detail: cursorId,
        conversationTitle: "Chat introduction",
        workspaceName: grokWorkspace,
      },
    });
  });

  it("resolves a local Claude desktop identity without process or session-store lookup", async () => {
    const exec = vi.spyOn(childProcess, "execFile").mockImplementation(() => {
      throw new Error("No process or OS lookup allowed");
    });
    syncBuiltinESMExports();
    try {
      const target = { agent: "claude-code", projectName: "Fixture", taskId: "different-cli-id", clientSurface: "desktop" as const };
      const id = "local_00000006-0000-4000-8000-000000000006";
      expect(await resolveJumpTarget({ ...target, desktopHostId: id })).toEqual({ ok: true, data: { kind: "deep_link_uri", handle, target_label: "Claude Code", planned_precision: "exact_session", uri: `claude://code/continue?session=${id}` } });
      for (const invalid of [undefined, "last", target.taskId, id + "?q=private"]) {
        expect((await resolveJumpTarget({ ...target, terminalTty: "ttys007", desktopHostId: invalid })).ok).toBe(false);
      }
    } finally {
      exec.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("returns an honest Grok Build Agents-window fallback for non-UUID tasks and ax_focus for UUID hooks even without a title", async () => {
    const grokWorkspace = path.resolve("/tmp/example");
    const result = await resolveJumpTarget({
      agent: "grok-build",
      cwd: grokWorkspace,
      projectName: "example",
      taskId: "cursor-task",
    });

    expect(result).toEqual({
      ok: true,
      data: { kind: "app_window", handle, target_label: "Grok Build", planned_precision: "window", bundle_id: "com.todesktop.230313mzl4w4u92", workspaceName: grokWorkspace },
    });

    const id = "aaaa0006-0000-4000-8000-000000000006";
    const withoutTitle = await resolveJumpTarget({
      agent: "grok-build",
      cwd: grokWorkspace,
      projectName: "example",
      taskId: `grok-build-hook-${id}`,
    });
    expect(withoutTitle).toEqual({
      ok: true,
      data: {
        kind: "ax_focus",
        handle,
        target_label: "Grok Build",
        planned_precision: "exact_session",
        bundle_id: "com.todesktop.230313mzl4w4u92",
        detail: id,
        workspaceName: grokWorkspace,
      },
    });

    const withTitle = await resolveJumpTarget({
      agent: "grok-build",
      cwd: grokWorkspace,
      projectName: "example",
      taskId: `grok-build-hook-${id}`,
      conversationTitle: "Sample chat",
    });
    expect(withTitle).toEqual({
      ok: true,
      data: {
        kind: "ax_focus",
        handle,
        target_label: "Grok Build",
        planned_precision: "exact_session",
        bundle_id: "com.todesktop.230313mzl4w4u92",
        detail: id,
        conversationTitle: "Sample chat",
        workspaceName: grokWorkspace,
      },
    });
  });

  it("routes a Codex Desktop UUID independently of a live Codex terminal in the same directory", async () => {
    const originalExec = childProcess.execFile;
    const tty = "ttys007";
    const cwd = "/tmp/codex-project";
    const taskId = "00000001-0000-7000-9000-000000000001";
    vi.stubEnv("CODING_LIGHT_PS_BIN", "/fixture/ps");
    vi.stubEnv("CODING_LIGHT_LSOF_BIN", "/fixture/lsof");
    childProcess.execFile = ((
      _file: string,
      args: string[],
      _options: unknown,
      callback: (error: null, stdout: string, stderr: string) => void,
    ) => {
      if (args[0] === "-axo") expect(args).toEqual(["-axo", "pid=,ppid=,state=,tty=,comm="]);
      const output = args[0] === "-axo"
        ? `100 1 S ?? /Applications/iTerm.app/Contents/MacOS/iTerm2\n101 100 S ${tty} codex\n102 100 S ttys008 /fixture/claude\n103 100 Z ttys099 /fixture/claude\n`
        : `n${cwd}\n`;
      callback(null, output, "");
      return {} as ReturnType<typeof childProcess.execFile>;
    }) as typeof childProcess.execFile;
    syncBuiltinESMExports();
    try {
      expect(await resolveJumpTarget({
        agent: "codex-desktop", cwd, projectName: "Fixture", taskId,
      })).toEqual({ ok: true, data: { kind: "deep_link_uri", handle, target_label: "Codex", planned_precision: "exact_session", uri: `codex://threads/${taskId}` } });
      expect(await resolveJumpTarget({
        agent: "codex-cli", cwd, projectName: "Fixture", taskId, terminalTty: tty,
      })).toEqual({ ok: true, data: { kind: "terminal_tty", handle, target_label: "Codex", planned_precision: "exact_session", detail: tty, terminalApp: "iterm2" } });
      expect(await resolveJumpTarget({
        agent: "codex-cli", cwd, projectName: "Fixture", taskId: "cli-session",
      })).toEqual({ ok: true, data: { kind: "terminal_tty", workspace_fallback: true, handle, target_label: "Codex", planned_precision: "exact_session", detail: tty, terminalApp: "iterm2" } });
      expect(await resolveJumpTarget({
        agent: "codex-cli", cwd, projectName: "Fixture", taskId, terminalTty: "ttys099",
      })).toEqual({ ok: false, error: "No live AI coding session target could be resolved" });
      const claude = { clientSurface: "terminal" as const, terminalTty: "ttys008", agent: "claude-code", cwd, projectName: "codex-project", taskId: "fixture" };
      expect((await resolveJumpTarget(claude)).data).toMatchObject({kind: "terminal_tty", detail: "ttys008"});
      for (const terminalTty of ["ttys099", "ttys098"]) {
        expect((await resolveJumpTarget({ ...claude, terminalTty })).ok).toBe(false);
      }
    } finally {
      childProcess.execFile = originalExec;
      syncBuiltinESMExports();
      vi.unstubAllEnvs();
    }
  });
});

describe("Codex jump thread filtering", () => {
  it("only treats plain UUID task ids as direct Codex Desktop thread ids", () => {
    const threadId = "00000001-0000-7000-9000-000000000001";

    expect(getCodexThreadId(threadId)).toBe(threadId);
    expect(getCodexThreadId(`codex-session-${threadId}`)).toBeNull();
    expect(getCodexThreadId(`codex-cli-session-${threadId}`)).toBeNull();
    expect(getCodexThreadId(`prefix ${threadId}`)).toBeNull();
  });
});
