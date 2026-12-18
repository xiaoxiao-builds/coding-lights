import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, opendirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { assertUniqueJsonObjectKeys } from "./strict_json.mjs";

const GIT_OVERRIDE_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
];

export function gitInvocation(root, args) {
  const environment = { ...process.env };
  for (const key of GIT_OVERRIDE_ENV_VARS) delete environment[key];
  return {
    executable: "git",
    args: ["-C", root, ...args],
    environment: {
      ...environment,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
    },
  };
}

export function runGit(root, args, options = {}) {
  const invocation = gitInvocation(root, args);
  const result = spawnSync(invocation.executable, invocation.args, {
    encoding: options.encoding ?? "utf8",
    env: invocation.environment,
    input: options.input,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "git command failed").trim();
    throw new Error(detail);
  }
  return result.stdout;
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const regularModes = new Set(["100644", "100755"]);
const sha1Pattern = /^[0-9a-f]{40}$/u;

export function parseGitPaths(output) {
  const decoded = utf8.decode(output);
  if (decoded && !decoded.endsWith("\0")) throw new Error("unterminated Git path list");
  return decoded.split("\0").slice(0, -1);
}

export function requireSafeSourcePaths(paths) {
  const spellings = new Map();
  for (const relative of paths) {
    const parts = relative.split("/");
    let prefix = "";
    for (const part of parts) {
      if (
        !part || part === "." || part === ".." || part.toLowerCase() === ".git"
        || /[\\<>:"|?*\u0000-\u001f\u007f]|[ .]$/u.test(part)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)
      ) throw new Error("invalid public Git path");
      prefix += "/" + part;
      const portable = prefix.normalize("NFC").toLowerCase();
      const prior = spellings.get(portable);
      if (prior && prior !== prefix) throw new Error("aliased public Git paths");
      spellings.set(portable, prefix);
    }
  }
}

function directSourceFile(root, relative) {
  const absolute = path.join(root, relative);
  let parent = root;
  for (const part of relative.split("/").slice(0, -1)) {
    parent = path.join(parent, part);
    if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) {
      throw new Error(relative + ": source contains a linked parent directory");
    }
  }
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(absolute) !== absolute) {
    throw new Error(relative + ": source must be a direct regular file");
  }
  return { absolute, stat };
}

export function readPublicIndex(root) {
  const rows = parseGitPaths(runGit(root, ["ls-files", "--stage", "-z"], { encoding: "buffer" }));
  const entries = new Map();
  for (const row of rows) {
    const record = /^(\d{6}) ([0-9a-f]{40}) 0\t(.+)$/u.exec(row);
    if (!record || !regularModes.has(record[1])) {
      throw new Error("public Git index contains a link, gitlink, unmerged entry, or invalid mode");
    }
    const [, mode, blob, relative] = record;
    if (entries.has(relative)) throw new Error("duplicate path in public Git index");
    entries.set(relative, { mode, blob });
  }
  requireSafeSourcePaths(entries.keys());
  return entries;
}

export function verifySourceFiles(root, entries, otherPaths = []) {
  // A checkout can see files that a clone of the staged tree would never get.
  if (otherPaths.length) throw new Error("untracked source files: stage the intended files or move unrelated files outside the checkout");
  requireSafeSourcePaths(entries.keys());
  for (const [relative, entry] of entries) {
    const { absolute, stat } = directSourceFile(root, relative);
    // Git carries the executable bit even on filesystems without POSIX modes.
    if (relative === "run" && entry.mode !== "100755") {
      throw new Error("run: root runtime entry must be executable in Git");
    }
    if (process.platform !== "win32") {
      const mode = (stat.mode & 0o100) ? "100755" : "100644";
      if (entry.mode !== mode) throw new Error(relative + ": worktree Git mode differs from index");
    }
    if (stat.size > 100 * 1024 * 1024) throw new Error(relative + ": public file exceeds 100 MiB");
    const bytes = readFileSync(absolute);
    const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
    if (blob !== entry.blob) throw new Error(relative + ": worktree content differs from Git index");
  }
}

function readCandidateManifest(root, manifestPath, digest) {
  const physical = realpathSync(manifestPath);
  const relative = path.relative(root, physical);
  if (
    physical !== manifestPath || !lstatSync(physical).isFile()
    || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
  ) throw new Error("reviewed candidate manifest must be a direct file outside the candidate");

  const bytes = readFileSync(physical);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) {
    throw new Error("reviewed candidate manifest SHA-256 does not match");
  }
  const source = utf8.decode(bytes);
  assertUniqueJsonObjectKeys(source);
  const expected = JSON.parse(source);
  if (
    expected?.schemaVersion !== 1 || expected.objectFormat !== "sha1"
    || !sha1Pattern.test(expected.tree) || !sha1Pattern.test(expected.commit)
    || !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(expected.ref)
    || typeof expected.rawCommit !== "string" || !Array.isArray(expected.files)
    || expected.files.length === 0
  ) throw new Error("invalid reviewed candidate manifest");

  const files = new Map();
  for (const entry of expected.files) {
    if (
      !Array.isArray(entry) || entry.length !== 3
      || typeof entry[0] !== "string" || !regularModes.has(entry[1])
      || !sha1Pattern.test(entry[2]) || files.has(entry[0])
    ) throw new Error("invalid reviewed candidate path, mode, or blob");
    const [relativePath, mode, blob] = entry;
    files.set(relativePath, { mode, blob });
  }
  requireSafeSourcePaths(files.keys());
  return { ...expected, files };
}

function verifyGitStorage(directory, { standalone }) {
  let count = 0;
  function visit(parent, depth) {
    if (depth > 8) throw new Error("Git metadata exceeds the depth bound");
    const handle = opendirSync(parent);
    try {
      for (let entry; (entry = handle.readSync()) !== null;) {
        if (++count > 131_072) throw new Error("Git metadata exceeds the entry bound");
        const absolute = path.join(parent, entry.name);
        const stat = lstatSync(absolute);
        if (realpathSync(absolute) !== absolute) {
          throw new Error("Git directory contains linked metadata");
        }
        if (stat.isDirectory()) {
          visit(absolute, depth + 1);
        } else if (!stat.isFile() || (standalone && stat.nlink !== 1)) {
          throw new Error("Git directory contains linked or special metadata");
        } else if (entry.name.endsWith(".promisor")) {
          throw new Error("Git directory contains a promisor pack");
        }
      }
    } finally {
      handle.closeSync();
    }
  }
  visit(directory, 0);
}

export function verifyPublicGitRepository(root, { standalone = false } = {}) {
  const gitDir = path.join(root, ".git");
  const objects = path.join(gitDir, "objects");
  for (const directory of [gitDir, objects, path.join(objects, "info"), path.join(objects, "pack")]) {
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
      throw new Error("public audit requires a direct standalone Git directory");
    }
  }
  const prohibited = ["shallow", "commondir", "info/grafts", "objects/info/alternates", "objects/info/http-alternates"];
  if (standalone) prohibited.push("worktrees", "config.worktree");
  for (const relative of prohibited) {
    if (lstatSync(path.join(gitDir, relative), { throwIfNoEntry: false })) {
      throw new Error("repository contains forbidden Git metadata: " + relative);
    }
  }
  verifyGitStorage(standalone ? gitDir : objects, { standalone });
  if (standalone) {
    const config = directSourceFile(gitDir, "config");
    const lines = readFileSync(config.absolute, "utf8").trim().split(/\r?\n/u);
    if (lines[0] !== "[core]" || lines.slice(1).some((line) =>
      !/^\s*(?:repositoryformatversion = 0|filemode = (?:true|false)|bare = false|logallrefupdates = true|ignorecase = (?:true|false)|precomposeunicode = (?:true|false)|symlinks = (?:true|false))$/u.test(line)
    )) throw new Error("candidate Git configuration is not standalone and local");
  }

  if (
    realpathSync(runGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()) !== gitDir
    || runGit(root, ["rev-parse", "--show-object-format"]).trim() !== "sha1"
    || runGit(root, ["rev-parse", "--is-shallow-repository"]).trim() !== "false"
  ) throw new Error("public audit requires a complete standalone SHA-1 repository");
  const config = runGit(root, ["config", "--local", "--null", "--list"]).split("\0");
  if (config.some((record) => /^(?:extensions\.partialclone|remote\..+\.(?:promisor|partialclonefilter))$/iu.test(record.split("\n", 1)[0]))) {
    throw new Error("public audit rejects partial clone configuration");
  }
  if (runGit(root, ["for-each-ref", "--format=%(refname)", "refs/replace"]).trim()) {
    throw new Error("public audit rejects replacement refs");
  }
}

const VALIDATION_OUTPUT_DIRECTORIES = new Set([
  ".cache/", ".toolchain/", "node_modules/",
  "adapters/codex-desktop/dist/", "adapters/codex-desktop/node_modules/",
  "apps/desktop/dist/", "apps/desktop/node_modules/",
  "packages/daemon/dist/", "packages/daemon/node_modules/",
  "packages/platform/node_modules/",
  "packages/shared/dist/", "packages/shared/node_modules/",
]);

const ALLOWED_TAURI_GENERATED_SCHEMAS = new Set([
  "acl-manifests.json",
  "capabilities.json",
  "desktop-schema.json",
  "macOS-schema.json",
]);

function verifyGeneratedTauriSchemasDir(root) {
  const genDir = path.join(root, "apps/desktop/src-tauri/gen");
  if (!lstatSync(genDir).isDirectory() || realpathSync(genDir) !== genDir) {
    throw new Error("candidate Tauri gen directory must be a direct directory");
  }
  const topEntries = readdirSync(genDir);
  if (topEntries.length !== 1 || topEntries[0] !== "schemas") {
    throw new Error("candidate Tauri gen directory contains unexpected entries");
  }
  const schemasDir = path.join(genDir, "schemas");
  if (!lstatSync(schemasDir).isDirectory() || realpathSync(schemasDir) !== schemasDir) {
    throw new Error("candidate Tauri schemas directory must be a direct directory");
  }
  for (const name of readdirSync(schemasDir)) {
    if (!ALLOWED_TAURI_GENERATED_SCHEMAS.has(name)) {
      throw new Error("candidate Tauri schemas directory contains an unexpected file");
    }
    const file = path.join(schemasDir, name);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("candidate Tauri schema entry must be a regular file");
    }
  }
}

export function verifyPublicCandidate(root, manifestPath, digest) {
  const expected = readCandidateManifest(root, manifestPath, digest);
  verifyPublicGitRepository(root, { standalone: true });

  const refs = runGit(root, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"]).trimEnd();
  if (
    refs !== expected.ref + " " + expected.commit
    || runGit(root, ["symbolic-ref", "HEAD"]).trim() !== expected.ref
  ) throw new Error("candidate ref set or HEAD differs from the reviewed ref");
  const raw = runGit(root, ["cat-file", "commit", expected.commit]);
  const [header] = raw.split("\n\n", 1);
  const [tree, author, committer, ...extraHeaders] = header.split("\n");
  const identity = /^(?:author|committer) [^<>\r\n]+ <[^<>\s]+> \d+ [+-]\d{4}$/u;
  if (
    raw !== expected.rawCommit || tree !== "tree " + expected.tree
    || !author?.startsWith("author ") || !identity.test(author)
    || !committer?.startsWith("committer ") || !identity.test(committer)
    || extraHeaders.length !== 0
  ) throw new Error("candidate must match its reviewed unsigned root commit");

  const treeRows = parseGitPaths(runGit(root, ["ls-tree", "-r", "-z", expected.tree], { encoding: "buffer" }));
  const expectedRows = [...expected.files].map(([relative, { mode, blob }]) =>
    mode + " blob " + blob + "\t" + relative
  );
  if (treeRows.length !== expectedRows.length || !treeRows.every((row, i) => row === expectedRows[i])) {
    throw new Error("candidate Git tree differs from reviewed paths, modes, or blobs");
  }

  const index = readPublicIndex(root);
  if (index.size !== expected.files.size) throw new Error("candidate index has extra or missing paths");
  for (const [relative, { mode, blob }] of expected.files) {
    if (index.get(relative)?.mode !== mode || index.get(relative)?.blob !== blob) {
      throw new Error(relative + ": candidate index differs from reviewed mode or blob");
    }
  }
  const others = parseGitPaths(runGit(root, [
    "ls-files", "--others", "--directory", "-z",
  ], { encoding: "buffer" }));
  for (const relative of others) {
    if (relative === "apps/desktop/src-tauri/gen/") {
      verifyGeneratedTauriSchemasDir(root);
      continue;
    }
    if (!VALIDATION_OUTPUT_DIRECTORIES.has(relative)) {
      throw new Error("candidate worktree contains an unreviewed path");
    }
    const absolute = path.join(root, relative.slice(0, -1));
    if (!lstatSync(absolute).isDirectory() || realpathSync(absolute) !== absolute) {
      throw new Error("candidate validation output must be one direct directory");
    }
  }
  verifySourceFiles(root, index);

  runGit(root, ["fsck", "--strict", "--no-reflogs"]);
  const stored = runGit(root, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"])
    .trim().split("\n").sort();
  const reachable = runGit(root, ["rev-list", "--objects", "--no-object-names", expected.commit])
    .trim().split("\n").sort();
  if (stored.length !== reachable.length || !stored.every((blob, i) => blob === reachable[i])) {
    throw new Error("candidate contains Git objects outside the reviewed root history");
  }
  return { commit: expected.commit, tree: expected.tree, ref: expected.ref, files: index.size };
}
