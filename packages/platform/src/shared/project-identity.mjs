import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PROJECT_ID_DOMAIN = "coding-lights/project-id/v1";
export const PROJECT_ID_HEX_CHARS = 32;
export const PROJECT_CONFIG_FILENAME = ".coding-light.json";
export const PROJECT_CONFIG_MAX_BYTES = 64 * 1024;
export const PROJECT_ID_MAX_CHARS = 256;
export const PROJECT_NAME_MAX_CHARS = 128;
const GIT_POINTER_MAX_BYTES = 4096;

const WINDOWS_ABSOLUTE_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\)/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export function projectPathKind(projectPath, { platform = process.platform } = {}) {
  return platform === "win32" || WINDOWS_ABSOLUTE_PATH.test(String(projectPath || ""))
    ? "windows"
    : "posix";
}

export function canonicalProjectPath(projectPath, options = {}) {
  const input = boundedAbsoluteProjectPath(projectPath, options);
  if (!input) return "";
  const kind = projectPathKind(input, options);
  const physicalPath = physicalProjectPath(input, { ...options, pathKind: kind });
  if (!physicalPath) return "";
  if (kind === "windows") {
    return physicalPath
      .replaceAll("\\", "/")
      .normalize("NFC")
      .toLowerCase();
  }
  return physicalPath.normalize("NFC");
}

export function projectIdFromPath(projectPath, options = {}) {
  const canonicalPath = canonicalProjectPath(projectPath, options);
  if (!canonicalPath) return "";
  const kind = projectPathKind(projectPath, options);
  const digest = createHash("sha256")
    .update(`${PROJECT_ID_DOMAIN}\0${kind}\0${canonicalPath}`, "utf8")
    .digest("hex")
    .slice(0, PROJECT_ID_HEX_CHARS);
  return `project-${digest}`;
}

export function resolveProjectIdentity(projectPath, options = {}) {
  const rawInput = boundedRawAbsoluteProjectPath(projectPath, options);
  if (!rawInput) return null;
  const kind = projectPathKind(rawInput, options);
  const physicalFsPath = existingPhysicalDirectory(rawInput, kind, options)
    || physicalRawProjectPath(rawInput, { ...options, pathKind: kind });
  const resolvedFsPath = resolveGitWorktreeMainRepo(physicalFsPath, { ...options, pathKind: kind }) || physicalFsPath;
  const resolvedPath = resolvedFsPath.normalize("NFC");
  const preResolved = { ...options, pathKind: kind, realpathSync: value => value };
  const canonicalPath = canonicalProjectPath(resolvedPath, preResolved);
  if (!resolvedPath || !canonicalPath) return null;

  const pathApi = kind === "windows" ? path.win32 : path.posix;
  const fallbackName = (
    pathApi.basename(resolvedPath).normalize("NFC")
    || "project"
  ).slice(0, PROJECT_NAME_MAX_CHARS);
  const override = readProjectIdentityOverride(resolvedFsPath, {
    ...options,
    pathKind: kind,
  });
  const projectId = override?.projectId || projectIdFromPath(resolvedPath, preResolved);
  if (!projectId) return null;

  return {
    projectId,
    projectName: override?.projectName || fallbackName,
    projectPath: resolvedPath,
    canonicalPath,
    explicitProjectId: Boolean(override?.projectId),
  };
}

function canAccessNativeFs(kind, options = {}) {
  const nativePlatform = options.nativePlatform ?? process.platform;
  return !(
    (kind === "windows" && nativePlatform !== "win32")
    || (kind === "posix" && nativePlatform === "win32")
  );
}

function sameDirectStat(before, after, kind) {
  if (!after.isFile() || after.nlink !== 1n || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    return false;
  }
  if (kind === "posix") {
    return before.dev === after.dev && before.ino === after.ino
      && before.mode === after.mode && before.uid === after.uid;
  }
  return true;
}

function readDirectSmallFile(filePath, maxBytes, kind, options = {}) {
  const hasInjectedReader = typeof options.readFileSync === "function";
  const lstatSync = options.lstatSync ?? fs.lstatSync;
  const pathApi = kind === "windows" ? path.win32 : path.posix;
  try {
    if (!hasInjectedReader) {
      const parentBefore = fs.lstatSync(pathApi.dirname(filePath), { bigint: true });
      if (!parentBefore.isDirectory() || parentBefore.isSymbolicLink()) return null;
      const before = fs.lstatSync(filePath, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(maxBytes)) {
        return null;
      }
      const flags = kind === "posix"
        ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
        : fs.constants.O_RDONLY;
      const fd = fs.openSync(filePath, flags);
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!sameDirectStat(before, opened, kind)) return null;
        const limit = maxBytes + 1;
        const buffer = Buffer.alloc(limit);
        let offset = 0;
        while (offset < limit) {
          const chunk = fs.readSync(fd, buffer, offset, limit - offset, null);
          if (chunk === 0) break;
          offset += chunk;
        }
        if (offset > maxBytes || BigInt(offset) !== opened.size) return null;
        const afterFd = fs.fstatSync(fd, { bigint: true });
        const afterPath = fs.lstatSync(filePath, { bigint: true });
        const parentAfter = fs.lstatSync(pathApi.dirname(filePath), { bigint: true });
        if (!sameDirectStat(opened, afterFd, kind) || !sameDirectStat(opened, afterPath, kind)
            || !parentAfter.isDirectory() || parentAfter.isSymbolicLink()) {
          return null;
        }
        if (kind === "posix" && (parentAfter.dev !== parentBefore.dev || parentAfter.ino !== parentBefore.ino)) {
          return null;
        }
        return buffer.subarray(0, offset);
      } finally {
        fs.closeSync(fd);
      }
    }
    const info = lstatSync(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) {
      return null;
    }
    if (typeof info.nlink === "number" && info.nlink !== 1) {
      return null;
    }
    const content = options.readFileSync(filePath);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
    return bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
}

function isDirectDirectory(dirPath, options = {}) {
  const lstatSync = options.lstatSync ?? fs.lstatSync;
  try {
    const info = lstatSync(dirPath);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

function isUncPath(value) {
  return value.startsWith("\\\\") || value.startsWith("//");
}

function existingPhysicalDirectory(candidate, kind, options = {}) {
  const pathApi = kind === "windows" ? path.win32 : path.posix;
  const realpathSync = options.realpathSync ?? fs.realpathSync.native;
  try {
    // Keep exact filesystem bytes from realpathSync (never force NFC before fs calls) so NFD paths work on Linux/APFS.
    const physical = String(realpathSync(candidate));
    if (!pathApi.isAbsolute(physical) || isUncPath(physical)) return "";
    const normalized = pathApi.normalize(physical);
    return isDirectDirectory(normalized, options) ? normalized : "";
  } catch {
    return "";
  }
}

function singleLineGitValue(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const withoutNewline = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  const trimmed = withoutNewline.trim();
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHARACTERS.test(trimmed)) {
    return "";
  }
  return trimmed;
}

function isDotGitName(name, kind) {
  return kind === "windows" ? name.toLowerCase() === ".git" : name === ".git";
}

function sameNormalizedPath(left, right, kind) {
  return kind === "windows"
    ? left.replaceAll("\\", "/").toLowerCase() === right.replaceAll("\\", "/").toLowerCase()
    : left === right;
}

function hasPlainLeafSegment(raw) {
  const parts = raw.split(/[/\\]/u);
  const last = parts[parts.length - 1] ?? "";
  return Boolean(last) && last !== "." && last !== "..";
}

function joinGitTarget(base, rawTarget, pathApi) {
  // Preserve `..` segments for realpathSync so intermediate symlinks match OS/Rust traversal.
  if (pathApi.isAbsolute(rawTarget)) return rawTarget;
  return base.endsWith(pathApi.sep) ? `${base}${rawTarget}` : `${base}${pathApi.sep}${rawTarget}`;
}

/**
 * Resolve a standard Git linked worktree back to its main repository root using
 * two-way structural verification (`worktree/.git` -> `gitdir` -> `commondir` & back-pointer `gitdir`).
 * Only reads the three bounded pointer files (never `.git/config`, which may hold remote credentials).
 */
export function resolveGitWorktreeMainRepo(worktreePath, options = {}) {
  const rawInput = boundedRawAbsoluteProjectPath(worktreePath, options);
  if (!rawInput || isUncPath(rawInput)) return "";
  const kind = options.pathKind || projectPathKind(rawInput, options);
  if (!canAccessNativeFs(kind, options)) return "";

  const allowDirectory = typeof options.allowDirectory === "function" ? options.allowDirectory : null;
  const pathApi = kind === "windows" ? path.win32 : path.posix;
  const worktree = existingPhysicalDirectory(rawInput, kind, options);
  if (!worktree) return "";

  const dotGitBytes = readDirectSmallFile(pathApi.join(worktree, ".git"), GIT_POINTER_MAX_BYTES, kind, options);
  if (!dotGitBytes) return "";
  let gitdirLine = "";
  try {
    gitdirLine = singleLineGitValue(dotGitBytes);
  } catch {
    return "";
  }
  if (!gitdirLine.startsWith("gitdir:")) return "";
  const rawGitDir = gitdirLine.slice("gitdir:".length).trim();
  if (!rawGitDir || isUncPath(rawGitDir) || !hasPlainLeafSegment(rawGitDir) || CONTROL_CHARACTERS.test(rawGitDir)) {
    return "";
  }

  const rawGitTarget = joinGitTarget(worktree, rawGitDir, pathApi);
  if (!isDirectDirectory(rawGitTarget, options)) return "";
  const gitdir = existingPhysicalDirectory(rawGitTarget, kind, options);
  if (!gitdir || (allowDirectory && !allowDirectory(gitdir))) return "";

  const commonBytes = readDirectSmallFile(pathApi.join(gitdir, "commondir"), GIT_POINTER_MAX_BYTES, kind, options);
  if (!commonBytes) return "";
  let rawCommon = "";
  try {
    rawCommon = singleLineGitValue(commonBytes);
  } catch {
    return "";
  }
  if (!rawCommon || isUncPath(rawCommon)) return "";

  const commonGitDir = existingPhysicalDirectory(joinGitTarget(gitdir, rawCommon, pathApi), kind, options);
  if (!commonGitDir || !isDotGitName(pathApi.basename(commonGitDir), kind)) return "";

  const mainRepoParent = pathApi.dirname(commonGitDir);
  if (!isDirectDirectory(mainRepoParent, options)) return "";
  const mainRepo = existingPhysicalDirectory(mainRepoParent, kind, options);
  if (!mainRepo || sameNormalizedPath(mainRepo, worktree, kind) || (allowDirectory && !allowDirectory(mainRepo))) {
    return "";
  }

  // Verify `.git`, `.git/worktrees`, and `.git/worktrees/<entry>` are direct non-symlink directories.
  const directDotGit = pathApi.join(mainRepo, ".git");
  const resolvedDotGit = existingPhysicalDirectory(directDotGit, kind, options);
  if (!isDirectDirectory(directDotGit, options) || !resolvedDotGit
      || !sameNormalizedPath(resolvedDotGit, commonGitDir, kind)) {
    return "";
  }
  const directWorktrees = pathApi.join(commonGitDir, "worktrees");
  const directGitDir = pathApi.join(directWorktrees, pathApi.basename(gitdir));
  const resolvedDirectGitDir = existingPhysicalDirectory(directGitDir, kind, options);
  if (!isDirectDirectory(directWorktrees, options)
      || !isDirectDirectory(directGitDir, options)
      || !sameNormalizedPath(pathApi.dirname(gitdir), directWorktrees, kind)
      || !resolvedDirectGitDir || !sameNormalizedPath(resolvedDirectGitDir, gitdir, kind)) {
    return "";
  }

  // Two-way anti-spoofing check: the main repo's worktree metadata must point back to this worktree's `.git`.
  const backBytes = readDirectSmallFile(pathApi.join(gitdir, "gitdir"), GIT_POINTER_MAX_BYTES, kind, options);
  if (!backBytes) return "";
  let rawBack = "";
  try {
    rawBack = singleLineGitValue(backBytes);
  } catch {
    return "";
  }
  if (!rawBack || isUncPath(rawBack)) return "";

  const backPath = joinGitTarget(gitdir, rawBack, pathApi);
  if (!isDotGitName(pathApi.basename(backPath), kind)) return "";
  const backParent = existingPhysicalDirectory(pathApi.dirname(backPath), kind, options);
  if (!backParent || !sameNormalizedPath(backParent, worktree, kind)) return "";

  return mainRepo;
}

export function readProjectIdentityOverride(projectPath, options = {}) {
  const kind = options.pathKind || projectPathKind(projectPath, options);
  if (!canAccessNativeFs(kind, options)) {
    return null;
  }

  const pathApi = kind === "windows" ? path.win32 : path.posix;
  const configPath = pathApi.join(projectPath, PROJECT_CONFIG_FILENAME);
  try {
    const bytes = readDirectSmallFile(configPath, PROJECT_CONFIG_MAX_BYTES, kind, options);
    if (!bytes) return null;
    const value = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const projectId = boundedConfigText(value.project_id, PROJECT_ID_MAX_CHARS);
    if (!projectId) return null;
    return {
      projectId,
      projectName: boundedConfigText(value.project_name, PROJECT_NAME_MAX_CHARS),
    };
  } catch {
    return null;
  }
}

function boundedRawAbsoluteProjectPath(value, options = {}) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096) return "";
  const candidate = value.trim();
  if (CONTROL_CHARACTERS.test(candidate)) return "";
  const kind = options.pathKind || projectPathKind(candidate, options);
  const pathApi = kind === "windows" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(candidate)) return "";
  return pathApi.normalize(candidate);
}

function boundedAbsoluteProjectPath(value, options = {}) {
  const raw = boundedRawAbsoluteProjectPath(value, options);
  return raw ? raw.normalize("NFC") : "";
}

function physicalRawProjectPath(projectPath, options = {}) {
  const kind = options.pathKind || projectPathKind(projectPath, options);
  const pathApi = kind === "windows" ? path.win32 : path.posix;
  const normalized = pathApi.normalize(projectPath);
  const nativePlatform = options.nativePlatform ?? process.platform;
  const canResolvePhysical = (
    (kind === "windows" && nativePlatform === "win32")
    || (kind === "posix" && nativePlatform !== "win32")
  );
  if (!canResolvePhysical) return normalized;

  const realpathSync = options.realpathSync ?? fs.realpathSync.native;
  try {
    const physical = String(realpathSync(normalized));
    return pathApi.isAbsolute(physical) ? pathApi.normalize(physical) : normalized;
  } catch {
    return normalized;
  }
}

function physicalProjectPath(projectPath, options = {}) {
  return physicalRawProjectPath(projectPath, options).normalize("NFC");
}

function boundedConfigText(value, maxChars) {
  if (typeof value !== "string") return "";
  const text = value.trim().normalize("NFC");
  if (!text || text.length > maxChars || CONTROL_CHARACTERS.test(text)) return "";
  return text;
}
