import type { JumpPlanner, JumpTarget } from "../jump.js";
import { sanitizeTty } from "../event-contract.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ProcessRow {
  pid: number;
  ppid: number;
  tty: string;
  command: string;
  state?: string;
}

export type TerminalApp = "terminal" | "iterm2";

interface LiveTerminalSession extends ProcessRow {
  cwd: string | null;
  terminalApp: TerminalApp;
}

function requiredPlatformCommand(name: string): string {
  const value = process.env[name];
  if (!value || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value) {
    throw new Error(`Coding Lights platform command is unavailable: ${name}`);
  }
  return value;
}

// A workspace fallback may focus a window but can never prove a read.
export async function planTerminal(tool: string, target: JumpTarget, exact: Parameters<JumpPlanner>[1]) {
  const session = await findTtyForTarget(tool, normalizePath(target.cwd), target.projectName, target.terminalTty);
  if (!session) return;
  return {ok: true, data: {...exact, kind: "terminal_tty", detail: session.tty, terminalApp: session.terminalApp,
    ...(!target.terminalTty ? {workspace_fallback: true as const} : {})}} as const;
}

async function findTtyForTarget(
  tool: string,
  cwd: string | null,
  projectName: string,
  terminalTty?: string,
): Promise<LiveTerminalSession | null> {
  const storedTty = terminalTty?.replace(/^\/dev\//u, "");
  if (terminalTty && !/^tty[A-Za-z0-9]+$/u.test(storedTty ?? "")) return null;
  const sessions = await findLiveTerminalSessions(tool, storedTty);
  if (storedTty) return uniqueTerminalSession(sessions);

  if (cwd) {
    const exact = uniqueSessionForCwd(sessions, cwd);
    if (exact) return exact;
  }

  return uniqueTerminalSession(
    sessions.filter((session) => session.cwd && cwdMatchesProjectName(session.cwd, projectName)),
  );
}

async function findLiveTerminalSessions(tool: string, storedTty?: string): Promise<LiveTerminalSession[]> {
  const rows = await terminalProcesses();
  const sessions: LiveTerminalSession[] = [];
  for (const row of rows) {
    if (/^[ZX]/iu.test(row.state ?? "") || !/^tty[A-Za-z0-9]+$/u.test(row.tty)
      || (storedTty && row.tty !== storedTty)) continue;
    const executable = path.posix.basename(row.command);
    const matches = tool === "claude"
      ? (executable === "claude" || executable === "claude-code"
        || /\/(?:claude|claude-code)\/versions\/[0-9][0-9a-z._-]*$/iu.test(row.command))
      : tool === "codex" ? executable === "codex" || executable === "openai-codex" : executable === tool;
    if (!matches || /\/(claude|codex)\.app\//iu.test(row.command)) continue;
    const terminalApp = terminalAppForProcess(row.pid, rows);
    if (terminalApp) sessions.push({ ...row, terminalApp, cwd: storedTty ? null : await getProcessCwd(row.pid) });
  }
  return sessions;
}

export async function terminalProcesses(): Promise<ProcessRow[]> {
  try {
    const stdout = await execText(requiredPlatformCommand("CODING_LIGHT_PS_BIN"), ["-axo", "pid=,ppid=,state=,tty=,comm="]);
    return parseProcessRows(stdout);
  } catch { return []; }
}

function parseProcessRows(stdout: string): ProcessRow[] {
  const pattern = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/;
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = pattern.exec(line);
    if (!match) continue;
    const [, pid, ppid, state, tty, command] = match;
    rows.push({ pid: Number(pid), ppid: Number(ppid), tty, command, state });
  }
  return rows;
}

export function terminalAppForProcess(
  pid: number,
  rows: ReadonlyArray<ProcessRow>,
): TerminalApp | null {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const visited = new Set<number>();
  let current = byPid.get(pid);
  while (current && !visited.has(current.pid)) {
    visited.add(current.pid);
    if (/^[ZX]/iu.test(current.state ?? "")) return null;
    const command = current.command.toLowerCase();
    if (
      command.endsWith("/terminal.app/contents/macos/terminal")
      || command.trim() === "terminal"
    ) {
      return "terminal";
    }
    if (
      command.endsWith("/iterm.app/contents/macos/iterm2")
      || command.endsWith("/iterm2.app/contents/macos/iterm2")
      || /\/iterm2?\.app\/contents\/[^/]+\/itermserver[^/]*$/u.test(command)
      || command.trim() === "iterm2"
    ) {
      return "iterm2";
    }
    current = byPid.get(current.ppid);
  }
  return null;
}

async function getProcessCwd(pid: number): Promise<string | null> {
  const stdout = await execText(
    requiredPlatformCommand("CODING_LIGHT_LSOF_BIN"),
    ["-a", "-p", String(pid), "-d", "cwd", "-Fn"],
  ).catch(() => "");
  const line = stdout.split("\n").find((value) => value.startsWith("n"));
  return normalizePath(line?.slice(1));
}

export function normalizePath(value?: string): string | null {
  if (!value?.trim()) return null;
  try {
    return path.resolve(value.trim());
  } catch {
    return value.trim();
  }
}

function samePath(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export function uniqueSessionForCwd<
  T extends { cwd: string | null; tty: string; terminalApp: TerminalApp },
>(
  sessions: ReadonlyArray<T>,
  cwd: string,
): T | null {
  const matches = sessions.filter((session) => session.cwd && samePath(session.cwd, cwd));
  return uniqueTerminalSession(matches);
}

function uniqueTerminalSession<
  T extends { tty: string; terminalApp: TerminalApp },
>(sessions: ReadonlyArray<T>): T | null {
  const unique = new Map<string, T>();
  for (const session of sessions) {
    const tty = sanitizeTty(session.tty);
    if (!tty) continue;
    const identity = `${session.terminalApp}:${tty}`;
    if (!unique.has(identity)) {
      unique.set(identity, session);
    }
  }
  return unique.size === 1 ? unique.values().next().value ?? null : null;
}

function cwdMatchesProjectName(cwd: string, projectName: string): boolean {
  const target = normalizeProjectLabel(projectName);
  if (!target) return false;
  return normalizeProjectLabel(path.basename(cwd)) === target;
}

function normalizeProjectLabel(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, "").trim();
}

function execText(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.trim());
    });
  });
}
