#!/usr/bin/env node

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  gitInvocation,
  parseGitPaths,
  readPublicIndex,
  runGit,
  verifyPublicCandidate,
  verifyPublicGitRepository,
  verifySourceFiles,
} from "./public_candidate.mjs";
import { assertUniqueJsonObjectKeys } from "./strict_json.mjs";

const REQUIRED_PUBLIC_FILES = [
  ".gitattributes",
  ".gitignore",
  ".nvmrc",
  "rust-toolchain.toml",
  "README.md",
  "ARCHITECTURE.md",
  "LICENSE",
  "NOTICE",
  "TRADEMARKS.md",
  "PRIVACY.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "SUPPORT.md",
  "THIRD_PARTY_NOTICES.md",
  "ASSET_LICENSES.md",
  "LICENSES/CC-BY-4.0.txt",
  "LICENSES/CODING-LIGHTS-BRAND-ASSETS.md",
  "config/runtime.example.json",
  "run",
  "scripts/docs-check.mjs",
  "scripts/public_source_audit.mjs",
  "scripts/public_candidate.mjs",
  "assets/brand-asset-manifest.json",
  "apps/desktop/src-tauri/resources/licenses/fonts/BUNDLED-FONTS-OFL-1.1.txt",
  "apps/desktop/media-pack.mjs",
];

// Internal development control-plane files kept only in the private local
// development repository; they are strictly forbidden in exported public
// release candidates.
export const PRIVATE_DEV_ONLY_PATHS = new Set([
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  ".aiignore",
  ".claude/settings.json",
  ".codex/config.toml",
  "PRD.md",
  "check_core_docs.py",
  "docs/DECISIONS.md",
  "docs/source_material/README.md",
  "memory/ACTIVE_CONTEXT.md",
  "config/project_meta.yaml",
  "config/governance.json",
]);

const PRIVATE_ANYWHERE_SEGMENTS = new Set([
  "agents.md",
  "agents.override.md",
  "claude.md",
  ".claude",
  ".codex",
  ".agents",
  ".aiignore",
]);

export function isPrivateDevOnlyPath(relative) {
  const lowered = relative.toLowerCase();
  if (lowered.startsWith("memory/") || lowered.startsWith("docs/planning/")) return true;
  const segments = lowered.split("/");
  if (segments.some((part) => PRIVATE_ANYWHERE_SEGMENTS.has(part))) return true;
  for (const entry of PRIVATE_DEV_ONLY_PATHS) {
    if (entry.toLowerCase() === lowered) return true;
  }
  return false;
}

export function scanPrivateDevOnlyPaths(paths, problems) {
  const reported = new Set();
  for (const relative of paths) {
    if (reported.has(relative) || !isPrivateDevOnlyPath(relative)) continue;
    reported.add(relative);
    problems.push(`${relative}: internal development control file must not enter a public release candidate`);
  }
}

const FORBIDDEN_PUBLIC_PATHS = [
  /^docs\/source_material(?:\/|$)/iu,
  /^docs\/archive\/legacy_core_docs_backup(?:\/|$)/u,
  /(?:^|\/)[^/]+\.mov$/iu,
  /^assets\/media\/source(?:\/|$)/u,
  /^apps\/desktop\/src-tauri\/icons-official(?:\/|$)/u,
  /^\.toolchain(?:-(?:recovery|staging)-[^/]+)?(?:\/|$)/u,
  /^\.pnpm-store(?:\/|$)/u,
  /(?:^|\/)node_modules(?:\/|$)/u,
  /(?:^|\/)__pycache__(?:\/|$)/u,
  /(?:^|\/)release-candidates(?:\/|$)/u,
  /^packages\/data(?:\/|$)/u,
  /(?:^|\/)diagnostics(?:\/|$)/u,
  /(?:^|\/)\.env(?:\.|$)/u,
  /^config\/(?:runtime\.local|break-settings|private-overlay)\.json(?:\/|$)/iu,
  /(?:^|\/)[^/]+\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/iu,
  /(?:^|\/)[^/]+\.(?:dmg|pkg|msi|exe)$/iu,
];

const ALLOWED_IMAGE_DIRS = [
  /^assets\/[^/]+\.(?:png|webp|svg)$/iu,
  /^docs\/assets\/[^/]+\.(?:png|webp|svg)$/iu,
  /^apps\/desktop\/src-tauri\/icons\/.+\.(?:png|ico|icns|xml)$/iu,
];

export function isForbiddenPublicPath(relative) {
  if (relative === "docs/source_material/README.md") return false;
  if (FORBIDDEN_PUBLIC_PATHS.some((pattern) => pattern.test(relative))) return true;
  if (/\.docx$/iu.test(relative)) return true;
  if (/\.(?:png|webp)$/iu.test(relative)) {
    if (relative === "codinglights-logo.png") return false;
    return !ALLOWED_IMAGE_DIRS.some((pattern) => pattern.test(relative));
  }
  return false;
}

const PLACEHOLDER_USERS = new Set([
  "example",
  "fixture",
  "runner",
  "runneradmin",
  "test",
  "user",
  "username",
  "x",
]);

const SECRET_PATTERNS = [
  ["private-key marker", new RegExp(["BEGIN", "(?:RSA |EC |OPENSSH )?PRIVATE KEY"].join(" "), "u")],
  ["GitHub token", new RegExp(["gh", "[pousr]_[A-Za-z0-9]{20,}"].join(""), "u")],
  ["GitHub fine-grained token", new RegExp(["github", "_pat_[A-Za-z0-9_]{20,}"].join(""), "u")],
  ["AWS access key", new RegExp(["AK", "IA[0-9A-Z]{16}"].join(""), "u")],
  ["Slack token", new RegExp(["xox", "[baprs]-[A-Za-z0-9-]{20,}"].join(""), "u")],
  ["provider secret key", new RegExp(["s", "k-(?:proj-)?[A-Za-z0-9_-]{20,}"].join(""), "u")],
  ["long bearer credential", new RegExp(["Bearer", "[ \\t]+[A-Za-z0-9._~-]{32,}"].join(""), "u")],
  ["credential embedded in URL", /https?:\/\/[A-Za-z][^/\s:@]*:[^/\s@]+@/u],
];

function failUsage(message) {
  if (message) console.error(`[public-source-audit] ${message}`);
  console.error("Usage: ./run public-audit [--candidate <absolute manifest> <sha256>]");
  process.exit(2);
}

function parseArgs(argv) {
  if (argv.length === 0) return null;
  if (
    argv.length !== 3 || argv[0] !== "--candidate"
    || !path.isAbsolute(argv[1]) || !/^[0-9a-f]{64}$/u.test(argv[2])
  ) failUsage("public-audit accepts only a pinned candidate manifest");
  return { path: argv[1], digest: argv[2] };
}

function normalizeRelative(value) {
  return value.split(path.sep).join("/").replace(/^\.\//u, "");
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

export function listPublicHistoryPaths(root) {
  runGit(root, ["rev-parse", "--verify", "HEAD"]);
  const output = runGit(
    root,
    [
      "log",
      "--exclude=refs/heads/gh-pages",
      "--exclude=refs/remotes/*/gh-pages",
      "--all",
      "--format=",
      "--name-only",
      "--no-renames",
      "-z",
      "--",
    ],
    { encoding: "buffer" },
  );
  return output.toString("utf8").split("\0").filter(Boolean).map(normalizeRelative);
}

export function listPublicHistoryPersonalPathMatches(root) {
  const commits = runGit(root, ["rev-list", "--all"]).trim().split(/\s+/u).filter(Boolean);
  if (commits.length === 0) return [];
  const patterns = [
    "/Users/[A-Za-z0-9._-]+/",
    "/home/[A-Za-z0-9._-]+/",
    "[A-Za-z]:\\\\Users\\\\[^\\\\/[:space:]]+\\\\",
  ];
  const matches = [];
  for (const pattern of patterns) {
    const invocation = gitInvocation(root, ["grep", "-I", "-h", "-o", "-E", "-e", pattern, ...commits, "--"]);
    const result = spawnSync(invocation.executable, invocation.args, {
      encoding: "utf8",
      env: invocation.environment,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.status === 1) continue;
    if (result.status !== 0) {
      throw new Error(String(result.stderr || result.stdout || "historical personal-path scan failed").trim());
    }
    matches.push(...result.stdout.split(/\r?\n/u).filter(Boolean));
  }
  return matches;
}

export function scanHistoricalPersonalPathMatches(matches, problems) {
  for (const match of matches) {
    const normalized = match.replaceAll("\\", "/");
    const username = normalized.match(/(?:^|\/)(?:Users|home)\/([^/]+)\//u)?.[1]?.toLowerCase();
    if (!username || PLACEHOLDER_USERS.has(username)) continue;
    problems.push("public Git history contains an absolute personal path for a non-placeholder user");
    return;
  }
}

export function scanHistoricalForbiddenPaths(paths, problems) {
  const reported = new Set();
  for (const relative of paths) {
    if (reported.has(relative) || !isForbiddenPublicPath(relative)) continue;
    reported.add(relative);
    problems.push(`${relative}: forbidden private state or artifact is reachable from public Git history`);
  }
}

export function scanPersonalPaths(relative, text, problems) {
  const patterns = [
    new RegExp(["/", "Users", "/([A-Za-z0-9._-]+)/"].join(""), "gu"),
    new RegExp(["/", "home", "/([A-Za-z0-9._-]+)/"].join(""), "gu"),
    new RegExp(["[A-Za-z]:\\\\", "Users", "\\\\([^\\\\/\\s]+)\\\\"].join(""), "gu"),
  ];
  const currentUser = path.basename(homedir()).toLowerCase();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const username = String(match[1] || "").toLowerCase();
      if (PLACEHOLDER_USERS.has(username) && username !== currentUser) continue;
      problems.push(`${relative}:${lineNumberAt(text, match.index)}: absolute personal path (${match[0]})`);
    }
  }
}

export function scanSecrets(relative, text, problems) {
  for (const [label, pattern] of SECRET_PATTERNS) {
    const match = pattern.exec(text);
    if (match) problems.push(`${relative}:${lineNumberAt(text, match.index)}: possible ${label}`);
  }
}

export function scanRuntimeExample(relative, text, problems) {
  if (relative !== "config/runtime.example.json") return;
  let value;
  try {
    assertUniqueJsonObjectKeys(text);
    value = JSON.parse(text);
  } catch {
    problems.push(`${relative}: invalid JSON or duplicate key`);
    return;
  }
  const expectedShape = {
    antigravity: ["hookAccessEnabled", "conversationMetadataAccessEnabled", "cliStatusLineQuotaAccessEnabled"],
    codex: ["sessionAccessEnabled", "quotaNetworkAccessEnabled", "conversationMetadataAccessEnabled"],
    claude: ["conversationMetadataAccessEnabled", "statusLineQuotaAccessEnabled"],
    grokBuild: ["conversationMetadataAccessEnabled"],
  };
  const isPlainObject = (candidate) => candidate && typeof candidate === "object" && !Array.isArray(candidate);
  const allowedRoots = new Set(["schemaVersion", ...Object.keys(expectedShape)]);
  const safe = isPlainObject(value)
    && Object.keys(value).every((key) => allowedRoots.has(key))
    && value.schemaVersion === 1
    && Object.entries(expectedShape).every(([section, keys]) => {
      const target = value[section];
      const allowed = new Set(keys);
      return isPlainObject(target)
        && Object.keys(target).every((key) => allowed.has(key))
        && keys.every((key) => target[key] === false);
    });
  if (!safe) problems.push(`${relative}: public example must keep every sensitive capability disabled`);
}

function scanIgnoreContract(relative, text, problems) {
  if (relative !== ".gitignore") return;
  for (const required of ["config/runtime.local.json", "config/break-settings.json"]) {
    if (!new RegExp(`^${required.replace(".", "\\.")}\\s*$`, "mu").test(text)) {
      problems.push(`${relative}: ${required} must be explicitly ignored`);
    }
  }
}

export function scanWorkflowSecurity(relative, text, problems) {
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(relative)) return;
  const normalized = text.replace(/\r\n/gu, "\n");
  if (/pull_request_target:/u.test(normalized)) {
    problems.push(`${relative}: pull_request_target trigger is forbidden`);
  }
  if (!/^\s*permissions:\s*\n\s*contents:\s*read\b/mu.test(normalized) || /:\s*write\b|write-all/mu.test(normalized)) {
    problems.push(`${relative}: workflow must declare read-only permissions`);
  }
  const usesPattern = /^\s*(?:-\s+)?uses:\s*([^\s#]+)(?:\s+#.*)?$/gmu;
  for (const match of normalized.matchAll(usesPattern)) {
    const action = match[1];
    if (action.startsWith("./") || action.startsWith("docker://")) continue;
    const separator = action.lastIndexOf("@");
    const revision = separator >= 0 ? action.slice(separator + 1) : "";
    if (!/^[0-9a-f]{40}$/iu.test(revision)) {
      problems.push(`${relative}:${lineNumberAt(normalized, match.index)}: external action must be pinned to a full commit SHA (${action})`);
    }
  }
}

export function computeIconTreeDigest(root, iconFiles) {
  const digest = createHash("sha256");
  for (const relative of [...iconFiles].sort()) {
    const content = readFileSync(path.join(root, relative));
    const fileDigest = createHash("sha256").update(content).digest("hex");
    digest.update(`${relative}\0${content.length}\0${fileDigest}\n`);
  }
  return digest.digest("hex");
}

function scanBrandAssetManifest(root, fileSet, problems) {
  const manifestPath = "assets/brand-asset-manifest.json";
  if (!fileSet.has(manifestPath)) return;
  let manifest;
  try {
    const raw = readFileSync(path.join(root, manifestPath), "utf8");
    assertUniqueJsonObjectKeys(raw);
    manifest = JSON.parse(raw);
  } catch (error) {
    problems.push(`${manifestPath}: invalid JSON (${error.message})`);
    return;
  }
  if (
    manifest?.schemaVersion !== 1
    || typeof manifest?.source !== "string"
    || !Number.isSafeInteger(manifest?.sourceBytes)
    || !/^[0-9a-f]{64}$/u.test(manifest?.sourceSha256)
    || manifest?.iconDirectory !== "apps/desktop/src-tauri/icons"
    || !Number.isSafeInteger(manifest?.iconFileCount)
    || !/^[0-9a-f]{64}$/u.test(manifest?.iconTreeSha256)
  ) {
    problems.push(`${manifestPath}: unsupported brand asset manifest contract`);
    return;
  }
  if (!fileSet.has(manifest.source)) {
    problems.push(`${manifestPath}: brand logo file missing (${manifest.source})`);
  } else {
    const bytes = readFileSync(path.join(root, manifest.source));
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== manifest.sourceBytes || hash !== manifest.sourceSha256) {
      problems.push(`${manifest.source}: content does not match brand-asset-manifest.json`);
    }
  }
  const iconPrefix = `${manifest.iconDirectory}/`;
  const icons = [...fileSet].filter((file) => file.startsWith(iconPrefix)).sort();
  if (icons.length !== manifest.iconFileCount) {
    problems.push(`${manifestPath}: icon count mismatch (expected ${manifest.iconFileCount}, found ${icons.length})`);
  }
  if (computeIconTreeDigest(root, icons) !== manifest.iconTreeSha256) {
    problems.push(`${manifestPath}: icon tree SHA-256 mismatch`);
  }
}

function isProbablyBinary(buffer) {
  return buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0);
}

export function main(argv = process.argv.slice(2)) {
  const candidate = parseArgs(argv);
  const requestedRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  if (!existsSync(requestedRoot) || !lstatSync(requestedRoot).isDirectory()) {
    failUsage(`root is not a directory: ${requestedRoot}`);
  }
  const root = realpathSync(requestedRoot);
  let reviewed;
  try {
    if (candidate) {
      reviewed = verifyPublicCandidate(root, candidate.path, candidate.digest);
    } else {
      verifyPublicGitRepository(root);
    }
    if (lstatSync(path.join(root, "config", "private-overlay.json"), { throwIfNoEntry: false })) {
      throw new Error("private overlay control must not enter public source");
    }
  } catch (error) {
    console.error(`[public-source-audit] could not verify the source repository: ${error.message}`);
    process.exit(2);
  }

  let files;
  const problems = [];
  try {
    const indexed = readPublicIndex(root);
    const others = parseGitPaths(runGit(root, ["ls-files", "--others", "--exclude-from=.gitignore", "-z"], { encoding: "buffer" }));
    verifySourceFiles(root, indexed, others);
    files = [...indexed.keys()];
    const historyPaths = listPublicHistoryPaths(root);
    if (candidate) {
      scanPrivateDevOnlyPaths(files, problems);
      scanPrivateDevOnlyPaths(historyPaths, problems);
    }
    scanHistoricalForbiddenPaths(historyPaths, problems);
    scanHistoricalPersonalPathMatches(listPublicHistoryPersonalPathMatches(root), problems);
  } catch (error) {
    console.error(`[public-source-audit] unable to enumerate source: ${error.message}`);
    process.exit(2);
  }

  const fileSet = new Set(files.filter((relative) => existsSync(path.join(root, relative))));
  for (const required of REQUIRED_PUBLIC_FILES) {
    if (!fileSet.has(required)) problems.push(`${required}: required public file is missing`);
  }

  scanBrandAssetManifest(root, fileSet, problems);

  for (const relative of fileSet) {
    if (isForbiddenPublicPath(relative)) {
      problems.push(`${relative}: forbidden private state or artifact is present in the public source set`);
      continue;
    }
    const absolute = path.join(root, relative);
    const stat = lstatSync(absolute);
    if (!stat.isFile()) {
      problems.push(`${relative}: only regular files are accepted in the public source set`);
      continue;
    }
    const maxBytes = relative === "apps/desktop/src-tauri/icons/icon.icns" ? 3 * 1024 * 1024 : 2 * 1024 * 1024;
    if (stat.size > maxBytes) {
      problems.push(`${relative}: file exceeds size limit (${stat.size} > ${maxBytes})`);
      continue;
    }
    const buffer = readFileSync(absolute);
    if (isProbablyBinary(buffer)) {
      const allowedBinary = relative === "codinglights-logo.png"
        || ALLOWED_IMAGE_DIRS.some((pattern) => pattern.test(relative));
      if (!allowedBinary) {
        problems.push(`${relative}: unreviewed binary file is not allowed in the public source set`);
      }
      continue;
    }
    const text = buffer.toString("utf8");
    scanPersonalPaths(relative, text, problems);
    scanSecrets(relative, text, problems);
    scanRuntimeExample(relative, text, problems);
    scanIgnoreContract(relative, text, problems);
    scanWorkflowSecurity(relative, text, problems);
  }

  if (problems.length > 0) {
    console.error(`[public-source-audit] FAIL: ${problems.length} problem(s) in ${files.length} public file(s)`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  console.log(`[public-source-audit] PASS: scanned ${files.length} public file(s)`);
  if (reviewed) {
    console.log(`[public-candidate] PASS: ${reviewed.ref} ${reviewed.commit} tree ${reviewed.tree} (${reviewed.files} paths)`);
  }
}

const invokedPath = process.argv[1];
if (invokedPath && existsSync(invokedPath) && realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url))) {
  main();
}
