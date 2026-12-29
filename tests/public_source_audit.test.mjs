import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PRIVATE_DEV_ONLY_PATHS,
  isForbiddenPublicPath,
  isPrivateDevOnlyPath,
  listPublicHistoryPaths,
  scanHistoricalForbiddenPaths,
  scanHistoricalPersonalPathMatches,
  scanPersonalPaths,
  scanPrivateDevOnlyPaths,
  scanRuntimeExample,
  scanSecrets,
  scanWorkflowSecurity,
} from "../scripts/public_source_audit.mjs";
import { verifyPublicCandidate } from "../scripts/public_candidate.mjs";

test("private dev control-plane files are rejected in public release candidates", () => {
  for (const file of PRIVATE_DEV_ONLY_PATHS) {
    assert.equal(isPrivateDevOnlyPath(file), true, file);
  }
  assert.equal(isPrivateDevOnlyPath("memory/anything.md"), true);
  assert.equal(isPrivateDevOnlyPath(".claude/local.json"), true);
  assert.equal(isPrivateDevOnlyPath(".codex/hooks.json"), true);
  assert.equal(isPrivateDevOnlyPath(".agents/notes.md"), true);
  assert.equal(isPrivateDevOnlyPath("docs/planning/NEXT_CHANGE.md"), true);
  assert.equal(isPrivateDevOnlyPath("packages/foo/.aiignore"), true);
  assert.equal(isPrivateDevOnlyPath("packages/foo/AGENTS.md"), true);
  assert.equal(isPrivateDevOnlyPath("packages/foo/AGENTS.override.md"), true);
  assert.equal(isPrivateDevOnlyPath("packages/foo/CLAUDE.md"), true);
  assert.equal(isPrivateDevOnlyPath("packages/foo/.claude/settings.json"), true);
  assert.equal(isPrivateDevOnlyPath("check_core_docs.py"), true);
  assert.equal(isPrivateDevOnlyPath("config/governance.json"), true);
  assert.equal(isPrivateDevOnlyPath("README.md"), false);
  assert.equal(isPrivateDevOnlyPath("ARCHITECTURE.md"), false);

  const problems = [];
  scanPrivateDevOnlyPaths(["README.md", "AGENTS.md", "PRD.md", "memory/ACTIVE_CONTEXT.md"], problems);
  assert.equal(problems.length, 3);
});

test("forbidden public paths are caught in current and historical trees", () => {
  for (const forbidden of [
    "docs/source_material/raw.docx",
    "config/runtime.local.json",
    "config/break-settings.json",
    "packages/data/state.db",
    ".env.local",
    "CodingLights.dmg",
    "random-screenshot.png",
  ]) {
    assert.equal(isForbiddenPublicPath(forbidden), true, forbidden);
  }
  for (const allowed of [
    "docs/source_material/README.md",
    "assets/logo.png",
    "docs/assets/preview.png",
    "apps/desktop/src-tauri/icons/32x32.png",
    "README.md",
  ]) {
    assert.equal(isForbiddenPublicPath(allowed), false, allowed);
  }

  const historyProblems = [];
  scanHistoricalForbiddenPaths(["packages/data/tasks.db", "apps/desktop/src-tauri/icons/tray-green.png"], historyProblems);
  assert.equal(historyProblems.length, 1);
});

test("personal absolute paths and secret patterns are caught while placeholder users pass", () => {
  const problems = [];
  const samplePersonal = ["/", "Users", "/alice/secret"].join("");
  const samplePlaceholder = ["/", "Users", "/example/work"].join("");
  scanPersonalPaths("demo.ts", `const a = "${samplePlaceholder}"; const b = "${samplePersonal}";`, problems);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /alice/u);

  const histProblems = [];
  const sampleWinPersonal = ["C:", "Users", "alice", "repo", ""].join("\\");
  scanHistoricalPersonalPathMatches([`${samplePlaceholder}/`, sampleWinPersonal], histProblems);
  assert.equal(histProblems.length, 1);

  const secretProblems = [];
  const samplePem = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
  scanSecrets("a.txt", `${samplePem}\n${"gh"}p_${"A".repeat(24)}`, secretProblems);
  assert.equal(secretProblems.length, 2);
});

test("runtime.example.json must keep all sensitive optional capabilities off", () => {
  const safe = JSON.stringify({
    schemaVersion: 1,
    antigravity: { hookAccessEnabled: false, conversationMetadataAccessEnabled: false, cliStatusLineQuotaAccessEnabled: false },
    codex: { sessionAccessEnabled: false, quotaNetworkAccessEnabled: false, conversationMetadataAccessEnabled: false },
    claude: { conversationMetadataAccessEnabled: false, statusLineQuotaAccessEnabled: false },
    grokBuild: { conversationMetadataAccessEnabled: false },
  });
  const okProblems = [];
  scanRuntimeExample("config/runtime.example.json", safe, okProblems);
  assert.equal(okProblems.length, 0);

  const unsafe = safe.replace('"sessionAccessEnabled":false', '"sessionAccessEnabled":true');
  const badProblems = [];
  scanRuntimeExample("config/runtime.example.json", unsafe, badProblems);
  assert.equal(badProblems.length, 1);

  const withBreak = JSON.stringify({ ...JSON.parse(safe), break: { danceEnabled: false } });
  const breakProblems = [];
  scanRuntimeExample("config/runtime.example.json", withBreak, breakProblems);
  assert.equal(breakProblems.length, 1);

  const parsedSafe = JSON.parse(safe);
  parsedSafe.codex.unexpectedField = false;
  const nestedProblems = [];
  scanRuntimeExample("config/runtime.example.json", JSON.stringify(parsedSafe), nestedProblems);
  assert.equal(nestedProblems.length, 1);
});

test("workflow security enforces read-only permissions, no pull_request_target, and SHA-pinned actions", () => {
  const good = [
    "on:",
    "  push:",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  build:",
    "    steps:",
    "      - uses: actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5 # v4",
    "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4",
  ].join("\n");
  const goodProblems = [];
  scanWorkflowSecurity(".github/workflows/ci.yml", good, goodProblems);
  assert.equal(goodProblems.length, 0);

  const bad = [
    "on:",
    "  pull_request_target:",
    "permissions:",
    "  contents: write",
    "jobs:",
    "  build:",
    "    steps:",
    "      - uses: actions/checkout@v4",
  ].join("\n");
  const badProblems = [];
  scanWorkflowSecurity(".github/workflows/ci.yml", bad, badProblems);
  assert.equal(badProblems.length, 3);
});

test("verifyPublicCandidate validates a clean single-commit export against an external reviewed manifest", (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cl-candidate-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo);
  const git = (args) => execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  git(["init", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Coding Lights\n");
  git(["add", "README.md"]);
  git(["commit", "--no-gpg-sign", "-m", "initial public export"]);

  const commit = git(["rev-parse", "HEAD"]).trim();
  const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
  const rawCommit = git(["cat-file", "commit", commit]);
  const blob = git(["rev-parse", "HEAD:README.md"]).trim();
  const manifestPath = path.join(base, "manifest.json");
  const manifest = JSON.stringify({
    schemaVersion: 1,
    objectFormat: "sha1",
    ref: "refs/heads/main",
    commit,
    tree,
    rawCommit,
    files: [["README.md", "100644", blob]],
  });
  fs.writeFileSync(manifestPath, manifest);
  const digest = createHash("sha256").update(manifest).digest("hex");

  const verified = verifyPublicCandidate(repo, manifestPath, digest);
  assert.equal(verified.commit, commit);
  assert.equal(verified.files, 1);

  assert.throws(() => verifyPublicCandidate(repo, manifestPath, "0".repeat(64)), /SHA-256/u);
});

test("listPublicHistoryPaths excludes static gh-pages site assets while still auditing source branches", (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "cl-ghpages-audit-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const git = (args) => execFileSync("git", ["-C", base, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  git(["init", "-b", "main"]);
  fs.writeFileSync(path.join(base, "README.md"), "# Coding Lights\n");
  git(["add", "README.md"]);
  git(["commit", "--no-gpg-sign", "-m", "main commit"]);

  // Add an orphan gh-pages branch with root PNG site assets
  git(["checkout", "--orphan", "gh-pages"]);
  git(["rm", "-rf", "."]);
  fs.writeFileSync(path.join(base, "favicon.png"), "png");
  fs.writeFileSync(path.join(base, "share-en.png"), "png");
  git(["add", "favicon.png", "share-en.png"]);
  git(["commit", "--no-gpg-sign", "-m", "publish static pages"]);

  // Add another source branch with a forbidden file to prove non-gh-pages refs remain audited
  git(["checkout", "main"]);
  git(["checkout", "-b", "feature-leak"]);
  fs.writeFileSync(path.join(base, "random-screenshot.png"), "png");
  git(["add", "random-screenshot.png"]);
  git(["commit", "--no-gpg-sign", "-m", "accidental screenshot"]);
  git(["checkout", "main"]);

  const paths = listPublicHistoryPaths(base);
  assert.equal(paths.includes("favicon.png"), false);
  assert.equal(paths.includes("share-en.png"), false);
  assert.equal(paths.includes("random-screenshot.png"), true);
});
