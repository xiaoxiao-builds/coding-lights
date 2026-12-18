#!/usr/bin/env node

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

const SKIP_DIRS = new Set([
  ".git",
  ".cache",
  ".pnpm-store",
  ".toolchain",
  "node_modules",
  "dist",
  "dist-demo",
  "target",
  "tmp",
  "packages/data",
  "docs/source_material",
]);

const WIDTH_LIMITS = new Map([
  ["README.md", 8000],
  ["ARCHITECTURE.md", 12000],
]);

function displayWidth(text) {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    width += code >= 0x1100 ? 2 : 1;
  }
  return width;
}

function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/gu, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/gu, "-");
}

function collectMarkdownFiles(dir, root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_DIRS.has(rel) || rel.startsWith(".toolchain")) continue;
      collectMarkdownFiles(full, root, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(rel);
    }
  }
  return out;
}

function extractAnchors(text) {
  const slugs = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*$/u);
    if (!match) continue;
    const base = githubSlug(match[1]);
    const count = counts.get(base) ?? 0;
    slugs.add(count === 0 ? base : `${base}-${count}`);
    counts.set(base, count + 1);
  }
  return { slugs, unclosedFence: inFence };
}

function checkArchitectureModules(root, text, errors) {
  const lines = text.split(/\r?\n/u);
  let inFence = false;
  let pathCol = -1;
  let moduleCol = -1;
  let totalRows = 0;
  const seenModules = new Set();
  const seenPaths = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (/^(?:```|~~~)/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line.startsWith("|")) {
      pathCol = -1;
      moduleCol = -1;
      continue;
    }
    const cells = line.slice(1, line.endsWith("|") ? -1 : undefined).split("|").map(c => c.trim());
    if (pathCol === -1) {
      const next = (lines[i + 1] ?? "").trim();
      if (next.startsWith("|") && /^[\s|:-]+$/u.test(next)) {
        const idx = cells.findIndex(c => c === "实现路径" || c.toLowerCase() === "implementation path");
        if (idx >= 0) {
          pathCol = idx;
          moduleCol = cells.findIndex(c => c === "模块" || c.toLowerCase() === "module");
          i += 1;
        }
      }
      continue;
    }
    const rawPath = (cells[pathCol] ?? "").replace(/^`|`$/gu, "").trim();
    const moduleName = moduleCol >= 0 ? (cells[moduleCol] ?? "").trim() : "";
    if (!rawPath) continue;
    totalRows += 1;
    if (moduleName) {
      const key = moduleName.toLowerCase();
      if (seenModules.has(key)) errors.push(`ARCHITECTURE.md:${i + 1}: duplicate module name "${moduleName}"`);
      seenModules.add(key);
    }
    if (seenPaths.has(rawPath)) errors.push(`ARCHITECTURE.md:${i + 1}: duplicate module path "${rawPath}"`);
    seenPaths.add(rawPath);
    const resolved = path.resolve(root, rawPath);
    const relativeCheck = path.relative(root, resolved);
    if (relativeCheck.startsWith("..") || path.isAbsolute(relativeCheck) || !existsSync(resolved)) {
      errors.push(`ARCHITECTURE.md:${i + 1}: module path does not exist: ${rawPath}`);
    } else if (lstatSync(resolved).isSymbolicLink()) {
      errors.push(`ARCHITECTURE.md:${i + 1}: module path must not be a symlink: ${rawPath}`);
    }
  }
  if (totalRows === 0) {
    errors.push("ARCHITECTURE.md: missing module table with 实现路径 / implementation path column");
  }
}

export function checkDocs(root = ROOT) {
  const errors = [];
  for (const required of REQUIRED_PUBLIC_DOCS) {
    const abs = path.join(root, required);
    if (!existsSync(abs) || lstatSync(abs).isSymbolicLink()) {
      errors.push(`${required}: required public document is missing`);
    }
  }

  const markdownFiles = collectMarkdownFiles(root, root).sort();
  const contents = new Map();
  const anchorsByFile = new Map();

  for (const rel of markdownFiles) {
    const text = readFileSync(path.join(root, rel), "utf8");
    contents.set(rel, text);
    const { slugs, unclosedFence } = extractAnchors(text);
    anchorsByFile.set(rel, slugs);

    if (unclosedFence) errors.push(`${rel}: unclosed fenced code block`);
    if (/^(?:<<<<<<< |=======|>>>>>>> )/mu.test(text)) errors.push(`${rel}: contains Git merge conflict markers`);
    if (/\{\{[A-Z][A-Z0-9_]*\}\}|\bnot_defined_yet\b/u.test(text)) {
      errors.push(`${rel}: contains unresolved template placeholder`);
    }
    const maxWidth = WIDTH_LIMITS.get(rel);
    if (maxWidth && displayWidth(text) > maxWidth) {
      errors.push(`${rel}: exceeds concise width budget (${displayWidth(text)} > ${maxWidth})`);
    }
  }

  if (contents.has("ARCHITECTURE.md")) {
    checkArchitectureModules(root, contents.get("ARCHITECTURE.md"), errors);
  }

  for (const [rel, text] of contents) {
    const stripped = text.replace(/```[\s\S]*?```/gu, "");
    for (const match of stripped.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      const raw = match[1].trim();
      if (!raw || /^(?:https?:|mailto:|file:|#)/iu.test(raw)) {
        if (raw.startsWith("#")) {
          const frag = raw.slice(1);
          if (!anchorsByFile.get(rel)?.has(frag)) {
            errors.push(`${rel}: broken local anchor ${raw}`);
          }
        }
        continue;
      }
      const [target, frag = ""] = raw.split("#");
      const resolved = path.resolve(root, path.dirname(rel), target);
      const norm = path.relative(root, resolved).split(path.sep).join("/");
      if (norm.startsWith("..") || path.isAbsolute(norm) || !existsSync(resolved)) {
        errors.push(`${rel}: broken relative link (${raw})`);
      } else if (frag && anchorsByFile.has(norm) && !anchorsByFile.get(norm).has(frag)) {
        errors.push(`${rel}: broken anchor #${frag} in ${norm}`);
      }
    }
  }

  return { checkedFiles: markdownFiles.length, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checkedFiles, errors } = checkDocs(ROOT);
  if (errors.length > 0) {
    console.error(`Coding Lights docs check FAILED (${errors.length} error(s)):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(`Coding Lights docs check PASSED (${checkedFiles} markdown files).`);
}
