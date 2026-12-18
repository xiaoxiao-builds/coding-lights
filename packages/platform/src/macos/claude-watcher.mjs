import { runEnhancer } from "../shared/enhancer-contract.mjs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROJECT_CONFIG_FILENAME,
  PROJECT_CONFIG_MAX_BYTES,
  PROJECT_ID_MAX_CHARS,
  PROJECT_NAME_MAX_CHARS,
  projectIdFromPath,
  resolveGitWorktreeMainRepo,
} from "../shared/project-identity.mjs";
import { taskKey } from "./claude-watcher-transport.mjs";
import {
  isNestedMacosCliProcess,
  MACOS_PROCESS_SNAPSHOT_TTL_MS,
  resolveMacosProcessOrchestration,
} from "./process-snapshot-broker.mjs";

const PROJECT_MARKERS = [
  ".git", "AGENTS.md", "CLAUDE.md", "PRD.md", "README.md", "docs/PRD.md",
  "docs/ARCHITECTURE.md", "package.json", "pyproject.toml",
];
const DEFAULT_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const UNLINKED = Object.freeze({
  projectId: "claude-code-unlinked",
  projectName: "未关联项目",
  projectPath: "",
});
const PROCESS_TASK = /^claude-(cli|desktop)-process-[1-9][0-9]*-[0-9a-f]{32}$/u;
const GENERATION = /^[0-9a-f]{32}$/u;
const CONTROLS = /[\u0000-\u001f\u007f]/u;
const PROCESS_LIMIT = 64;
const CWD_MAX_BYTES = 64 * 1024;
const CWD_TTL_MS = 5 * 60_000;
const CWD_COMMAND_TIMEOUT_MS = 1_500;
const EXTRACTION_TIMEOUT_MS = 6_000;
const CLAUDE_SNAPSHOT_MIN_REMAINING_TTL_MS = 8_000;
const PROCESS_START_RESOLUTION_MS = 1_000;
const HOOK_START_CLOCK_SKEW_MS = 2_000;

function absoluteDirectoryName(value) {
  if (typeof value !== "string" || value.length > 4096 || CONTROLS.test(value)) return "";
  const candidate = value.trim();
  return path.posix.isAbsolute(candidate) ? candidate : "";
}

async function physicalDirectory(candidate) {
  try {
    const physical = await realpath(candidate);
    return absoluteDirectoryName(physical) && (await stat(physical)).isDirectory() ? physical : "";
  } catch {
    return "";
  }
}

function containedBy(parent, candidate) {
  const relative = path.posix.relative(parent, candidate);
  return relative !== ".." && !relative.startsWith("../") && !path.posix.isAbsolute(relative);
}

async function hasProjectMarker(directory, signal) {
  for (const marker of PROJECT_MARKERS) {
    signal?.throwIfAborted();
    try {
      await stat(path.posix.join(directory, marker));
      return true;
    } catch {
      // Marker presence is metadata. Never open the marker or inspect its text.
    }
  }
  return false;
}

function sameConfig(before, after) {
  return after.isFile() && after.nlink === 1n && before.dev === after.dev
    && before.ino === after.ino && before.size === after.size
    && before.mode === after.mode && before.uid === after.uid
    && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

function boundedText(value, limit) {
  if (typeof value !== "string") return "";
  const normalized = value.trim().normalize("NFC");
  return normalized.length <= limit && !CONTROLS.test(normalized) ? normalized : "";
}

async function projectOverride(directory, signal) {
  const filename = path.posix.join(directory, PROJECT_CONFIG_FILENAME);
  let descriptor;
  try {
    const parent = await lstat(directory, { bigint: true });
    const visible = await lstat(filename, { bigint: true });
    if (!parent.isDirectory() || !visible.isFile() || visible.nlink !== 1n
        || visible.size > BigInt(PROJECT_CONFIG_MAX_BYTES)) return null;
    signal?.throwIfAborted();
    descriptor = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await descriptor.stat({ bigint: true });
    if (!sameConfig(visible, before)) return null;
    const size = Number(before.size);
    const bytes = Buffer.alloc(size);
    let received = 0;
    while (received < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await descriptor.read(bytes, received, size - received, received);
      if (!bytesRead) return null;
      received += bytesRead;
    }
    const finalParent = await lstat(directory, { bigint: true });
    if (!finalParent.isDirectory() || finalParent.ino !== parent.ino || finalParent.dev !== parent.dev
        || !sameConfig(before, await descriptor.stat({ bigint: true }))
        || !sameConfig(before, await lstat(filename, { bigint: true }))) return null;
    const config = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const projectId = boundedText(config?.project_id, PROJECT_ID_MAX_CHARS);
    if (!projectId) return null;
    return { projectId, projectName: boundedText(config.project_name, PROJECT_NAME_MAX_CHARS) };
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    await descriptor?.close();
  }
}

/** Resolve only the nearest marked project on the structured, physical cwd's ancestor chain. */
export function createClaudeProjectResolver({ env = process.env } = {}) {
  const roots = (env.CODING_LIGHT_PROJECT_SEARCH_ROOTS ?? DEFAULT_ROOT)
    .split(path.posix.delimiter)
    .map(absoluteDirectoryName)
    .filter(Boolean);
  const home = absoluteDirectoryName(env.HOME ?? os.homedir());

  return async (cwd, { signal } = {}) => {
    signal?.throwIfAborted();
    const candidate = absoluteDirectoryName(cwd);
    if (!candidate) return null;
    const physical = await physicalDirectory(candidate);
    const physicalHome = home ? await physicalDirectory(home) : null;
    if (!physical || physical === home || (physicalHome && physical === physicalHome)) return null;

    const checkedRoots = [];
    for (const root of roots) {
      signal?.throwIfAborted();
      const checkedRoot = await physicalDirectory(root);
      if (checkedRoot) checkedRoots.push(checkedRoot);
    }
    const allowsWorktreeTarget = target => Boolean(target)
      && target !== "/"
      && target !== home
      && (!physicalHome || target !== physicalHome)
      && checkedRoots.some(checkedRoot => containedBy(checkedRoot, target));

    let worktreeCursor = physical;
    while (
      worktreeCursor
      && worktreeCursor !== "/"
      && worktreeCursor !== home
      && (!physicalHome || worktreeCursor !== physicalHome)
    ) {
      signal?.throwIfAborted();
      let gitInfo = null;
      try {
        gitInfo = await lstat(path.posix.join(worktreeCursor, ".git"));
      } catch {
        // No `.git` entry at this ancestor; continue walking up.
      }
      if (gitInfo) {
        // Stop at the nearest `.git` entry of any kind so symlinks/hardlinks never fall through to an outer worktree.
        if (gitInfo.isFile() && !gitInfo.isSymbolicLink() && gitInfo.nlink === 1) {
          const mainRepo = resolveGitWorktreeMainRepo(worktreeCursor, {
            pathKind: "posix",
            allowDirectory: allowsWorktreeTarget,
          });
          if (mainRepo) {
            const custom = await projectOverride(mainRepo, signal);
            signal?.throwIfAborted();
            return {
              projectId: custom?.projectId || projectIdFromPath(mainRepo, { realpathSync: value => value }),
              projectName: custom?.projectName || path.posix.basename(mainRepo).normalize("NFC").slice(0, PROJECT_NAME_MAX_CHARS),
              projectPath: mainRepo.normalize("NFC"),
            };
          }
        }
        break;
      }
      const parent = path.posix.dirname(worktreeCursor);
      if (parent === worktreeCursor) break;
      worktreeCursor = parent;
    }

    let boundary = "";
    for (const checkedRoot of checkedRoots) {
      if (containedBy(checkedRoot, physical)
          && (!boundary || containedBy(checkedRoot, boundary))) boundary = checkedRoot;
    }
    if (!boundary) return null;

    let directory = physical;
    while (containedBy(boundary, directory)) {
      if (
        directory !== "/"
        && directory !== home
        && !(physicalHome && directory === physicalHome)
        && await hasProjectMarker(directory, signal)
      ) {
        const custom = await projectOverride(directory, signal);
        signal?.throwIfAborted();
        return {
          projectId: custom?.projectId || projectIdFromPath(directory, { realpathSync: value => value }),
          projectName: custom?.projectName || path.posix.basename(directory).normalize("NFC").slice(0, PROJECT_NAME_MAX_CHARS),
          projectPath: directory.normalize("NFC"),
        };
      }
      if (directory === boundary) break;
      const parent = path.posix.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return null;
  };
}

function processFamily(row) {
  if (row.state.toUpperCase().startsWith("Z")) return "";
  const executable = row.commandName.trim().replaceAll("\\", "/").toLowerCase();
  if (executable.includes("coding_lights") || executable.includes("coding-lights")
      || executable.includes("/claude.app/contents/frameworks/")) return "";
  if (executable.endsWith("/claude.app/contents/macos/claude")) return "desktop";
  return ["claude", "claude.exe"].includes(path.posix.basename(executable)) ? "cli" : "";
}

function terminalTty(value) {
  if (typeof value !== "string") return "";
  const tty = value.trim().replace(/^\/dev\//u, "");
  return /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u.test(tty) && tty.length <= 64 ? tty : "";
}

function processTaskId(family, pid, startedAtMs) {
  // The broker and native Hook agree on an integer number of UTC milliseconds at second resolution.
  const token = createHash("sha256").update(`claude-process-start-v1:${startedAtMs}`, "ascii").digest("hex").slice(0, 32);
  return `claude-${family}-process-${pid}-${token}`;
}

function cwdFromFields(output, pid) {
  const bytes = Buffer.isBuffer(output) ? output : Buffer.from(output ?? "");
  if (bytes.length > CWD_MAX_BYTES) return "";
  let data;
  try {
    data = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "";
  }
  // lsof -F0 separates fields with NUL and the process and file sets with newlines.
  // Require one exact PID and its one cwd descriptor; a path cannot supply fake fields.
  const match = /^p([1-9][0-9]*)\0\nfcwd\0n([^\0]+)\0\n?$/u.exec(data);
  return match?.[1] === String(pid) ? absoluteDirectoryName(match[2]) : "";
}

async function readCwd(pid, command, execFileImpl, signal) {
  if (command !== "/usr/sbin/lsof") throw new Error("Managed Claude lsof command is unavailable");
  signal.throwIfAborted();
  const cwd = await new Promise(resolve => {
    execFileImpl(command, ["-a", "-p", String(pid), "-d", "cwd", "-Fpfn0"], {
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "en_US.UTF-8" },
      encoding: "buffer",
      timeout: CWD_COMMAND_TIMEOUT_MS,
      maxBuffer: CWD_MAX_BYTES,
      killSignal: "SIGKILL",
      signal,
    }, (error, stdout) => resolve(error ? "" : cwdFromFields(stdout, pid)));
  });
  signal.throwIfAborted();
  return cwd;
}

function taskTime(task) {
  const value = task._task_updated_at_ms;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function startsAfterHook(task, candidates) {
  const updated = taskTime(task);
  return updated !== null && candidates.every(row => row.startedAtMs > updated + HOOK_START_CLOCK_SKEW_MS);
}

function hookIsAbsent(task, live) {
  const linked = task._linked_process_task_id;
  if (typeof linked === "string" && PROCESS_TASK.exec(linked)?.[1] === "cli") {
    // Explicit current session ownership takes precedence over a cached process cwd.
    return !live.some(row => row.event.task_id === linked);
  }

  const desktop = live.filter(row => row.family === "desktop");
  const cli = live.filter(row => row.family === "cli");
  const tty = terminalTty(task.terminal_tty);
  const project = task.project_id;
  if (tty) {
    const exact = cli.filter(row => row.event.terminal_tty === tty);
    if (!exact.length) return true;
    // An older live process on the same terminal is still ambiguous when its current
    // directory changed after the cached lsof result. It cannot prove session exit.
    return startsAfterHook(task, exact);
  }

  let exact;
  let ambiguous;
  if (project === "claude-desktop") {
    exact = desktop;
    ambiguous = cli;
  } else if (project === UNLINKED.projectId) {
    exact = live;
    ambiguous = [];
  } else {
    exact = cli.filter(row => row.event.project_id === project);
    ambiguous = [...desktop, ...cli.filter(row => row.event.project_id === UNLINKED.projectId)];
  }
  if (!exact.length) return !ambiguous.length;
  return startsAfterHook(task, exact);
}

function signature(event) {
  return JSON.stringify([
    event.project_id, event.project_name, event.status, event.message,
    event.cwd, event.terminal_tty, event.source, event.platform,
  ]);
}

function liveEvent(row, project, timestamp, orchestration = null) {
  const desktop = row.family === "desktop";
  return {
    project_id: desktop ? "claude-desktop" : project.projectId,
    project_name: desktop ? "Claude Desktop" : project.projectName,
    agent: "claude-code",
    task_id: processTaskId(row.family, row.pid, row.startedAtMs),
    status: "idle",
    message: desktop ? "Claude Desktop 已打开" : `Claude Code 已打开：${project.projectName}`,
    cwd: desktop ? "" : project.projectPath,
    terminal_tty: desktop || orchestration ? "" : terminalTty(row.terminalTty),
    source: desktop ? "claude_desktop_watcher" : "claude_code_watcher",
    platform: "macos",
    timestamp,
    ...(!desktop && orchestration
      ? {
        orchestrator_agent: orchestration.orchestratorAgent,
        delegation_origin: orchestration.delegationOrigin,
      }
      : {}),
  };
}

function inactiveEvent(task, timestamp) {
  return {
    project_id: task.project_id,
    project_name: task.project_name,
    agent: "claude-code",
    task_id: task.task_id,
    status: "inactive",
    message: PROCESS_TASK.test(task.task_id) ? "Claude 进程已结束" : "Claude 会话已结束",
    cwd: task.cwd || "",
    terminal_tty: terminalTty(task.terminal_tty),
    source: "claude_code_watcher",
    platform: "macos",
    timestamp,
    expected_generation: task._generation,
  };
}

function freshSnapshot(snapshot, now) {
  return Array.isArray(snapshot?.rows) && Number.isFinite(now)
    && Number.isFinite(snapshot.collectedAtMs) && now >= snapshot.collectedAtMs
    && now - snapshot.collectedAtMs < MACOS_PROCESS_SNAPSHOT_TTL_MS;
}

function claudeRows(snapshot) {
  const result = [];
  const seen = new Set();
  for (const row of snapshot.rows) {
    if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || seen.has(row.pid)
        || !Number.isSafeInteger(row.parentPid) || row.parentPid < 0
        || !Number.isSafeInteger(row.startedAtMs) || row.startedAtMs <= 0
        || row.startedAtMs % PROCESS_START_RESOLUTION_MS !== 0
        || typeof row.state !== "string" || !row.state
        || typeof row.commandName !== "string" || typeof row.terminalTty !== "string") {
      throw new Error("Claude process snapshot is structurally incomplete");
    }
    seen.add(row.pid);
    const family = processFamily(row);
    if (!family) continue;
    if (result.length >= PROCESS_LIMIT) throw new Error("Claude process snapshot exceeded its candidate limit");
    result.push({ ...row, family });
  }
  return result;
}

export function createMacosClaudePoll({
  env = process.env,
  broker,
  transport,
  publishPresentations,
  onSourceHealth,
  execFileImpl = execFile,
  nowMs = Date.now,
} = {}) {
  const cwdCache = new Map();
  const sent = new Map();
  const resolveProject = createClaudeProjectResolver({ env });
  let toolPresent = false;

  return async ({ signal } = {}) => {
    signal?.throwIfAborted();
    const snapshot = await broker.getSnapshot({
      signal,
      minRemainingTtlMs: CLAUDE_SNAPSHOT_MIN_REMAINING_TTL_MS,
    });
    signal?.throwIfAborted();
    if (!freshSnapshot(snapshot, nowMs())) return { toolPresent, deliveryFailed: true };
    const rawCandidates = claudeRows(snapshot);
    const candidateCliPids = new Set(
      rawCandidates.filter((row) => row.family === "cli").map((row) => row.pid),
    );
    const candidates = rawCandidates.filter(
      (row) => !(
        row.family === "cli"
        && isNestedMacosCliProcess(snapshot.rows, row.pid, "claude-code", { candidatePids: candidateCliPids })
      ),
    );
    const cliPids = new Set(candidates.filter(row => row.family === "cli").map(row => row.pid));
    for (const pid of cwdCache.keys()) if (!cliPids.has(pid)) cwdCache.delete(pid);
    const localDeadline = AbortSignal.timeout(EXTRACTION_TIMEOUT_MS);
    const extraction = signal ? AbortSignal.any([signal, localDeadline]) : localDeadline;
    const live = [];
    const readAt = nowMs();
    const timestamp = new Date(readAt).toISOString();
    for (const row of candidates) {
      extraction.throwIfAborted();
      let project = UNLINKED;
      if (row.family === "cli") {
        const identity = `${row.startedAtMs}:${row.parentPid}:${terminalTty(row.terminalTty)}:${row.commandName}`;
        const cached = cwdCache.get(row.pid);
        let cwd = cached?.cwd ?? "";
        const age = nowMs() - (cached?.checkedAt ?? -Infinity);
        if (cached?.identity !== identity || age < 0 || age >= CWD_TTL_MS) {
          cwd = await readCwd(row.pid, env.CODING_LIGHT_LSOF_BIN, execFileImpl, extraction);
          cwdCache.set(row.pid, { identity, cwd, checkedAt: nowMs() });
        }
        project = await resolveProject(cwd, { signal: extraction }) ?? UNLINKED;
      }
      const orchestration = row.family === "cli"
        ? resolveMacosProcessOrchestration(snapshot.rows, row.pid, { selfAgent: "claude-code" })
        : null;
      live.push({ family: row.family, startedAtMs: row.startedAtMs, event: liveEvent(row, project, timestamp, orchestration) });
    }

    // Headless processes can corroborate an existing Hook without creating an idle task.
    const reportable = live.filter(({ family, event }) =>
      family === "desktop" || event.terminal_tty || event.orchestrator_agent);
    extraction.throwIfAborted();
    const tasks = await transport.readTasks({ signal });
    signal?.throwIfAborted();
    // A shared cache can expire during either collection or the daemon read. Never
    // submit a session retirement or replacement from a stale process observation.
    if (!freshSnapshot(snapshot, nowMs()) || !tasks) {
      return { toolPresent: toolPresent || reportable.length > 0, deliveryFailed: true };
    }

    const direct = new Map([...tasks].filter(([, task]) =>
      task.agent === "claude-code" && task.platform === "macos"));
    const liveKeys = new Set(reportable.map(row => taskKey(row.event)));
    const retiring = new Set();
    const blockedTtys = new Set();
    let blockUnscoped = false;
    let deliveryFailed = false;
    const deliver = (event) => (typeof transport.deliverEvent === "function"
      ? transport.deliverEvent(event, { signal })
      : transport.postEvent(event, { signal }).then(ok => (ok ? "delivered" : "failed")));
    for (const [key, task] of direct) {
      if (liveKeys.has(key) || (taskTime(task) ?? 0) >= snapshot.collectedAtMs
          || (!PROCESS_TASK.test(task.task_id) && !hookIsAbsent(task, live))) continue;
      retiring.add(key);
      signal?.throwIfAborted();
      if (!freshSnapshot(snapshot, nowMs())) return { toolPresent: toolPresent || reportable.length > 0, deliveryFailed: true };
      const outcome = GENERATION.test(task._generation ?? "")
        ? await deliver(inactiveEvent(task, timestamp))
        : "failed";
      if (outcome === "delivered") {
        sent.delete(key);
      } else {
        if (outcome === "failed") deliveryFailed = true;
        const tty = terminalTty(task.terminal_tty);
        if (tty) blockedTtys.add(tty);
        else blockUnscoped = true;
      }
    }

    for (const row of reportable) {
      const event = row.event;
      const tty = event.terminal_tty;
      if (blockedTtys.has(tty) || (!tty && blockUnscoped)) continue;
      const key = taskKey(event);
      const current = direct.get(key);
      const observation = signature(event);
      if (current && (taskTime(current) ?? 0) >= snapshot.collectedAtMs) continue;
      if (current) {
        const same = signature(current) === observation;
        if (same && (sent.get(key) === observation
            || (taskTime(current) ?? 0) >= row.startedAtMs + PROCESS_START_RESOLUTION_MS)) {
          sent.set(key, observation);
          continue;
        }
      }
      signal?.throwIfAborted();
      if (!freshSnapshot(snapshot, nowMs())) return { toolPresent: toolPresent || reportable.length > 0, deliveryFailed: true };
      const outcome = await deliver(event);
      if (outcome === "delivered") sent.set(key, observation);
      else if (outcome === "failed") deliveryFailed = true;
    }

    for (const key of sent.keys()) if (!liveKeys.has(key)) sent.delete(key);
    let fastPoll = false;
    if (!signal?.aborted && freshSnapshot(snapshot, nowMs())) {
      const presentation = await runEnhancer(
        "claude.title",
        publishPresentations && (() => publishPresentations({
          tasks: direct,
          retiring,
          signal,
          onReceiptDeliveryFailed: () => { deliveryFailed = true; },
        })),
        onSourceHealth,
      );
      fastPoll = presentation?.value === true;
    }
    signal?.throwIfAborted();
    toolPresent = reportable.length > 0;
    return fastPoll ? { toolPresent, deliveryFailed, fastPoll: true } : { toolPresent, deliveryFailed };
  };
}
