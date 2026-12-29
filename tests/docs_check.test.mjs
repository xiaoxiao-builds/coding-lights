import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDocs } from "../scripts/docs-check.mjs";

const REQUIRED_PUBLIC_DOCS = [
  "README.md",
  "ARCHITECTURE.md",
  "PRIVACY.md",
  "CONTRIBUTING.md",
  "SUPPORT.md",
  "SECURITY.md",
  "LICENSE",
  "NOTICE",
  "TRADEMARKS.md",
  "ASSET_LICENSES.md",
  "THIRD_PARTY_NOTICES.md",
  "LICENSES/CC-BY-4.0.txt",
  "LICENSES/CODING-LIGHTS-BRAND-ASSETS.md",
  "docs/CONNECT.md",
  "docs/HARDWARE.md",
  "docs/windows/README.md",
  "packaging/macos/README.md",
];

function makeRepo(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-docs-check-"));
  for (const rel of REQUIRED_PUBLIC_DOCS) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, rel.endsWith(".md") ? `# ${path.basename(rel)}\n` : "ok\n", "utf8");
  }
  for (const [rel, content] of Object.entries(overrides)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return root;
}

test("docs-check allows ARCHITECTURE.md without a module table and without width caps", () => {
  const root = makeRepo({
    "ARCHITECTURE.md": [
      "# Architecture",
      "",
      "System boundaries without a mandatory module table.",
      "",
      "- See [Connect](docs/CONNECT.md).",
      `- ${"Long prose ".repeat(1500)}`,
    ].join("\n"),
  });
  try {
    const result = checkDocs(root);
    assert.deepEqual(result.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("docs-check checks nested-list relative links while skipping indented code blocks", () => {
  const root = makeRepo({
    "README.md": [
      "# Readme",
      "",
      "- Top item",
      "    - Nested broken [link](docs/MISSING.md)",
      "",
      "    [code-only](docs/DOES_NOT_EXIST.md)",
    ].join("\n"),
  });
  try {
    const result = checkDocs(root);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /README\.md:4: broken relative link \(docs\/MISSING\.md\)/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("docs-check validates optional ARCHITECTURE.md path tables and allows planned path cells", () => {
  const root = makeRepo({
    "packages/core/index.js": "export {};\n",
    "ARCHITECTURE.md": [
      "# Architecture",
      "",
      "| Module | Implementation path | Responsibility |",
      "| --- | --- | --- |",
      "| Core | `packages/core` | Exists |",
      "| Future | `" + "not_" + "implemented_yet` | Planned |",
      "| Broken | `packages/missing` | Missing |",
      "",
      "| Route | Path | Note |",
      "| --- | --- | --- |",
      "| API | `/health` | Narrow PATH_HEADERS must not treat generic Path column as file path |",
    ].join("\n"),
  });
  try {
    const result = checkDocs(root);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /ARCHITECTURE\.md:7: module path does not exist or escapes repository: packages\/missing/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("docs-check rejects escaping symlinks in relative links and rejects non-path planned placeholders", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-docs-outside-"));
  const outsideFile = path.join(outside, "secret.md");
  fs.writeFileSync(outsideFile, "# outside\n", "utf8");
  const root = makeRepo({
    "README.md": [
      "# Readme",
      "",
      "- Escape [link](docs/escape.md)",
      `- Stray ${"not_" + "implemented_yet"} marker`,
    ].join("\n"),
  });
  fs.symlinkSync(outsideFile, path.join(root, "docs/escape.md"));
  try {
    const result = checkDocs(root);
    assert.equal(result.errors.length, 2);
    assert.match(result.errors[0], /README\.md:4: contains unresolved placeholder/u);
    assert.match(result.errors[1], /README\.md:3: broken relative link \(docs\/escape\.md\)/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
