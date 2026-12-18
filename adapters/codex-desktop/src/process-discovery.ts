import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  projectIdFromPath as sharedProjectIdFromPath,
  resolveProjectIdentity,
} from "@coding-lights/platform/project-identity";
import type { ProjectIdentityOptions } from "@coding-lights/platform/project-identity";
import { normalizedProjectPath, requiredPlatformCommand, exec } from "./watcher-runtime.js";

const CODEX_PROCESS_CWD_CACHE_TTL_MS = 5 * 60_000;
const CODEX_PROCESS_CWD_CACHE_LIMIT = 64;
const CODEX_CLI_PROCESS_LIMIT = 64;
const CODEX_DESKTOP_PROCESS_LIMIT = 16;
export const CODEX_DESKTOP_PRESENCE_PROJECT_ID = "codex-desktop-presence";
export const CODEX_DESKTOP_LOG_NAME = /^codex-desktop-[0-9a-f-]{36}-(\d+)-t\d{1,2}-i1-\d{6}-\d+\.log$/u;

const codexProcessCwdCache = new Map<number, CodexProcessCwdCacheEntry>();

export interface CodexProjectSession {
  projectPath: string;
  projectName: string;
  taskId?: string;
  terminalTty?: string;
  orchestratorAgent?: "claude-code" | "codex-desktop" | "grok-build" | "antigravity";
  delegationOrigin?: "agent_executor";
}

export interface CodexCliProcessSnapshot {
  pid: number;
  terminalTty?: string;
  startIdentity: string;
  executable: string;
  source: "desktop" | "cli";
}

export interface CodexProcessCwdCacheEntry {
  identity: string;
  checkedAtMs: number;
  projectPath: string;
}

export interface CodexCurrentReport {
  projectName: string;
  status: string;
  message: string;
  projectPath: string;
  taskId: string;
  source: string;
  terminalTty?: string;
  completionId?: string;
  viewObservedAtMs?: number;
  projectIdOverride?: string;
  orchestratorAgent?: "claude-code" | "codex-desktop" | "grok-build" | "antigravity";
  delegationOrigin?: "agent_executor";
}


export async function findCodexCliProjectSessions(
  rows: readonly BrokerRow[],
  nowMs = Date.now(),
  resolveProcessCwd: (
    proc: CodexCliProcessSnapshot,
    nowMs: number,
  ) => Promise<string | null> = projectPathFromProcessCwd,
  projectPathProbe: CodexProjectPathProbe = {},
  resolveProcessOrchestration?: (
    pid: number,
  ) => { orchestratorAgent: "claude-code" | "codex-desktop" | "grok-build" | "antigravity"; delegationOrigin: "agent_executor" } | null,
  isNestedCliProcess?: (pid: number, candidatePids: ReadonlySet<number>) => boolean,
): Promise<CodexProjectSession[]> {
  const sessions = new Map<string, CodexProjectSession>();
  const allProcesses = codexCliProcesses(rows);
  const candidatePids = new Set(allProcesses.map((proc) => proc.pid));
  const processes = allProcesses.filter(
    (proc) => !isNestedCliProcess?.(proc.pid, candidatePids),
  );
  const currentPids = new Set(processes.map((proc) => proc.pid));
  for (const proc of processes) {
    const orchestration = resolveProcessOrchestration?.(proc.pid);
    const delegated = orchestration && orchestration.orchestratorAgent !== "codex-desktop";
    if (!proc.terminalTty && !delegated) continue;
    const projectPath = await resolveProcessCwd(proc, nowMs);
    if (!projectPath) {
      throw new Error(`Codex process cwd is unavailable for PID ${proc.pid}`);
    }
    if (!isLikelyProjectPath(projectPath, projectPathProbe)) {
      continue;
    }
    const projectIdentity = resolveProjectIdentity(projectPath);
    if (!projectIdentity) continue;
    const normalizedPath = projectIdentity.projectPath;
    // An agent-executor PTY (e.g. Antigravity run_command) is a delegated background worker, not a user terminal.
    const effectiveProc = delegated ? { ...proc, terminalTty: undefined } : proc;
    const taskId = codexCliTaskIdFromProcess(effectiveProc);
    sessions.set(`${normalizedPath}:${taskId}`, {
      projectPath: normalizedPath,
      projectName: projectIdentity.projectName,
      taskId,
      terminalTty: effectiveProc.terminalTty,
      ...(delegated
        ? {
          orchestratorAgent: orchestration.orchestratorAgent,
          delegationOrigin: orchestration.delegationOrigin,
        }
        : {}),
    });
  }
  for (const pid of codexProcessCwdCache.keys()) {
    if (!currentPids.has(pid)) codexProcessCwdCache.delete(pid);
  }

  return [...sessions.values()];
}

export function codexDesktopProcessIds(rows: readonly BrokerRow[]): Set<number> {
  return new Set(codexDesktopMainProcesses(rows).map((row) => row.pid));
}

export function codexDesktopLogProcessIds(rows: readonly BrokerRow[]): Set<number> {
  const mainProcesses = codexDesktopMainProcesses(rows);
  const pids = new Set(mainProcesses.map((row) => row.pid));
  if (pids.size === 0) return pids;
  const activeBundlePrefixes = new Set<string>();
  for (const row of mainProcesses) {
    const normalized = row.executable.replace(/\\/g, "/").toLowerCase();
    const contentsIndex = normalized.lastIndexOf("/contents/macos/");
    if (contentsIndex > 0) {
      activeBundlePrefixes.add(`${normalized.slice(0, contentsIndex)}/contents/frameworks/codex framework.framework/`);
    }
  }
  for (const row of codexProcessRows(rows)) {
    const executable = row.executable.replace(/\\/g, "/").toLowerCase();
    if (
      executable.endsWith("/helpers/codex (aperitif).app/contents/macos/codex (aperitif)")
      && [...activeBundlePrefixes].some((prefix) => executable.startsWith(prefix))
    ) {
      pids.add(row.pid);
    }
  }
  return pids;
}

function codexDesktopMainProcesses(
  rows: readonly BrokerRow[],
): Array<Omit<CodexCliProcessSnapshot, "source">> {
  const processes = codexProcessRows(rows).filter((row) => {
    const executable = row.executable.replace(/\\/g, "/").toLowerCase();
    return executable.endsWith("/codex.app/contents/macos/codex")
      || executable.endsWith("/chatgpt.app/contents/macos/chatgpt");
  });
  if (processes.length > CODEX_DESKTOP_PROCESS_LIMIT) {
    throw new Error("Codex desktop process snapshot exceeded its bounded limit");
  }
  return processes;
}

export function codexDesktopPresenceReports(rows: readonly BrokerRow[]): CodexCurrentReport[] {
  return codexDesktopMainProcesses(rows).map((row) => ({
    projectName: "Codex",
    projectPath: "",
    projectIdOverride: CODEX_DESKTOP_PRESENCE_PROJECT_ID,
    taskId: `codex-desktop-process-${row.pid}-${codexProcessStartToken(row)}`,
    status: "idle",
    message: "Codex is open",
    source: "codex-desktop-adapter",
  }));
}


export interface BrokerRow {
  pid: number;
  terminalTty: string;
  startIdentity: string;
  commandName: string;
  startedAtMs: number;
  state: string;
}

export function codexProcessRows(rows: readonly BrokerRow[]) {
  return rows.filter(row => !/^[ZX]/u.test(row.state)).map(row => ({
    pid: row.pid, terminalTty: sanitizeTty(row.terminalTty), startIdentity: row.startIdentity,
    startedAtMs: row.startedAtMs, executable: row.commandName,
  }));
}

export function codexCliProcesses(rows: readonly BrokerRow[]): CodexCliProcessSnapshot[] {
  const processes: CodexCliProcessSnapshot[] = [];
  for (const row of codexProcessRows(rows)) {
    const { executable } = row;
    if (!isCodexCliExecutable(executable)) continue;
    if (processes.length >= CODEX_CLI_PROCESS_LIMIT) {
      throw new Error(
        "Codex CLI process snapshot exceeded its bounded current-state limit",
      );
    }
    processes.push({
      ...row,
      source: "cli",
    });
  }
  return processes;
}

function isCodexCliExecutable(executable: string): boolean {
  const normalized = executable.trim().replace(/\\/g, "/").toLowerCase();
  if (!normalized || normalized.includes("/codex.app/")) return false;
  return new Set(["codex", "openai-codex"]).has(executableName(normalized));
}

function executableName(executable: string): string {
  return path.basename(executable).toLowerCase().replace(/\.(?:cmd|exe)$/, "");
}

export function sanitizeTty(value?: string): string | undefined {
  const sanitized = (value || "").replace(/^\/dev\//, "").replace(/[^A-Za-z0-9_/-]/g, "");
  return sanitized && sanitized !== "??" ? sanitized : undefined;
}

export interface CodexProcessCwdResolutionOptions {
  nowMs?: number;
  cache?: Map<number, CodexProcessCwdCacheEntry>;
  readCwd?: (proc: CodexCliProcessSnapshot) => Promise<string | null>;
  ttlMs?: number;
  maxEntries?: number;
}

export async function resolveCodexProcessCwdWithCache(
  proc: CodexCliProcessSnapshot,
  {
    nowMs = Date.now(),
    cache = codexProcessCwdCache,
    readCwd = readCodexProcessCwd,
    ttlMs = CODEX_PROCESS_CWD_CACHE_TTL_MS,
    maxEntries = CODEX_PROCESS_CWD_CACHE_LIMIT,
  }: CodexProcessCwdResolutionOptions = {},
): Promise<string> {
  if (
    !Number.isFinite(nowMs)
    || !Number.isSafeInteger(ttlMs)
    || ttlMs < 1
    || !Number.isSafeInteger(maxEntries)
    || maxEntries < 1
  ) {
    throw new Error("Codex process cwd cache options are invalid");
  }
  const identity = [
    proc.startIdentity,
    proc.terminalTty ?? "",
    executableName(proc.executable),
  ].join(":");
  const cached = cache.get(proc.pid);
  if (
    cached
    && cached.identity === identity
    && nowMs - cached.checkedAtMs >= 0
    && nowMs - cached.checkedAtMs < ttlMs
  ) {
    cache.delete(proc.pid);
    cache.set(proc.pid, cached);
    return cached.projectPath;
  }

  let projectPath: string | null;
  try {
    projectPath = await readCwd(proc);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Codex process cwd read failed for PID ${proc.pid}${detail}`);
  }
  if (!projectPath) {
    throw new Error(`Codex process cwd is unavailable for PID ${proc.pid}`);
  }
  cache.delete(proc.pid);
  cache.set(proc.pid, { identity, checkedAtMs: nowMs, projectPath });
  while (cache.size > maxEntries) {
    const oldestPid = cache.keys().next().value as number | undefined;
    if (oldestPid === undefined) break;
    cache.delete(oldestPid);
  }
  return projectPath;
}

async function readCodexProcessCwd(
  proc: CodexCliProcessSnapshot,
): Promise<string | null> {
  const stdout = await exec(
    requiredPlatformCommand("CODING_LIGHT_LSOF_BIN"),
    ["-a", "-p", String(proc.pid), "-d", "cwd", "-Fn"],
  );
  const cwdLine = stdout.split("\n").find((line) => line.startsWith("n"));
  const cwd = cwdLine?.slice(1).trim();
  return cwd || null;
}

export function projectPathFromProcessCwd(
  proc: CodexCliProcessSnapshot,
  nowMs = Date.now(),
): Promise<string | null> {
  return resolveCodexProcessCwdWithCache(proc, { nowMs });
}

type CodexProjectPathProbe = Readonly<{
  homeDir?: string;
  isDirectory?: (projectPath: string) => boolean;
}>;

function isLikelyProjectPath(
  projectPath: string,
  {
    homeDir = os.homedir(),
    isDirectory = (candidatePath) => fs.statSync(candidatePath).isDirectory(),
  }: CodexProjectPathProbe = {},
): boolean {
  const normalizedPath = normalizedProjectPath(projectPath);
  if (!normalizedPath) return false;
  const home = normalizedProjectPath(homeDir);
  if (!normalizedPath || normalizedPath === "/" || normalizedPath === home) {
    return false;
  }

  const homeRelativePath = path.relative(home, normalizedPath);
  if (homeRelativePath.startsWith(".")) {
    return false;
  }

  const excludedPrefixes = [
    "/Applications/",
    "/Library/",
    "/System/",
    "/private/var/",
    "/tmp/",
    "/var/",
    `${home}/Library/`,
    `${home}/.cache/`,
    `${home}/.codex/`,
    `${home}/.config/`,
    `${home}/.npm/`,
  ];
  if (excludedPrefixes.some((prefix) => normalizedPath.startsWith(prefix))) {
    return false;
  }

  try {
    return isDirectory(normalizedPath);
  } catch {
    return false;
  }
}

function codexProcessStartToken(
  proc: Pick<CodexCliProcessSnapshot, "pid" | "startIdentity" | "executable">,
): string {
  return createHash("sha256")
    .update("coding-lights:codex-process-start:v1\0", "utf8")
    .update(String(proc.pid), "utf8")
    .update("\0", "utf8")
    .update(proc.startIdentity, "utf8")
    .update("\0", "utf8")
    .update(proc.executable, "utf8")
    .digest("hex")
    .slice(0, 16);
}

export function codexCliTaskIdFromProcess(proc: CodexCliProcessSnapshot): string {
  const ttyId = proc.terminalTty ? slugify(proc.terminalTty) : "";
  const startToken = codexProcessStartToken(proc);
  return ttyId
    ? `codex-cli-tty-${ttyId}-${startToken}`
    : `codex-cli-process-${proc.pid}-${startToken}`;
}

export function projectIdFromPath(
  projectPath: string,
  options: ProjectIdentityOptions = {},
): string {
  return resolveProjectIdentity(projectPath, options)?.projectId
    || sharedProjectIdFromPath(projectPath, options);
}

export function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

