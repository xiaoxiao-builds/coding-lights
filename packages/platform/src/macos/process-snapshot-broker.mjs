#!/usr/bin/env node
import { execFile } from "node:child_process";
import path from "node:path";

export const MACOS_PROCESS_SNAPSHOT_TTL_MS = 15_000;
export const MACOS_PROCESS_SNAPSHOT_TIMEOUT_MS = 5_000;
export const MACOS_PROCESS_SNAPSHOT_MAX_BYTES = 1024 * 1024;
export const MACOS_PROCESS_SNAPSHOT_ROW_LIMIT = 4_096;
export const MACOS_PROCESS_COMMAND_MAX_CHARS = 1_024;

const MACOS_PROCESS_TTY_MAX_CHARS = 64;
const MACOS_PROCESS_START_IDENTITY_MAX_CHARS = 64;
const MAX_ORCHESTRATOR_ANCESTORS = 16;

function normalizeProcessExecutable(commandName) {
  const trimmed = String(commandName || "").trim().toLowerCase();
  const base = trimmed.split("/").pop() || "";
  return { trimmed, base };
}

function isInteractiveTerminalAncestor(commandName) {
  const { trimmed, base } = normalizeProcessExecutable(commandName);
  if (!trimmed) return false;
  if (
    trimmed.includes("/terminal.app/contents/macos/terminal")
    || base === "terminal"
    || trimmed.includes("/iterm.app/contents/macos/iterm2")
    || trimmed.includes("/iterm2.app/contents/macos/iterm2")
    || base === "iterm2"
    || base.startsWith("itermserver")
    || trimmed.includes("ptyhost")
    || trimmed.includes("helper (pty)")
    || trimmed.includes("node-pty")
    || trimmed.includes("cursor helper")
    || trimmed.includes("grok build helper")
    || trimmed.includes("antigravity helper")
    || trimmed.includes("code helper")
    || trimmed.includes("electron helper")
  ) {
    return true;
  }
  return [
    "warp",
    "ghostty",
    "alacritty",
    "kitty",
    "wezterm",
    "wezterm-gui",
    "tmux",
    "screen",
  ].includes(base);
}

export function cliAgentFromCommand(commandName) {
  const { trimmed, base } = normalizeProcessExecutable(commandName);
  if (
    !trimmed
    || trimmed.includes("coding_lights")
    || trimmed.includes("coding-lights")
  ) {
    return null;
  }
  if (base === "agy") {
    return "antigravity";
  }
  if ((base === "codex" || base === "openai-codex") && !trimmed.includes("/codex.app/")) {
    return "codex-desktop";
  }
  if (
    (base === "claude" || /\/(?:claude|claude-code)\/versions\/[0-9][0-9a-z._-]*$/u.test(trimmed))
    && !trimmed.includes("/claude.app/")
  ) {
    return "claude-code";
  }
  if (base === "cursor-agent" || base === "grok-build") {
    return "grok-build";
  }
  return null;
}

function orchestratorAgentFromCommand(commandName) {
  const cliAgent = cliAgentFromCommand(commandName);
  if (cliAgent) return cliAgent;
  const { trimmed, base } = normalizeProcessExecutable(commandName);
  if (
    !trimmed
    || trimmed.includes("coding_lights")
    || trimmed.includes("coding-lights")
  ) {
    return null;
  }
  if (
    (trimmed.includes("/antigravity.app/contents/macos/") && base === "antigravity")
    || (trimmed.includes("/antigravity.app/") && base.startsWith("language_server"))
    || (trimmed.includes("antigravity") && base.startsWith("language_server_macos"))
  ) {
    return "antigravity";
  }
  if (
    (trimmed.includes("/codex.app/contents/macos/") && base === "codex")
    || (trimmed.includes("/chatgpt.app/contents/macos/") && base === "chatgpt")
  ) {
    return "codex-desktop";
  }
  if (trimmed.includes("/claude.app/contents/macos/") && base === "claude") {
    return "claude-code";
  }
  if (
    (trimmed.includes("/cursor.app/contents/macos/") || trimmed.includes("/grok build.app/contents/macos/"))
    && base === "cursor"
  ) {
    return "grok-build";
  }
  return null;
}

const PROCESS_ROW_INDEX_CACHE = new WeakMap();

function processRowsByPid(rows) {
  let byPid = PROCESS_ROW_INDEX_CACHE.get(rows);
  if (!byPid) {
    byPid = new Map();
    for (const row of rows) {
      if (Number.isSafeInteger(row?.pid) && row.pid >= 1) byPid.set(row.pid, row);
    }
    PROCESS_ROW_INDEX_CACHE.set(rows, byPid);
  }
  return byPid;
}

/**
 * Returns true when a CLI process was spawned underneath another CLI process
 * of the same tool (e.g. codex -> node_repl -> child codex), so every CLI
 * watcher tracks only the root CLI process in a tree instead of duplicating
 * internal workers.
 */
export function isNestedMacosCliProcess(
  rows,
  pid,
  selfAgent,
  { candidatePids = null, maxAncestors = MAX_ORCHESTRATOR_ANCESTORS } = {},
) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(pid) || pid < 1 || !selfAgent) return false;
  const byPid = processRowsByPid(rows);
  const start = byPid.get(pid);
  if (!start) return false;
  const visited = new Set([pid]);
  let currentPid = start.parentPid;
  for (let hop = 0; hop < maxAncestors; hop += 1) {
    if (!Number.isSafeInteger(currentPid) || currentPid <= 1 || visited.has(currentPid)) break;
    visited.add(currentPid);
    const ancestor = byPid.get(currentPid);
    if (!ancestor) break;
    if (isInteractiveTerminalAncestor(ancestor.commandName)) break;
    if (
      cliAgentFromCommand(ancestor.commandName) === selfAgent
      && (!candidatePids || candidatePids.has(currentPid))
    ) {
      return true;
    }
    currentPid = ancestor.parentPid;
  }
  return false;
}

/**
 * Walks parentPid up to 16 hops using only comm/executable names (never argv).
 * Stops at any interactive terminal or IDE ptyHost barrier so user-opened
 * terminal chats inside an IDE are never swallowed as delegated workers.
 */
export function resolveMacosProcessOrchestration(
  rows,
  pid,
  { selfAgent = "", maxAncestors = MAX_ORCHESTRATOR_ANCESTORS } = {},
) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(pid) || pid < 1) return null;
  const byPid = processRowsByPid(rows);
  const start = byPid.get(pid);
  if (!start) return null;
  const visited = new Set([pid]);
  let currentPid = start.parentPid;
  let outermost = null;
  for (let hop = 0; hop < maxAncestors; hop += 1) {
    if (!Number.isSafeInteger(currentPid) || currentPid <= 1 || visited.has(currentPid)) break;
    visited.add(currentPid);
    const ancestor = byPid.get(currentPid);
    if (!ancestor) break;
    if (isInteractiveTerminalAncestor(ancestor.commandName)) break;
    const matched = orchestratorAgentFromCommand(ancestor.commandName);
    if (matched && matched !== selfAgent) {
      outermost = matched;
    }
    currentPid = ancestor.parentPid;
  }
  return outermost
    ? Object.freeze({ orchestratorAgent: outermost, delegationOrigin: "agent_executor" })
    : null;
}
const ENGLISH_MONTH_INDEX = new Map([
  ["Jan", 0],
  ["Feb", 1],
  ["Mar", 2],
  ["Apr", 3],
  ["May", 4],
  ["Jun", 5],
  ["Jul", 6],
  ["Aug", 7],
  ["Sep", 8],
  ["Oct", 9],
  ["Nov", 10],
  ["Dec", 11],
]);
const ENGLISH_WEEKDAYS = new Set(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
const PROCESS_ROW_PATTERN =
  /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\S+)\s+(\S+)\s+(.+?)\s*$/u;

const DARWIN_DEFAULT_COMMANDS = Object.freeze({
  CODING_LIGHT_PS_BIN: "/bin/ps",
  CODING_LIGHT_LSOF_BIN: "/usr/sbin/lsof",
  CODING_LIGHT_SCUTIL_BIN: "/usr/sbin/scutil",
});

export function requiredPlatformCommand(env, name) {
  const value = env?.[name] === undefined && process.platform === "darwin"
    ? DARWIN_DEFAULT_COMMANDS[name]
    : env?.[name];
  if (!value || !path.posix.isAbsolute(value) || path.posix.normalize(value) !== value) {
    throw new Error(`Coding Lights platform command is unavailable: ${name}`);
  }
  return value;
}

function positiveInteger(value, label) {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return numeric;
}

function currentTime(nowMs) {
  const value = Number(nowMs());
  if (!Number.isFinite(value)) {
    throw new Error("macOS process snapshot clock returned an invalid value");
  }
  return value;
}

function utcStartMilliseconds({
  weekday,
  month,
  dayText,
  hourText,
  minuteText,
  secondText,
  yearText,
}) {
  const monthIndex = ENGLISH_MONTH_INDEX.get(month);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const year = Number(yearText);
  if (
    !ENGLISH_WEEKDAYS.has(weekday)
    || monthIndex === undefined
    || !Number.isSafeInteger(year)
    || year < 1
    || day < 1
    || day > 31
    || hour < 0
    || hour > 23
    || minute < 0
    || minute > 59
    || second < 0
    || second > 59
  ) {
    return undefined;
  }
  const normalized = new Date(Date.UTC(year, monthIndex, day, hour, minute, second));
  return normalized.getUTCFullYear() === year
    && normalized.getUTCMonth() === monthIndex
    && normalized.getUTCDate() === day
    && normalized.getUTCHours() === hour
    && normalized.getUTCMinutes() === minute
    && normalized.getUTCSeconds() === second
    ? normalized.getTime()
    : undefined;
}

function execFileText(execFileImpl, command, args, { env, timeoutMs, maxBuffer }) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, {
      env: {
        ...env,
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        TZ: "UTC0",
      },
      timeout: timeoutMs,
      maxBuffer,
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(String(stdout));
    });
  });
}

function asError(value) {
  return value instanceof Error ? value : new Error(String(value || "macOS process snapshot failed"));
}

export function parseMacosProcessSnapshot(
  stdout,
  {
    rowLimit = MACOS_PROCESS_SNAPSHOT_ROW_LIMIT,
    commandMaxChars = MACOS_PROCESS_COMMAND_MAX_CHARS,
  } = {},
) {
  const safeRowLimit = positiveInteger(rowLimit, "macOS process snapshot row limit");
  const safeCommandMaxChars = positiveInteger(
    commandMaxChars,
    "macOS process command length limit",
  );
  const rows = [];
  const seenPids = new Set();
  let inputRow = 0;

  for (const line of String(stdout).split("\n")) {
    if (!line.trim()) continue;
    inputRow += 1;
    if (rows.length >= safeRowLimit) {
      throw new Error("macOS process snapshot exceeded its bounded row limit");
    }
    const match = PROCESS_ROW_PATTERN.exec(line);
    if (!match) {
      throw new Error(`macOS process snapshot row ${inputRow} is malformed`);
    }

    const [
      ,
      pidText,
      parentPidText,
      weekday,
      month,
      dayText,
      hourText,
      minuteText,
      secondText,
      yearText,
      state,
      terminalTty,
      commandText,
    ] = match;
    const pid = Number(pidText);
    const parentPid = Number(parentPidText);
    const commandName = commandText.trim();
    if (!Number.isSafeInteger(pid) || pid < 1) {
      throw new Error(`macOS process snapshot row ${inputRow} has an invalid PID`);
    }
    if (seenPids.has(pid)) {
      throw new Error(`macOS process snapshot row ${inputRow} repeats PID ${pid}`);
    }
    if (!Number.isSafeInteger(parentPid) || parentPid === pid || !/^[A-Z][A-Za-z0-9<>+-]{0,15}$/u.test(state)) {
      throw new Error(`macOS process snapshot row ${inputRow} has invalid parent or state evidence`);
    }
    if (
      terminalTty.length > MACOS_PROCESS_TTY_MAX_CHARS
      || !/^(?:\?\?|[A-Za-z0-9_./-]+)$/u.test(terminalTty)
    ) {
      throw new Error(`macOS process snapshot row ${inputRow} has an invalid TTY`);
    }
    const startedAtMs = utcStartMilliseconds({
      weekday,
      month,
      dayText,
      hourText,
      minuteText,
      secondText,
      yearText,
    });
    if (startedAtMs === undefined) {
      throw new Error(`macOS process snapshot row ${inputRow} has an invalid start identity`);
    }
    if (
      !commandName
      || commandName.length > safeCommandMaxChars
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(commandName)
    ) {
      throw new Error(`macOS process snapshot row ${inputRow} has an invalid command`);
    }

    const startIdentity = [
      weekday,
      month,
      String(Number(dayText)),
      `${hourText}:${minuteText}:${secondText}`,
      yearText,
    ].join(" ");
    if (startIdentity.length > MACOS_PROCESS_START_IDENTITY_MAX_CHARS) {
      throw new Error(`macOS process snapshot row ${inputRow} has an invalid start identity`);
    }

    seenPids.add(pid);
    rows.push(Object.freeze({
      pid,
      parentPid,
      state,
      terminalTty,
      startIdentity,
      startedAtMs,
      commandName,
    }));
  }

  if (rows.length === 0) {
    throw new Error("macOS process snapshot returned no structured rows");
  }
  return Object.freeze(rows);
}

function waitForSnapshot(operation, signal) {
  if (!signal) return operation;
  // A caller owns its wait only. The bounded ps command and cache belong to
  // the broker and may still be needed by the other lanes.
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const settle = (callback, value) => {
      signal.removeEventListener("abort", cancel);
      callback(value);
    };
    operation.then((snapshot) => settle(resolve, snapshot), (error) => settle(reject, error));
    if (signal.aborted) cancel();
  });
}

export function createMacosProcessSnapshotBroker({
  env = process.env,
  execFileImpl = execFile,
  nowMs = Date.now,
  ttlMs = MACOS_PROCESS_SNAPSHOT_TTL_MS,
  timeoutMs = MACOS_PROCESS_SNAPSHOT_TIMEOUT_MS,
  maxBuffer = MACOS_PROCESS_SNAPSHOT_MAX_BYTES,
  rowLimit = MACOS_PROCESS_SNAPSHOT_ROW_LIMIT,
  commandMaxChars = MACOS_PROCESS_COMMAND_MAX_CHARS,
} = {}) {
  const safeTtlMs = positiveInteger(ttlMs, "macOS process snapshot TTL");
  const safeTimeoutMs = positiveInteger(timeoutMs, "macOS process snapshot timeout");
  const safeMaxBuffer = positiveInteger(maxBuffer, "macOS process snapshot buffer limit");
  let cache = null;
  let inFlight = null;
  let generation = 0;

  const readSnapshot = async () => {
    const command = requiredPlatformCommand(env, "CODING_LIGHT_PS_BIN");
    // ps does not enumerate every PID atomically. Rows can only disprove a
    // daemon observation made before enumeration started.
    const collectedAtMs = currentTime(nowMs);
    const stdout = await execFileText(
      execFileImpl,
      command,
      ["-axo", "pid=,ppid=,lstart=,state=,tty=,comm="],
      {
        env,
        timeoutMs: safeTimeoutMs,
        maxBuffer: safeMaxBuffer,
      },
    );
    const completedAtMs = currentTime(nowMs);
    if (completedAtMs < collectedAtMs || completedAtMs - collectedAtMs >= safeTtlMs) {
      throw new Error("macOS process snapshot expired during collection");
    }
    return Object.freeze({
      collectedAtMs,
      rows: parseMacosProcessSnapshot(stdout, { rowLimit, commandMaxChars }),
    });
  };

  const getSnapshot = async ({ signal, minRemainingTtlMs = 0 } = {}) => {
    signal?.throwIfAborted();
    const minRemaining = Number.isFinite(minRemainingTtlMs) && minRemainingTtlMs > 0
      ? Math.min(safeTtlMs, Math.floor(minRemainingTtlMs))
      : 0;
    const checkedAtMs = currentTime(nowMs);
    if (
      cache
      && checkedAtMs >= cache.cachedAtMs
      && checkedAtMs + minRemaining < cache.expiresAtMs
    ) {
      return cache.snapshot;
    }
    if (inFlight && inFlight.generation === generation) {
      return waitForSnapshot(inFlight.promise, signal);
    }

    const attemptGeneration = generation;
    const operation = readSnapshot().then(
      (snapshot) => {
        if (generation === attemptGeneration) {
          const cachedAtMs = currentTime(nowMs);
          cache = {
            snapshot,
            cachedAtMs,
            expiresAtMs: snapshot.collectedAtMs + safeTtlMs,
          };
        }
        return snapshot;
      },
      (failure) => {
        throw asError(failure);
      },
    );
    const entry = { generation: attemptGeneration, promise: null };
    const shared = operation.finally(() => {
      if (inFlight === entry) inFlight = null;
    });
    // Prevent unhandled rejections if waiters abort or clear() supersedes this fetch.
    shared.catch(() => {});
    entry.promise = shared;
    inFlight = entry;
    return waitForSnapshot(shared, signal);
  };

  return Object.freeze({
    getSnapshot,
    clear() {
      generation += 1;
      cache = null;
      inFlight = null;
    },
  });
}
