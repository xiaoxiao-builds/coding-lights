import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PROJECT_ID_DOMAIN,
  canonicalProjectPath,
  projectIdFromPath,
  resolveProjectIdentity,
} from "../src/shared/project-identity.mjs";

const fixturePath = fileURLToPath(new URL("../fixtures/project-identity.json", import.meta.url));
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

test("project identity is a read-only current-path transform with no storage path", () => {
  const source = fs.readFileSync(
    fileURLToPath(new URL("../src/shared/project-identity.mjs", import.meta.url)),
    "utf8",
  );
  for (const forbidden of [
    "writeFile",
    "appendFile",
    "createWriteStream",
    "localStorage",
    "indexedDB",
    "sqlite",
    "history",
  ]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
});

test("shared project identity vectors lock path normalization and 128-bit hashes", () => {
  assert.equal(fixture.schema_version, 1);
  assert.equal(fixture.domain, PROJECT_ID_DOMAIN);
  for (const vector of fixture.vectors) {
    const platform = vector.platform === "windows" ? "win32" : "darwin";
    const options = { platform, nativePlatform: "fixture" };
    assert.equal(
      canonicalProjectPath(vector.input, options),
      vector.canonical_path,
      `${vector.name} canonical path`,
    );
    assert.equal(
      projectIdFromPath(vector.input, options),
      vector.project_id,
      `${vector.name} project id`,
    );
    assert.match(vector.project_id, /^project-[0-9a-f]{32}$/u);
  }
});

test("physical real paths make symlink aliases one project without retaining history", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-identity-")));
  const physical = path.join(root, "physical", "same-name");
  const alias = path.join(root, "alias");
  fs.mkdirSync(physical, { recursive: true });
  fs.symlinkSync(physical, alias);
  try {
    const physicalIdentity = resolveProjectIdentity(physical);
    const aliasIdentity = resolveProjectIdentity(alias);
    assert.ok(physicalIdentity);
    assert.ok(aliasIdentity);
    assert.equal(aliasIdentity.projectPath, physical);
    assert.equal(aliasIdentity.projectId, physicalIdentity.projectId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("same basenames in different canonical paths never share a default project id", () => {
  const first = resolveProjectIdentity("/Users/fixture/company/demo", {
    platform: "darwin",
    nativePlatform: "fixture",
  });
  const second = resolveProjectIdentity("/Users/fixture/personal/demo", {
    platform: "darwin",
    nativePlatform: "fixture",
  });
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.projectName, "demo");
  assert.equal(second.projectName, "demo");
  assert.notEqual(first.projectId, second.projectId);
});

test("documented project config example resolves through the production identity override", () => {
  const example = fileURLToPath(new URL("../../../examples/project-config/", import.meta.url));
  const config = JSON.parse(fs.readFileSync(path.join(example, ".coding-light.json"), "utf8"));
  assert.deepEqual(Object.keys(config).sort(), ["project_id", "project_name"]);
  const identity = resolveProjectIdentity(example);
  assert.ok(identity);
  assert.equal(identity.projectId, config.project_id);
  assert.equal(identity.projectName, config.project_name);
  assert.equal(identity.explicitProjectId, true);
});

test("explicit bounded .coding-light.json project id remains the structured override", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-identity-")));
  const project = path.join(root, "demo");
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, ".coding-light.json"),
    `${JSON.stringify({ project_id: "stable-id", project_name: "Stable Name" })}\n`,
  );
  try {
    const identity = resolveProjectIdentity(project);
    assert.ok(identity);
    assert.equal(identity.projectId, "stable-id");
    assert.equal(identity.projectName, "Stable Name");
    assert.equal(identity.explicitProjectId, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("linked git worktrees resolve to main repository identity with two-way anti-spoofing checks", () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-worktree-")));
  const mainRepo = path.join(root, "projects", "demo_repo");
  const gitWtMeta = path.join(mainRepo, ".git", "worktrees", "english_slug");
  const worktree = path.join(root, "external", "worktrees", "demo_repo", "english_slug");
  const relMeta = path.join(mainRepo, ".git", "worktrees", "rel_slug");
  const relWorktree = path.join(root, "projects", "rel_slug");
  const forged = path.join(root, "external", "attacker");
  const subMeta = path.join(mainRepo, ".git", "modules", "sub");
  const subDir = path.join(mainRepo, "sub");
  const bareMeta = path.join(root, "bare.git", "worktrees", "wt");
  const bareWt = path.join(root, "bare_checkout");
  const symWt = path.join(root, "external", "sym_wt");
  const symMeta = path.join(mainRepo, ".git", "worktrees", "sym_wt");
  const realPointer = path.join(root, "external", "real_dot_git");

  for (const dir of [gitWtMeta, worktree, relMeta, relWorktree, forged, subMeta, subDir, bareMeta, bareWt, symWt, symMeta]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${gitWtMeta}\n`);
  fs.writeFileSync(path.join(gitWtMeta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(gitWtMeta, "gitdir"), `${path.join(worktree, ".git")}\n`);

  fs.writeFileSync(path.join(relWorktree, ".git"), "gitdir: ../demo_repo/.git/worktrees/rel_slug\n");
  fs.writeFileSync(path.join(relMeta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(relMeta, "gitdir"), "../../../../rel_slug/.git\n");

  fs.writeFileSync(path.join(forged, ".git"), `gitdir: ${gitWtMeta}\n`);
  fs.writeFileSync(path.join(subDir, ".git"), `gitdir: ${subMeta}\n`);

  fs.writeFileSync(path.join(bareWt, ".git"), `gitdir: ${bareMeta}\n`);
  fs.writeFileSync(path.join(bareMeta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(bareMeta, "gitdir"), `${path.join(bareWt, ".git")}\n`);

  fs.writeFileSync(realPointer, `gitdir: ${symMeta}\n`);
  fs.symlinkSync(realPointer, path.join(symWt, ".git"));
  fs.writeFileSync(path.join(symMeta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(symMeta, "gitdir"), `${path.join(symWt, ".git")}\n`);

  try {
    const mainId = resolveProjectIdentity(mainRepo);
    const wtId = resolveProjectIdentity(worktree);
    const relId = resolveProjectIdentity(relWorktree);
    assert.ok(mainId && wtId && relId);
    assert.equal(wtId.projectId, mainId.projectId);
    assert.equal(wtId.projectName, "demo_repo");
    assert.equal(wtId.projectPath, mainRepo);
    assert.equal(relId.projectId, mainId.projectId);
    assert.equal(relId.projectName, "demo_repo");

    // Main repo `.coding-light.json` override applies to linked worktrees.
    fs.writeFileSync(
      path.join(mainRepo, ".coding-light.json"),
      JSON.stringify({ project_id: "demo-override", project_name: "Demo Override" }),
    );
    const overridden = resolveProjectIdentity(worktree);
    assert.equal(overridden?.projectId, "demo-override");
    assert.equal(overridden?.projectName, "Demo Override");
    fs.rmSync(path.join(mainRepo, ".coding-light.json"));

    // One-way spoofed `.git`, submodules, bare repo worktrees, and symlinked `.git` stay isolated.
    assert.equal(resolveProjectIdentity(forged)?.projectName, "attacker");
    assert.notEqual(resolveProjectIdentity(forged)?.projectId, mainId.projectId);
    assert.equal(resolveProjectIdentity(subDir)?.projectName, "sub");
    assert.notEqual(resolveProjectIdentity(subDir)?.projectId, mainId.projectId);
    assert.equal(resolveProjectIdentity(bareWt)?.projectName, "bare_checkout");
    assert.equal(resolveProjectIdentity(symWt)?.projectName, "sym_wt");
    assert.notEqual(resolveProjectIdentity(symWt)?.projectId, mainId.projectId);

    // Symlinked `.git/worktrees` directory redirecting outside the repo must be rejected.
    const linkedMain = path.join(root, "projects", "linked_main");
    const linkedDotGit = path.join(linkedMain, ".git");
    const outsideWorktrees = path.join(root, "external", "outside_worktrees");
    const outsideMeta = path.join(outsideWorktrees, "hijack");
    const hijackWt = path.join(root, "external", "hijack_wt");
    for (const dir of [linkedDotGit, outsideMeta, hijackWt]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(outsideWorktrees, path.join(linkedDotGit, "worktrees"));
    fs.writeFileSync(path.join(hijackWt, ".git"), `gitdir: ${outsideMeta}\n`);
    fs.writeFileSync(path.join(outsideMeta, "commondir"), `${linkedDotGit}\n`);
    fs.writeFileSync(path.join(outsideMeta, "gitdir"), `${path.join(hijackWt, ".git")}\n`);
    assert.equal(resolveProjectIdentity(hijackWt)?.projectName, "hijack_wt");
    assert.notEqual(resolveProjectIdentity(hijackWt)?.projectPath, linkedMain);

    // Sibling symlink `.git/worktrees/sibling_alias -> .git/worktrees/english_slug` (including trailing `/` or `/.`) must be rejected.
    const siblingAlias = path.join(mainRepo, ".git", "worktrees", "sibling_alias");
    const siblingWt = path.join(root, "external", "sibling_wt");
    fs.mkdirSync(siblingWt, { recursive: true });
    fs.symlinkSync(gitWtMeta, siblingAlias);
    fs.writeFileSync(path.join(gitWtMeta, "gitdir"), `${path.join(siblingWt, ".git")}\n`);
    for (const suffix of ["", "/", "/."]) {
      fs.writeFileSync(path.join(siblingWt, ".git"), `gitdir: ${siblingAlias}${suffix}\n`);
      assert.equal(resolveProjectIdentity(siblingWt)?.projectName, "sibling_wt");
      assert.notEqual(resolveProjectIdentity(siblingWt)?.projectId, mainId.projectId);
    }
    fs.writeFileSync(path.join(gitWtMeta, "gitdir"), `${path.join(worktree, ".git")}\n`);
    fs.rmSync(siblingAlias);

    // Pre-resolved physical NFD path must not re-run realpathSync on its NFC form (which could hit a different symlink).
    const nfdPhysical = "/synthetic/cafe\u0301/repo";
    const nfcTarget = "/synthetic/caf\u00e9/repo";
    const realpathCalls = [];
    const nfdResolved = resolveProjectIdentity(nfdPhysical, {
      platform: "darwin",
      nativePlatform: "darwin",
      realpathSync(candidate) {
        realpathCalls.push(candidate);
        if (candidate === nfdPhysical) return nfdPhysical;
        if (candidate === nfcTarget) return "/synthetic/other-repo";
        throw new Error("ENOENT");
      },
      lstatSync(candidate) {
        if (candidate === nfdPhysical) return { isDirectory: () => true, isSymbolicLink: () => false };
        throw new Error("ENOENT");
      },
      readFileSync() { throw new Error("ENOENT"); },
    });
    assert.equal(nfdResolved?.projectPath, nfcTarget);
    assert.equal(nfdResolved?.projectId, projectIdFromPath(nfcTarget, { platform: "darwin", nativePlatform: "fixture" }));
    assert.equal(realpathCalls.includes(nfcTarget), false);

    // Missing directory keeps its raw lexical path without reading a different NFC sibling's config.
    const missingNfd = "/synthetic/missing/cafe\u0301";
    const missingNfc = "/synthetic/missing/caf\u00e9";
    const missingReads = [];
    const missingResolved = resolveProjectIdentity(missingNfd, {
      platform: "darwin",
      nativePlatform: "darwin",
      realpathSync() { throw new Error("ENOENT"); },
      lstatSync(candidate) {
        missingReads.push(candidate);
        if (candidate === `${missingNfc}/.coding-light.json`) {
          return { isFile: () => true, isSymbolicLink: () => false, size: 64, nlink: 1 };
        }
        throw new Error("ENOENT");
      },
      readFileSync() { return '{"project_id":"wrong-nfc-sibling"}'; },
    });
    assert.equal(missingResolved?.projectPath, missingNfc);
    assert.equal(missingResolved?.explicitProjectId, false);
    assert.equal(missingReads.includes(`${missingNfc}/.coding-light.json`), false);

    // UNC gitdir targets are rejected and `allowDirectory` blocks metadata reads outside allowed roots.
    const uncWt = path.join(root, "external", "unc_wt");
    fs.mkdirSync(uncWt, { recursive: true });
    fs.writeFileSync(path.join(uncWt, ".git"), "gitdir: //server.invalid/share/.git/worktrees/wt\n");
    assert.equal(resolveProjectIdentity(uncWt)?.projectName, "unc_wt");
    const restricted = resolveProjectIdentity(worktree, { allowDirectory: () => false });
    assert.equal(restricted?.projectName, "english_slug");
    assert.notEqual(restricted?.projectId, mainId.projectId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
