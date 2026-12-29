#!/usr/bin/env node

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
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

const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/u;
const INLINE_LINK_RE = /!?\[[^\]]*\]\(\s*(<[^>]+>|[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(?:\s+["'][^"']*["'])?\s*\)/gu;
const REF_LINK_RE = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)/u;
const TOKEN_RE = new RegExp("\\{\\{" + "[A-Z][A-Z0-9_]*" + "\\}\\}", "u");
const PENDING_MARK = "not_" + "defined_yet";
const PLANNED_MARK = "not_" + "implemented_yet";
const CONFLICT_RE = new RegExp("^(?:" + "<".repeat(7) + "(?: |$)|" + ">".repeat(7) + "(?: |$))", "mu");
const PATH_HEADERS = new Set(["实现路径", "module path", "implementation path"]);
const MODULE_HEADERS = new Set(["模块", "module"]);
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/u;
const EXTERNAL_SCHEMES = ["http://", "https://", "mailto:", "tel:", "data:", "javascript:", "file:"];

function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/gu, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/gu, "-");
}

function isSafeWithin(root, candidate) {
  try {
    const resolvedRoot = realpathSync(root);
    const rel = path.relative(root, candidate);
    if (rel === "") return true;
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    let cur = root;
    for (const part of rel.split(path.sep)) {
      cur = path.join(cur, part);
      if (lstatSync(cur).isSymbolicLink()) return false;
    }
    const resolved = realpathSync(candidate);
    return resolved === resolvedRoot || resolved.startsWith(resolvedRoot + path.sep);
  } catch {
    return false;
  }
}

function stripFences(text) {
  const prose = [];
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLine = null;
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = FENCE_RE.exec(line);
    if (fenceLine === null) {
      if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
        fenceChar = match[1][0];
        fenceLen = match[1].length;
        fenceLine = i + 1;
      } else {
        prose.push([i + 1, line]);
      }
    } else if (match && match[1][0] === fenceChar && match[1].length >= fenceLen && !match[2].trim()) {
      fenceLine = null;
    }
  }
  return { prose, unclosed: fenceLine };
}

function stripInlineCode(line) {
  return line.replace(/(`+)[^`]*?\1/gu, "");
}

function splitTableRow(rawRow) {
  let trimmed = rawRow.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split(/(?<!\\)\|/u).map((cell) => cell.trim());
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

function extractAnchors(prose) {
  const slugs = new Set();
  const counts = new Map();
  for (const [, line] of prose) {
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*$/u);
    if (!match) continue;
    const base = githubSlug(match[1]);
    const count = counts.get(base) ?? 0;
    slugs.add(count === 0 ? base : `${base}-${count}`);
    counts.set(base, count + 1);
  }
  return slugs;
}

function iterArchitectureModuleRows(prose) {
  const results = [];
  for (let i = 0; i + 1 < prose.length; ) {
    const header = prose[i][1].trim();
    const sep = prose[i + 1][1].trim();
    if (header && sep && header.includes("|") && sep.includes("|") && /^[\s|:-]+$/u.test(sep) && sep.includes("-")) {
      const headers = splitTableRow(header).map((cell) => cell.toLowerCase());
      const pathCol = headers.findIndex((name) => PATH_HEADERS.has(name));
      const moduleCol = headers.findIndex((name) => MODULE_HEADERS.has(name));
      i += 2;
      while (i < prose.length) {
        const [lineno, rowRaw] = prose[i];
        const row = rowRaw.trim();
        if (!row || !row.includes("|")) break;
        i += 1;
        if (pathCol !== -1) {
          results.push([lineno, splitTableRow(row), pathCol, moduleCol]);
        }
      }
      continue;
    }
    i += 1;
  }
  return results;
}

function lineWithoutPlannedCell(raw, plannedCol) {
  const cells = splitTableRow(raw);
  if (plannedCol < cells.length && cells[plannedCol].replace(/^[` ]+|[` ]+$/gu, "").trim() === PLANNED_MARK) {
    cells[plannedCol] = "";
    return cells.join(" | ");
  }
  return raw;
}

function checkArchitectureModules(root, prose, errors) {
  const seenModules = new Set();
  const seenPaths = new Set();

  for (const [lineno, cells, pathCol, moduleCol] of iterArchitectureModuleRows(prose)) {
    if (pathCol >= cells.length) {
      errors.push(`ARCHITECTURE.md:${lineno}: module row is missing the path column`);
      continue;
    }
    const rawCell = cells[pathCol].replace(/^[` ]+|[` ]+$/gu, "").trim();
    if (!rawCell) {
      errors.push(`ARCHITECTURE.md:${lineno}: module row has an empty path`);
      continue;
    }
    if (rawCell === PLANNED_MARK || rawCell === PENDING_MARK) continue;

    let rawPath = rawCell;
    const linkMatch = /^!?\[[^\]]*\]\(\s*(<[^>]+>|[^()\s]+(?:\([^()\s]*\)[^()\s]*)*)(?:\s+["'][^"']*["'])?\s*\)$/u.exec(rawCell);
    if (linkMatch) {
      let rawTarget = linkMatch[1];
      rawTarget = rawTarget.startsWith("<") && rawTarget.endsWith(">") ? rawTarget.slice(1, -1).trim() : rawTarget.trim();
      const basePart = rawTarget.split("#")[0].split("?")[0];
      try {
        rawPath = decodeURIComponent(basePart);
      } catch {
        errors.push(`ARCHITECTURE.md:${lineno}: malformed module path ${rawCell}`);
        continue;
      }
    }

    const moduleName = moduleCol >= 0 && moduleCol < cells.length ? cells[moduleCol].trim() : "";
    if (moduleName) {
      const key = moduleName.toLowerCase();
      if (seenModules.has(key)) errors.push(`ARCHITECTURE.md:${lineno}: duplicate module name "${moduleName}"`);
      seenModules.add(key);
    }
    if (seenPaths.has(rawPath)) errors.push(`ARCHITECTURE.md:${lineno}: duplicate module path "${rawPath}"`);
    seenPaths.add(rawPath);

    if (
      !rawPath
      || rawPath.startsWith("/")
      || rawPath.includes("\\")
      || /^[A-Za-z]:/u.test(rawPath)
      || rawPath.split("/").includes("..")
    ) {
      errors.push(`ARCHITECTURE.md:${lineno}: invalid module path: ${rawCell}`);
      continue;
    }

    const resolved = path.join(root, ...rawPath.split("/"));
    if (!existsSync(resolved) || !isSafeWithin(root, resolved)) {
      errors.push(`ARCHITECTURE.md:${lineno}: module path does not exist or escapes repository: ${rawPath}`);
    }
  }
}

function checkMarkdownLinks(root, rel, prose, anchorsByFile, errors) {
  const relParent = path.posix.dirname(rel);
  const parentPrefix = relParent === "." ? "" : relParent;
  let inIndentedCode = false;
  let prevBlank = true;
  let prevLineno = 0;

  for (const [lineno, raw] of prose) {
    if (prevLineno && lineno !== prevLineno + 1) {
      inIndentedCode = false;
      prevBlank = false;
    }
    prevLineno = lineno;
    if (!raw.trim()) {
      prevBlank = true;
      continue;
    }
    const isIndented = raw.startsWith("    ") || raw.startsWith("\t");
    if (isIndented && !LIST_ITEM_RE.test(raw) && (inIndentedCode || prevBlank)) {
      inIndentedCode = true;
      prevBlank = false;
      continue;
    }
    inIndentedCode = false;
    prevBlank = false;

    const cleaned = stripInlineCode(raw);
    const targets = [];
    for (const match of cleaned.matchAll(INLINE_LINK_RE)) targets.push(match[1]);
    const refMatch = REF_LINK_RE.exec(cleaned);
    if (refMatch) targets.push(refMatch[1]);

    for (const rawTarget of targets) {
      const target = rawTarget.startsWith("<") && rawTarget.endsWith(">")
        ? rawTarget.slice(1, -1).trim()
        : rawTarget.trim();
      if (!target) continue;
      if (target.startsWith("#")) {
        const frag = target.slice(1);
        let decodedFrag = frag;
        try {
          decodedFrag = decodeURIComponent(frag);
        } catch {
          // Keep raw fragment if not percent-encoded.
        }
        const anchors = anchorsByFile.get(rel);
        if (!anchors?.has(frag) && !anchors?.has(decodedFrag)) {
          errors.push(`${rel}:${lineno}: broken local anchor ${target}`);
        }
        continue;
      }
      if (EXTERNAL_SCHEMES.some((scheme) => target.toLowerCase().startsWith(scheme))) continue;

      const hashIndex = target.indexOf("#");
      const beforeHash = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
      const frag = hashIndex >= 0 ? target.slice(hashIndex + 1) : "";
      let filePart = beforeHash.split("?")[0];
      try {
        filePart = decodeURIComponent(filePart);
      } catch {
        errors.push(`${rel}:${lineno}: malformed URL encoding ${target}`);
        continue;
      }
      if (!filePart) continue;
      if (filePart.startsWith("/") || filePart.startsWith("\\\\") || /^[A-Za-z]:[\\/]/u.test(filePart) || filePart.includes("\\")) {
        errors.push(`${rel}:${lineno}: non-portable link target ${target}`);
        continue;
      }

      const joined = parentPrefix ? `${parentPrefix}/${filePart}` : filePart;
      const normalized = path.posix.normalize(joined);
      if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
        errors.push(`${rel}:${lineno}: link escapes repository (${target})`);
        continue;
      }

      const fullTarget = normalized === "." ? root : path.join(root, ...normalized.split("/"));
      if (!existsSync(fullTarget) || !isSafeWithin(root, fullTarget)) {
        errors.push(`${rel}:${lineno}: broken relative link (${target})`);
        continue;
      }

      if (frag && anchorsByFile.has(normalized)) {
        let decodedFrag = frag;
        try {
          decodedFrag = decodeURIComponent(frag);
        } catch {
          // Keep raw fragment if not percent-encoded.
        }
        const anchors = anchorsByFile.get(normalized);
        if (!anchors.has(frag) && !anchors.has(decodedFrag)) {
          errors.push(`${rel}:${lineno}: broken anchor #${frag} in ${normalized}`);
        }
      }
    }
  }
}

export function checkDocs(root = ROOT) {
  const rootDir = path.resolve(root);
  const errors = [];
  for (const required of REQUIRED_PUBLIC_DOCS) {
    const abs = path.join(rootDir, required);
    if (!existsSync(abs) || !isSafeWithin(rootDir, abs)) {
      errors.push(`${required}: required public document is missing`);
    }
  }

  const markdownFiles = collectMarkdownFiles(rootDir, rootDir).sort();
  const proseByFile = new Map();
  const anchorsByFile = new Map();

  for (const rel of markdownFiles) {
    const text = readFileSync(path.join(rootDir, rel), "utf8");
    if (CONFLICT_RE.test(text)) {
      errors.push(`${rel}: contains Git merge conflict markers`);
    }

    const { prose, unclosed } = stripFences(text);
    proseByFile.set(rel, prose);
    anchorsByFile.set(rel, extractAnchors(prose));

    if (unclosed !== null) {
      errors.push(`${rel}:${unclosed}: unclosed fenced code block`);
    }

    const plannedCols = new Map();
    if (rel === "ARCHITECTURE.md") {
      for (const [lineno, , pathCol] of iterArchitectureModuleRows(prose)) {
        plannedCols.set(lineno, pathCol);
      }
    }

    for (const [lineno, raw] of prose) {
      if (TOKEN_RE.test(raw)) {
        errors.push(`${rel}:${lineno}: contains unresolved template placeholder`);
      }
      if (raw.includes(PENDING_MARK)) {
        errors.push(`${rel}:${lineno}: contains unresolved placeholder ${PENDING_MARK}`);
      }
      const checkPlanned = plannedCols.has(lineno) ? lineWithoutPlannedCell(raw, plannedCols.get(lineno)) : raw;
      if (checkPlanned.includes(PLANNED_MARK)) {
        errors.push(`${rel}:${lineno}: contains unresolved placeholder ${PLANNED_MARK}`);
      }
    }
  }

  if (proseByFile.has("ARCHITECTURE.md")) {
    checkArchitectureModules(rootDir, proseByFile.get("ARCHITECTURE.md"), errors);
  }

  for (const [rel, prose] of proseByFile) {
    checkMarkdownLinks(rootDir, rel, prose, anchorsByFile, errors);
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
