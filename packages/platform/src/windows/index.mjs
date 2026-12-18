import path from "node:path";
import { createWatcherClient, reportWatcherEvent, requestLoopbackJson } from "../shared/daemon-loopback.mjs";
import { resolveProjectIdentity } from "../shared/project-identity.mjs";

export {
  DEFAULT_DAEMON_RESPONSE_MAX_BYTES,
  createDaemonAccessTokenCache,
  daemonAccessTokenPath,
  daemonProjectsUrl,
  normalizeDaemonEventUrl,
  resolveDaemonAccessToken,
} from "../shared/daemon-loopback.mjs";

export const WINDOWS_WATCHER_SOURCE = "windows_platform_watcher";
const WINDOWS_CREATION_IDENTITY_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,7})?Z$/u;
const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 2000;
export const WINDOWS_PROCESS_SNAPSHOT_LIMIT = 64;
export const WINDOWS_CURRENT_EVENT_LIMIT = 320;
export const WINDOWS_EVENT_REQUEST_MAX_BYTES = 16 * 1024;

export function directLoopbackFetch(input, init = {}) {
  return requestLoopbackJson(input, init, { port: Number, decode: bytes => bytes.toString("utf8") });
}

export function windowsAppDataLocations(env = process.env) {
  const appData = env.APPDATA || "";
  const localAppData = env.LOCALAPPDATA || "";
  const userProfile = env.USERPROFILE || "";

  return {
    appData,
    localAppData,
    userProfile,
    codingLights: uniqueExistingLike([
      appData && path.win32.join(appData, "CodingLights"),
      localAppData && path.win32.join(localAppData, "CodingLights"),
      appData && path.win32.join(appData, "Coding Lights"),
      localAppData && path.win32.join(localAppData, "Coding Lights"),
    ]),
    claude: uniqueExistingLike([
      userProfile && path.win32.join(userProfile, ".claude"),
      appData && path.win32.join(appData, "Claude"),
      localAppData && path.win32.join(localAppData, "Claude"),
    ]),
    codex: uniqueExistingLike([
      userProfile && path.win32.join(userProfile, ".codex"),
      appData && path.win32.join(appData, "Codex"),
      localAppData && path.win32.join(localAppData, "Codex"),
    ]),
    grokBuild: uniqueExistingLike([
      userProfile && path.win32.join(userProfile, ".cursor"),
      appData && path.win32.join(appData, "Cursor"),
      localAppData && path.win32.join(localAppData, "Cursor"),
    ]),
  };
}

export function classifyWindowsProcess(processRow) {
  const name = String(processRow?.name || processRow?.Name || processRow?.processName || "").trim();
  const executablePath = String(processRow?.path || processRow?.Path || processRow?.executablePath || "").trim();
  const normalizedName = path.win32.basename(name).toLowerCase();
  const directProcessName = normalizedName.endsWith(".exe")
    ? normalizedName
    : `${normalizedName}.exe`;
  const executableName = path.win32.basename(executablePath).toLowerCase();
  if (executableName && executableName !== directProcessName) return null;
  const confidence = executablePath ? "candidate" : "weak";

  if (directProcessName === "codex.exe") {
    return {
      agent: "codex",
      family: "codex-cli",
      confidence,
    };
  }

  if (directProcessName === "claude.exe") {
    return {
      agent: "claude-code",
      family: "claude-cli-or-desktop",
      confidence,
    };
  }

  if (
    directProcessName === "cursor.exe"
    || directProcessName === "cursor-agent.exe"
  ) {
    return {
      agent: "grok-build",
      family: directProcessName.startsWith("cursor-agent")
        ? "grok-build-agent"
        : "grok-build-desktop-or-cli",
      confidence,
    };
  }

  return null;
}

export function buildWindowsWatcherSnapshot({
  processes = [],
  env = process.env,
  nowIso = new Date().toISOString(),
  processOverflow = false,
} = {}) {
  const classified = [];
  for (const processRow of processes.slice(0, WINDOWS_PROCESS_SNAPSHOT_LIMIT)) {
    const match = classifyWindowsProcess(processRow);
    if (!match) continue;
    classified.push({
      ...match,
      pid: processRow.pid ?? processRow.Id ?? processRow.ProcessId ?? null,
      name: processRow.name ?? processRow.Name ?? processRow.processName ?? "",
      creationIdentity: normalizeWindowsCreationIdentity(
        processRow.creationIdentity
        ?? processRow.creation_identity
        ?? processRow.CreationDate
        ?? "",
      ),
      projectPath: extractWindowsProjectPath(processRow, env) ?? "",
    });
  }

  return {
    platform: "windows",
    collectedAt: nowIso,
    processOverflow: processOverflow === true,
    appDataLocations: windowsAppDataLocations(env),
    processSummary: summarizeClassifiedProcesses(classified),
    classifiedProcesses: classified,
  };
}

export function summarizeClassifiedProcesses(classifiedProcesses) {
  const counts = new Map();
  for (const item of classifiedProcesses.slice(0, WINDOWS_PROCESS_SNAPSHOT_LIMIT)) {
    const key = `${item.agent}:${item.family}:${item.confidence}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return [...counts.entries()].map(([key, count]) => {
    const [agent, family, confidence] = key.split(":");
    return { agent, family, confidence, count };
  });
}

export function buildWindowsWatcherEvents(snapshotOrOptions = {}) {
  const snapshot = isWindowsWatcherSnapshot(snapshotOrOptions)
    ? snapshotOrOptions
    : buildWindowsWatcherSnapshot(snapshotOrOptions);
  const events = [];

  for (const process of (snapshot.classifiedProcesses || []).slice(0, WINDOWS_PROCESS_SNAPSHOT_LIMIT)) {
    const projectPath = normalizeWindowsProjectPath(process.projectPath || "");
    if (!projectPath) continue;

    const projectIdentity = resolveProjectIdentity(projectPath, { platform: "win32" });
    if (!projectIdentity) continue;
    const pid = Number(process.pid);
    const creationIdentity = normalizeWindowsCreationIdentity(
      process.creationIdentity,
    );
    const agent = eventAgentForProcess(process.agent);
    if (
      !agent
      || !Number.isSafeInteger(pid)
      || pid <= 0
      || !creationIdentity
    ) continue;

    events.push({
      project_id: projectIdentity.projectId,
      project_name: projectIdentity.projectName,
      agent,
      task_id: windowsTaskId(process.agent, pid, creationIdentity),
      status: "idle",
      message: windowsPresentMessage(process.agent),
      cwd: projectIdentity.projectPath,
      source: WINDOWS_WATCHER_SOURCE,
      platform: "windows",
      timestamp: snapshot.collectedAt,
    });
  }

  return events;
}

export async function reportWindowsWatcherEvents(events, options = {}) {
  const {
    daemonEventUrl = process.env.CODING_LIGHT_DAEMON_EVENT_URL || "http://127.0.0.1:18765/event",
    fetchImpl = directLoopbackFetch, requestTimeoutMs = DEFAULT_DAEMON_REQUEST_TIMEOUT_MS, signal,
  } = options;
  const client = createWatcherClient({ ...options, daemonEventUrl, fetchImpl, requestTimeoutMs });
  if (!Array.isArray(events) || events.length > WINDOWS_CURRENT_EVENT_LIMIT) {
    throw new RangeError(`Windows watcher event batch exceeds ${WINDOWS_CURRENT_EVENT_LIMIT} current events`);
  }
  // Check the entire batch before reading a token. Send only the bytes we checked.
  const bodies = events.map(event => {
    const body = JSON.stringify(event);
    if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > WINDOWS_EVENT_REQUEST_MAX_BYTES) {
      throw new RangeError(`Windows watcher event exceeds ${WINDOWS_EVENT_REQUEST_MAX_BYTES} bytes`);
    }
    return body;
  });
  const results = [];
  for (const [index, event] of events.entries()) {
    results.push(await reportWatcherEvent(client, event, { signal, body: bodies[index] }));
  }
  return results;
}

export function extractWindowsProjectPath(processRow, env = process.env) {
  const directPath = firstString(
    processRow?.cwd,
    processRow?.Cwd,
    processRow?.workingDirectory,
    processRow?.WorkingDirectory,
    processRow?.currentDirectory,
    processRow?.CurrentDirectory,
  );
  const projectPath = normalizeWindowsProjectPath(directPath);
  return projectPath && isLikelyWindowsProjectPath(projectPath, env)
    ? projectPath
    : null;
}

function uniqueExistingLike(values) {
  return [...new Set(values.filter(Boolean))];
}

function isWindowsWatcherSnapshot(value) {
  return value?.platform === "windows" && Array.isArray(value?.classifiedProcesses);
}

function eventAgentForProcess(agent) {
  if (agent === "codex") return "codex-desktop";
  if (agent === "claude-code") return "claude-code";
  if (agent === "grok-build") return "grok-build";
  return null;
}

function windowsTaskId(agent, pid, creationIdentity) {
  const prefixByAgent = {
    "codex": "codex-windows-process",
    "claude-code": "claude-windows-process",
    "grok-build": "grok-build-windows-process",
  };
  const prefix = prefixByAgent[agent] ?? "windows-process";
  const creationToken = creationIdentity.replace(/[^0-9]/gu, "");
  return `${prefix}-${pid}-${creationToken}`;
}

function normalizeWindowsCreationIdentity(value) {
  const identity = String(value || "").trim();
  return WINDOWS_CREATION_IDENTITY_PATTERN.test(identity) ? identity : "";
}

function windowsPresentMessage(agent) {
  if (agent === "codex") return "Codex Windows 已打开";
  if (agent === "claude-code") return "Claude Windows 已打开";
  if (agent === "grok-build") return "Grok Build Windows 已打开";
  return "Windows 工具已打开";
}

function isLikelyWindowsProjectPath(projectPath, env = process.env) {
  if (!path.win32.isAbsolute(projectPath)) return false;

  const normalized = normalizeWindowsProjectPath(projectPath).toLowerCase();
  const userProfile = normalizeWindowsProjectPath(env.USERPROFILE || "").toLowerCase();
  if (!normalized || /^[a-z]:\\?$/i.test(normalized) || normalized === userProfile) {
    return false;
  }

  const excludedPrefixes = [
    "c:\\windows\\",
    "c:\\program files\\",
    "c:\\program files (x86)\\",
    "c:\\programdata\\",
    "c:\\users\\public\\",
  ];
  if (userProfile) {
    excludedPrefixes.push(
      `${userProfile}\\appdata\\`,
      `${userProfile}\\.codex\\`,
      `${userProfile}\\.claude\\`,
      `${userProfile}\\.cursor\\`,
      `${userProfile}\\.npm\\`,
    );
  }

  return !excludedPrefixes.some((prefix) => normalized.startsWith(prefix));
}

function normalizeWindowsProjectPath(value) {
  const stripped = stripArgQuotes(String(value || "").trim());
  if (!stripped) return "";
  return path.win32.normalize(stripped);
}

function stripArgQuotes(value) {
  return String(value || "").replace(/^["'](.+)["']$/, "$1").trim();
}

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.trim()) || "";
}
