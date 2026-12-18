import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import {
  loadCodexProjectsSnapshot,
  markInactiveCodexTasks,
} from "../watcher.js";
import { readCodexDesktopLogObservations } from "../read-receipt-enhancer.js";

function compactPayload<T extends Record<string, unknown>>(payload: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value !== undefined) result[key] = value;
  }
  return result as T;
}

export function fixtureViews(options: {
  desktopPids: Set<number>;
  unreadThreadIds: Set<string>;
  nowMs?: number;
  logRoot: string;
}) {
  return readCodexDesktopLogObservations({ ...options, relevantThreadIds: options.unreadThreadIds }).viewActivities;
}

export const processRow = (
  pid: number,
  terminalTty: string,
  startIdentity: string,
  commandName: string,
) => ({
  pid,
  terminalTty,
  startIdentity,
  commandName,
  startedAtMs: Date.parse(startIdentity + " UTC"),
  state: "S",
});

export const LOCAL_PROJECT_A = `local-${"a".repeat(32)}`;
export const UUID_LOCAL_PROJECT = "00000006-0000-4000-8000-000000000006";
export const UNREAD_BINDING = {
  identityKey: "a".repeat(64),
  hostKey: `local:${"b".repeat(64)}`,
};

export const unreadState = (ids: string[]) => ({
  "electron-thread-read-state-v1": {
    version: 1,
    unreadByIdentity: {
      [UNREAD_BINDING.identityKey]: { [UNREAD_BINDING.hostKey]: ids },
    },
  },
});

export class FakeQuotaSocket extends EventEmitter {
  destroyed = false;
  readonly writes: string[] = [];

  write(value: string | Buffer): boolean {
    this.writes.push(String(value));
    return true;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

export function writePrivateRuntimeConfig(root: string, body: unknown): string {
  const configPath = path.join(root, "runtime.json");
  fs.writeFileSync(configPath, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  if (typeof process.getuid === "function") fs.chmodSync(configPath, 0o600);
  return configPath;
}

export async function reconcileCodexSnapshot(snapshot: {
  data: unknown[];
  acknowledged_completions: unknown[];
}) {
  // Invalid daemon rows are intentional inputs in these tests.
  const response = { ok: true, status: 200, data: { ok: true, ...snapshot } };
  let reports = 0;
  const accepted = await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => response as Awaited<ReturnType<typeof loadCodexProjectsSnapshot>>,
    async () => {
      reports += 1;
      return "delivered";
    },
  );
  return { accepted, reports };
}

export interface CodexFixtureTaskRow {
  project_id: string;
  agent: string;
  platform: string;
  source: string;
  task_id: string;
  generation: string;
  cwd?: string;
  updated_at?: string;
  current_status?: string;
  current_color?: "green" | "yellow" | "red";
  completion_id?: string;
  last_message?: string;
  terminal_tty?: string;
  client_surface?: "terminal" | "desktop" | "unknown";
  [key: string]: unknown;
}

export interface CodexFixtureAcknowledgementRow {
  project_id: string;
  task_id: string;
  agent: string;
  platform: string;
  source: string;
  completion_id: string;
  generation: string;
  project_name?: string;
  cwd?: string;
  updated_at?: string;
  completion_observed_at_ms?: number;
  codex_hook_completion?: true;
  [key: string]: unknown;
}

export function codexDaemonTaskRow(
  overrides: Pick<CodexFixtureTaskRow, "project_id" | "task_id"> & Partial<CodexFixtureTaskRow>,
): CodexFixtureTaskRow {
  return compactPayload({
    agent: "codex-desktop",
    platform: "macos",
    source: "codex-desktop-adapter",
    generation: "a".repeat(32),
    ...overrides,
  });
}

export function codexAcknowledgementRow(
  overrides: Pick<CodexFixtureAcknowledgementRow, "project_id" | "task_id" | "completion_id">
    & Partial<CodexFixtureAcknowledgementRow>,
): CodexFixtureAcknowledgementRow {
  return compactPayload({
    agent: "codex-desktop",
    platform: "macos",
    source: "ui_user_ack",
    generation: "b".repeat(32),
    ...overrides,
  });
}
