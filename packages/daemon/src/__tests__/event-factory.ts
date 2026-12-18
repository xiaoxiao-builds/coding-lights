import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach } from "vitest";
import type { PostEventPayload } from "@coding-lights/shared";
import { createDaemonRuntime, type DaemonRuntime } from "../runtime.js";
import { stateDiagnostics } from "./state-diagnostics.js";

function compactPayload<T extends Record<string, unknown>>(payload: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value !== undefined) result[key] = value;
  }
  return result as T;
}

export function createTempDirTracker(label = "daemon test resources") {
  const tempPaths: string[] = [];
  return {
    makeTempDir(prefix: string): string {
      const tempPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      tempPaths.push(tempPath);
      return tempPath;
    },
    cleanup(): void {
      const cleanupErrors: unknown[] = [];
      for (const tempPath of tempPaths.splice(0).reverse()) {
        try {
          fs.rmSync(tempPath, { recursive: true, force: true });
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, `Failed to clean up ${label}`);
      }
    },
  };
}

export function useTestRuntime() {
  let current: DaemonRuntime;
  const runtime = () => current;
  beforeEach(() => { current = createDaemonRuntime(); });
  afterEach(() => current.close());

  function restart() {
    current.close();
    current = createDaemonRuntime();
  }

  const processEvent: DaemonRuntime["processEvent"] = (...args) => current.processEvent(...args);
  const getProjects: DaemonRuntime["getProjects"] = (...args) => current.getProjects(...args);

  function findProject(projectId: string) {
    return getProjects().data?.find((project) => project.project_id === projectId);
  }

  function findProjectTask(projectId: string, taskId: string, agent?: string) {
    return findProject(projectId)?.tasks.find((task) => (
      task.task_id === taskId && (agent === undefined || task.agent === agent)
    ));
  }

  function currentTaskGeneration(
    projectId: string,
    taskId: string,
    agent?: string,
  ): string {
    const generation = findProjectTask(projectId, taskId, agent)?.generation;
    if (!generation) throw new Error(`Missing generation for ${projectId}:${taskId}`);
    return generation;
  }

  type CurrentTaskAcknowledgementInput = Omit<
    PostEventPayload,
    "status" | "source" | "expected_generation"
  >;

  function acknowledgeCurrentTask(payload: CurrentTaskAcknowledgementInput) {
    return processEvent({
      ...payload,
      status: "confirmed",
      source: "ui_user_ack",
      expected_generation: currentTaskGeneration(
        payload.project_id,
        payload.task_id,
        payload.agent,
      ),
    });
  }

  return {
    runtime, restart, processEvent, getProjects, currentTaskGeneration, acknowledgeCurrentTask,
    getHealth: () => current.getHealth(),
    getGlobalColor: () => current.getGlobalColor(),
    ...stateDiagnostics(runtime),
  };
}

export function useDaemonServiceTestLifecycle() {
  const tracker = createTempDirTracker("daemon service test resources");
  afterAll(() => tracker.cleanup());
  return { ...useTestRuntime(), makeTempDir: tracker.makeTempDir };
}

export function claudeEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "claude-project",
    task_id: "claude-task",
    agent: "claude-code",
    status: "running",
    platform: "macos" as const,
    source: "claude_code_user_prompt_submit_hook",
    ...overrides,
  });
}

export function claudeWatcherEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "claude-code-unlinked",
    project_name: "未关联项目",
    task_id: `claude-cli-process-4330-${"4".repeat(32)}`,
    agent: "claude-code",
    status: "idle",
    cwd: "",
    platform: "macos" as const,
    source: "claude_code_watcher",
    ...overrides,
  });
}

export function claudeSessionStartEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "claude-code-unlinked",
    project_name: "未关联项目",
    task_id: "claude-session-start",
    agent: "claude-code",
    status: "idle",
    cwd: "",
    client_surface: "terminal" as const,
    platform: "macos" as const,
    source: "claude_code_session_start_hook",
    claude_session_start_source: "startup" as const,
    ...overrides,
  });
}

export function claudeDesktopEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "claude-desktop-project",
    task_id: "claude-desktop-task",
    agent: "claude-code",
    status: "running",
    platform: "macos" as const,
    client_surface: "desktop" as const,
    claude_desktop_session_id: "local_00000006-0000-4000-8000-000000000006",
    source: "claude_code_user_prompt_submit_hook",
    ...overrides,
  });
}

export function codexEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "codex-project",
    task_id: "codex-task",
    agent: "codex-desktop",
    status: "running",
    platform: "macos" as const,
    source: "codex-desktop-adapter",
    ...overrides,
  });
}

export function codexHookEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "codex-project",
    task_id: "00000006-0000-4000-8000-000000000006",
    agent: "codex-desktop",
    status: "running",
    platform: "macos" as const,
    client_surface: "desktop" as const,
    source: "codex_hook_user_prompt_submit",
    ...overrides,
  });
}

export function grokBuildEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "grok-project",
    task_id: "grok-task",
    agent: "grok-build",
    status: "running",
    platform: "macos" as const,
    source: "grok_build_hook_activity",
    ...overrides,
  });
}

export function antigravityEvent(overrides: Partial<PostEventPayload> = {}): PostEventPayload {
  return compactPayload({
    project_id: "synthetic-antigravity-project",
    task_id: "synthetic-antigravity-session",
    agent: "antigravity",
    status: "running",
    platform: "macos" as const,
    client_surface: "desktop" as const,
    source: "antigravity_hook_pre_invocation",
    ...overrides,
  });
}

export function ackEvent(
  overrides: Pick<PostEventPayload, "project_id" | "task_id" | "agent"> & Partial<PostEventPayload>,
): PostEventPayload {
  return compactPayload({
    platform: "macos" as const,
    status: "confirmed",
    source: "ui_user_ack",
    ...overrides,
  });
}
