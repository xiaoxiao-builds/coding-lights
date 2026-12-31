// Offline inputs only. Build and sign outside this module. Keep absolute paths
// and timestamps out of both the readable notices and the detached inventory.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGit } from "../public_candidate.mjs";
import { computeIconTreeDigest } from "../public_source_audit.mjs";
import { productionDependencyPlan, runtimeSources, sha256 } from "./sealed-app.mjs";
import {
  CONNECT_PATH,
  DATABASE_READER_PATH,
  FONT_NOTICE_PATH,
  FONT_NOTICE_SHA256,
  HELPER_PATH,
  RUNTIME_BINARIES,
  RUNTIME_SUBTREE,
} from "./runtime-app-integrity.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const resources = "Contents/Resources";
const read = fs.readFileSync;
const json = file => JSON.parse(read(file, "utf8"));
const check = (ok, message) => { if (!ok) throw new Error(message); };
const digest = value => sha256(JSON.stringify(value));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const ordered = entries => Object.fromEntries([...entries].sort(([a], [b]) => compare(a, b)));
const target = "aarch64-apple-darwin";
const desktop = "apps/desktop/src-tauri";
const helper = "packages/native-helper";
const coreCrate = "crates/core";
const osLiteCrate = "crates/os-lite";
const databaseReaderCrate = "crates/database-reader";
const engineCrate = "crates/engine";
const collectorCrate = "crates/collector";
const connectCrate = "crates/connect";
const cargoLockPath = "Cargo.lock";
const LOCAL_WORKSPACE_PACKAGES = new Map([
  ["coding-lights", path.join(root, desktop, "Cargo.toml")],
  ["coding-lights-native-helper", path.join(root, helper, "Cargo.toml")],
  ["coding-lights-core", path.join(root, coreCrate, "Cargo.toml")],
  ["coding-lights-os-lite", path.join(root, osLiteCrate, "Cargo.toml")],
  ["coding-lights-database-reader", path.join(root, databaseReaderCrate, "Cargo.toml")],
  ["coding-lights-engine", path.join(root, engineCrate, "Cargo.toml")],
  ["coding-lights-collector", path.join(root, collectorCrate, "Cargo.toml")],
  ["coding-lights-connect", path.join(root, connectCrate, "Cargo.toml")],
]);
const pnpmLock = "pnpm-lock.yaml";
export const noticesPath = resources + "/THIRD-PARTY-NOTICES.txt";

const reviewed = {
  "LICENSE": "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  "NOTICE": "412e9f06057907bf9067765f0ae3e5c65e65e367af87418b2874956a12089e05",
  "LICENSES/CC-BY-4.0.txt": "fd3a263fe19ed8faa9068b43abaebafc02c77897b0c6fc09abc04bb592e5f16e",
  "LICENSES/CODING-LIGHTS-BRAND-ASSETS.md": "0028c980a2b7a8583a4ee92390eb969214698e0ad6dc57060b906cc2befbc923",
  "ASSET_LICENSES.md": "d2b9d88d998b5f7cb75f9fc8b0545c8e39c26499ecddd24cdb44123dab61bb7e",
  "TRADEMARKS.md": "7682dd794dd705bacf20bb154379c488af69b8c8edd19e40f053671bb12d69bf",
  "assets/brand-asset-manifest.json": "9da67dfb748615117fd119d7667d7f7a9ce89be65cec66f507e779c53e8bd83c",
};

function checkedFile(file, hash) {
  check(fs.lstatSync(file).isFile(), "expected regular file: " + file);
  const bytes = read(file);
  check(sha256(bytes) === hash, "reviewed SHA-256 mismatch: " + file);
  return bytes;
}

// Skip nested dependencies only when mirroring a pnpm package directory.
function files(dir, skipModules = false) {
  const result = new Map();
  function visit(relative) {
    const file = path.join(dir, relative);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) {
        if (!skipModules || name !== "node_modules") visit(relative ? relative + "/" + name : name);
      }
    } else {
      check(stat.isFile(), "unexpected link or special file: " + file);
      result.set(relative, sha256(read(file)));
    }
  }
  visit("");
  return result;
}

const permissive = new Set(["MIT", "MIT-0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "0BSD",
  "Apache-2.0", "BSL-1.0", "Zlib", "Unicode-3.0", "Unlicense", "CC0-1.0"]);

// Require every branch to be understood, including legacy Cargo "/" choices.
// Only the reviewed OFL, attribution, exact LLVM-exception and source-offer cases have extra handlers.
export function checkLicense({ name, license, ecosystem }) {
  const bad = `missing or unreviewed license for ${name}: ${license}`;
  check(typeof license === "string" && license.trim(), bad);
  if (license === "MPL-2.0" && ecosystem === "cargo") return;
  if (license === "OFL-1.1" && Object.hasOwn(weights, name) && ecosystem === "npm") return;
  if (license === "CC-BY-4.0" && name === "caniuse-lite" && ecosystem === "npm") return;
  const normalized = license.replace(/\bApache-2\.0\s+WITH\s+LLVM-exception\b/gu, "Apache-2.0");
  const terms = normalized.replaceAll("/", " OR ").replace(/[()]/gu, " $& ").trim().split(/\s+/u);
  let depth = 0, operand = true;
  for (const term of terms) {
    if (operand && term === "(") depth++;
    else if (operand && permissive.has(term)) operand = false;
    else if (!operand && term === ")" && depth > 0) depth--;
    else if (!operand && (term === "AND" || term === "OR")) operand = true;
    else throw new Error(bad);
  }
  check(!operand && !depth, bad);
}

function committed(file) {
  const bytes = runGit(root, ["show", "HEAD:" + file], { encoding: "buffer" });
  return checkedFile(path.join(root, file), sha256(bytes));
}

function metadata(dir) {
  const args = ["metadata", "--locked", "--offline", "--format-version", "1",
    "--filter-platform", target, "--manifest-path", dir + "/Cargo.toml"];
  if (dir === desktop) args.push("--features", "official-branding");
  const cargo = process.env.CODING_LIGHT_CARGO_BIN || process.env.CARGO || "cargo";
  return JSON.parse(execFileSync(cargo, args, { cwd: root, maxBuffer: 64 << 20 }));
}

export function cargoComponents(graph, lock, allowedLocal = null) {
  const { packages, resolve } = graph;
  const nodeById = new Map(resolve.nodes.map(n => [n.id, n]));
  check(nodeById.has(resolve.root) && packages.length === nodeById.size && nodeById.size > 1, "incomplete Cargo resolution");
  const hasEdges = resolve.nodes.some(n => Array.isArray(n.deps) || Array.isArray(n.dependencies));
  let reachable;
  if (hasEdges) {
    reachable = new Set([resolve.root]);
    const queue = [resolve.root];
    while (queue.length) {
      const node = nodeById.get(queue.shift());
      const edges = Array.isArray(node?.deps)
        ? node.deps.filter(dep => !Array.isArray(dep.dep_kinds) || dep.dep_kinds.some(k => k.kind !== "dev")).map(dep => dep.pkg)
        : (node?.dependencies ?? []);
      for (const next of edges) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }
  } else {
    reachable = new Set(nodeById.keys());
  }
  const checksums = new Map();
  for (const block of lock.toString().split("[[package]]").slice(1)) {
    const field = key => block.match(new RegExp('^' + key + ' = "([^"]+)"$', 'mu'))?.[1];
    checksums.set(field("name") + "@" + field("version"), field("checksum"));
  }
  const selected = packages.filter(pkg => reachable.has(pkg.id));
  const remaining = new Set(reachable);
  return selected.map(pkg => {
    const { name, version, license } = pkg;
    const key = name + "@" + version;
    const entry = { ecosystem: "cargo", name, version, license };
    checkLicense(entry);
    check(remaining.delete(pkg.id) && checksums.has(key), "unlocked Cargo package " + key);
    if (pkg.id === resolve.root) {
      check(!pkg.source && license === "Apache-2.0", "invalid Cargo workspace root");
      if (allowedLocal) {
        check(allowedLocal.get(name) === pkg.manifest_path, "unallowlisted local Cargo root " + key);
      }
    } else if (!pkg.source && allowedLocal && allowedLocal.get(name) === pkg.manifest_path) {
      check(license === "Apache-2.0", "invalid local Cargo workspace dependency " + key);
    } else {
      entry.checksum = checksums.get(key);
      check(pkg.source === "registry+https://github.com/rust-lang/crates.io-index"
        && /^[0-9a-f]{64}$/u.test(entry.checksum), "unverified Cargo source " + key);
    }
    return { entry, dir: path.dirname(pkg.manifest_path) };
  });
}

function licenseTexts(dir) {
  const docs = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/^(?:licen[cs]e|unlicense|copying|copyright|notice)(?:[._-]|$)/iu.test(name)) continue;
    const file = path.join(dir, name);
    check(fs.lstatSync(file).isFile(), "invalid license file " + file);
    const text = read(file, "utf8").trim();
    check(text && !text.includes("\uFFFD"), "empty or invalid license file " + file);
    docs.push(text);
  }
  return docs;
}

// These packages refer to their upstream project instead of including a
// standalone license. Reuse complete, local texts with the correct attribution.
function missingText(entry, packages) {
  const { name, version, license } = entry;
  const key = name + "@" + version;
  if (key === "selectors@0.36.1" && license === "MPL-2.0") {
    return checkedFile(path.join(packages.get("cargo:cssparser@0.36.0").dir, "LICENSE"),
      "fab3dd6bdab226f1c08630b1dd917e11fcb4ec5e1e020e2c16f83a0a13863e85").toString();
  }
  if (key === "alloc-stdlib@0.2.2" && license === "BSD-3-Clause") {
    return checkedFile(path.join(packages.get("cargo:alloc-no-stdlib@2.0.4").dir, "LICENSE"),
      "c0c56f26d9c051cac4d200c34c84e7ae9aaa853e01a982a1df08b09931e518ae").toString();
  }
  // https://github.com/madsmtm/objc2/blob/master/LICENSE-MIT.txt
  const objc = ["objc2@0.6.4", "block2@0.6.2", "objc2-encode@4.1.0", "objc2-foundation@0.3.2"];
  if (license === "MIT" && objc.includes(key)) {
    const mit = read(path.join(root, "apps/desktop/node_modules/react/LICENSE"), "utf8");
    check(mit.includes("Permission is hereby granted"), "missing MIT text");
    return "Copyright 2026 Mads Marquart\n\n" + mit.slice(mit.indexOf("Permission is hereby granted"));
  }
  // Apache is an explicit alternative for the remaining dual/triple licenses.
  check(license.replaceAll("/", " OR ").split(/\s+OR\s+/u).includes("Apache-2.0"),
    "missing license text: " + key);
  return read(path.join(root, "LICENSE"), "utf8");
}

export function scanDependencies() {
  const lock = committed(pnpmLock);
  const lockfiles = { [pnpmLock]: sha256(lock) };
  checkedFile(path.join(root, "node_modules/.pnpm/lock.yaml"), lockfiles[pnpmLock]);
  const locked = new Set([...lock.toString().split("\npackages:\n")[1].split("\nsnapshots:\n")[0]
    .matchAll(/^  '?([^'\s]+)'?:\n    resolution: \{integrity: sha512-[^}]+\}/gmu)].map(m => m[1]));
  const packages = new Map();
  function add(entry, dir, scope) {
    const key = entry.ecosystem + ":" + entry.name + "@" + entry.version;
    if (!packages.has(key)) packages.set(key, { entry: { ...entry, scopes: [] }, dir });
    const found = packages.get(key);
    check(found.dir === dir && found.entry.license === entry.license, "ambiguous dependency " + key);
    if (!found.entry.scopes.includes(scope)) found.entry.scopes.push(scope);
  }
  const npmFiles = new Map();
  function javascript(dir, scope) {
    const { name, version, license } = json(path.join(dir, "package.json"));
    if (!dir.startsWith(path.join(root, "node_modules/.pnpm/"))) {
      check(name.startsWith("@coding-lights/") && license === "Apache-2.0", "invalid workspace: " + name);
      return;
    }
    const key = name + "@" + version;
    check(locked.has(key), "unlocked pnpm package " + key);
    const entry = { ecosystem: "npm", name, version, license };
    checkLicense(entry);
    add(entry, dir, scope);
    if (scope !== "build") npmFiles.set(key, digest(ordered(files(dir, true))));
  }
  // Zero backend runtime Node dependencies: only frontend Vite-bundled npm edges + browser data credit.
  for (const dir of productionDependencyPlan(".", ["apps/desktop"]).values()) javascript(dir, "frontend");
  // Vite contributes its modulepreload polyfill to the generated frontend.
  javascript(fs.realpathSync(path.join(root, "apps/desktop/node_modules/vite")), "frontend");
  // Preserve the browser data credit, explicitly distinguished from shipped JS.
  for (const key of locked) {
    if (key.startsWith("caniuse-lite@")) javascript(path.join(root, "node_modules/.pnpm", key, "node_modules/caniuse-lite"), "build");
  }
  const cargoLock = committed(cargoLockPath);
  lockfiles[cargoLockPath] = sha256(cargoLock);
  for (const dir of [desktop, helper, coreCrate, osLiteCrate, databaseReaderCrate, engineCrate, collectorCrate, connectCrate]) {
    for (const pkg of cargoComponents(metadata(dir), cargoLock, LOCAL_WORKSPACE_PACKAGES)) add(pkg.entry, pkg.dir, dir);
  }

  const components = [], texts = new Map(), sources = new Map();
  for (const [id, { entry, dir }] of [...packages].sort(([a], [b]) => compare(a, b))) {
    const docs = entry.ecosystem === "cargo" && !entry.checksum
      ? [read(path.join(root, "LICENSE"), "utf8")] : licenseTexts(dir);
    if (!docs.length || (entry.name === "siphasher" && entry.license === "MIT/Apache-2.0")) {
      docs.push(missingText(entry, packages));
    }
    if (entry.license === "MPL-2.0") {
      entry.source = `https://crates.io/api/v1/crates/${entry.name}/${entry.version}/download`;
      const tree = files(dir);
      tree.delete(".cargo-ok");
      entry.sourceTreeSha256 = digest(ordered(tree));
      sources.set(id, entry.sourceTreeSha256);
    }
    if (entry.license === "CC-BY-4.0") {
      entry.attribution = "caniuse-lite by Ben Briggs, based on Can I use by Alexis Deveria. https://github.com/browserslist/caniuse-lite • https://caniuse.com • CC BY 4.0 https://creativecommons.org/licenses/by/4.0/ • No changes.";
    }
    entry.noticeSha256 = docs.map(text => {
      const hash = sha256(text);
      texts.set(hash, text);
      return hash;
    });
    components.push(entry);
  }
  const evidence = { javascript: digest(ordered(npmFiles)), mpl: digest(ordered(sources)), licenses: digest(components) };
  return { components, texts, lockfiles, evidence };
}

const weights = { "@fontsource/doto": [500, 700], "@fontsource/space-grotesk": [400, 500, 700], "@fontsource/space-mono": [400, 700] };

export function verifyDependencyEvidence({ javascript, mpl, licenses }) {
  // Hash the bundled frontend JS trees (including fonts), MPL source trees and
  // the sorted component-to-license-text bindings. Re-review on upgrades.
  check(javascript === "f0b648f4e49f6a5d59f362e1ef249856a8cc30ce5f267bf95d6d69de476b8c07", "unreviewed JavaScript package files");
  check(mpl === "2515b224a408778ca0e7ce5050fd2011089276faf0b4c231a3128e92cce02cc2", "unreviewed MPL source changes");
  check(licenses === "395291840de464987e027965e154269bbf348e7bfb81c11140ca4fbfda90b023", "unreviewed license graph or notice text");
}

const mediaHashes = () => {
  const credits = checkedFile(path.join(root, "ASSET_LICENSES.md"), reviewed["ASSET_LICENSES.md"]);
  const hashes = new Set([...credits.toString().matchAll(/^.*<code>[^<]+\.(?:mp4|motion)<\/code>.*`([a-f0-9]{64})`/gmu)].map(m => m[1]));
  check(hashes.size === 8, "incomplete optional media evidence");
  return hashes;
};

export function lightweightFiles(dir) {
  const hashes = mediaHashes();
  const tree = files(dir);
  for (const [name, hash] of tree) {
    check(!/\.(?:mp4|motion|mov|webm|m4v|mp3|wav|aac)$/iu.test(name) && !hashes.has(hash),
      "optional media in lightweight build: " + name);
  }
  return ordered(tree);
}

export function reviewedFonts() {
  const fonts = new Map();
  for (const [pkg, sizes] of Object.entries(weights)) {
    const dir = path.join(root, "apps/desktop/node_modules", pkg);
    const meta = json(path.join(dir, "package.json"));
    check(meta.license === "OFL-1.1" && meta.version === "5.3.0" && meta.name === pkg, "unreviewed font: " + pkg);
    for (const weight of sizes) {
      for (const ext of ["woff", "woff2"]) {
        const name = `${pkg.split("/")[1]}-latin-${weight}-normal.${ext}`;
        fonts.set(name, sha256(read(path.join(dir, "files", name))));
      }
    }
  }
  const result = ordered(fonts);
  check(digest(result) === "731c17b0bbbdeec07e312e355c03938e503006c5076c76ba855255f7e7088358", "reviewed font files changed");
  return result;
}

export function verifyFrontend(dist) {
  const tree = lightweightFiles(dist);
  check(tree["index.html"], "missing frontend");
  const fonts = reviewedFonts();
  const pending = new Set(Object.values(fonts));
  for (const [file, hash] of Object.entries(tree)) {
    if (/\.woff2?$/iu.test(file)) check(pending.delete(hash), "unexpected font " + file);
    else if (file.endsWith(".css")) {
      // Vite inlines smaller weights as data URLs.
      const css = read(path.join(dist, file), "utf8");
      for (const match of css.matchAll(/data:font\/woff2?;base64,([a-z0-9+/=]+)/giu)) {
        check(pending.delete(sha256(Buffer.from(match[1], "base64"))), "unexpected inline font");
      }
    } else check(/\.(?:js|html)$/u.test(file), "unreviewed frontend asset: " + file);
  }
  check(!pending.size, "missing reviewed frontend fonts");
  return { fonts, frontend: tree };
}

export function verifyRuntime(appRoot, { helperSha256, databaseReaderSha256, connectSha256 }) {
  const runtime = path.join(appRoot, RUNTIME_SUBTREE);
  for (const forbidden of ["bin/node", "licenses/node-LICENSE", "node_modules", "config/runtime.json", "config/build-inputs.json"]) {
    check(!fs.existsSync(path.join(runtime, forbidden)), "retired Node.js runtime file forbidden: " + forbidden);
  }
  checkedFile(path.join(runtime, HELPER_PATH), helperSha256);
  checkedFile(path.join(runtime, DATABASE_READER_PATH), databaseReaderSha256);
  checkedFile(path.join(runtime, CONNECT_PATH), connectSha256);
  return {
    helperSha256,
    databaseReaderSha256,
    connectSha256,
  };
}

export function verifyRuntimePackages(runtime) {
  const expected = new Map();
  for (const relative of runtimeSources) {
    const source = path.join(root, relative);
    for (const [child, hash] of files(source)) {
      const file = child ? relative + "/" + child : relative;
      expected.set(file, hash);
    }
  }
  // The three native Rust binaries have independent checks against their trusted inputs.
  const inputs = new Set(RUNTIME_BINARIES);
  for (const [name, hash] of files(runtime)) {
    if (inputs.has(name)) continue;
    check(expected.get(name) === hash, "unexpected or changed runtime file: " + name);
    expected.delete(name);
  }
  check(!expected.size, "missing runtime file: " + expected.keys().next().value);
  return [];
}

function brandDocuments(appRoot) {
  const docs = new Map();
  for (const [name, hash] of Object.entries(reviewed)) docs.set(name, checkedFile(path.join(root, name), hash));
  const brand = JSON.parse(docs.get("assets/brand-asset-manifest.json"));
  checkedFile(path.join(root, brand.source), brand.sourceSha256);
  const icons = [...files(path.join(root, brand.iconDirectory)).keys()].map(name => brand.iconDirectory + "/" + name);
  check(icons.length === brand.iconFileCount && computeIconTreeDigest(root, icons) === brand.iconTreeSha256, "brand icon tree changed");
  const icon = sha256(read(path.join(root, brand.iconDirectory, "icon.icns")));
  checkedFile(path.join(appRoot, resources, "icon.icns"), icon);
  return docs;
}

const sourceNotice = "The MPL-2.0 components below are available in source form under the Mozilla Public License 2.0. Download the unmodified source free of charge from each versioned URL. The complete license is included below.";
const availability = "Lightweight edition. The optional break videos, soundtracks and motion pack are excluded. References to them in the original project credits apply only to the separate pack.";

function renderNotices({ components, texts }) {
  const lines = ["Coding Lights • Apple Silicon", availability, "",
    "See licenses/ for the project LICENSE, NOTICE, brand terms, trademarks, CC BY and font credits.",
    "The inventory covers the bundled frontend, native Rust workspace binaries, and Cargo target graphs, including build dependencies.",
    sourceNotice, ""];
  const refs = new Map([...texts.keys()].map((hash, i) => [hash, i + 1]));
  for (const entry of components) {
    const labels = entry.noticeSha256.map(hash => "[" + refs.get(hash) + "]").join(" ");
    lines.push(`${entry.ecosystem} ${entry.name} ${entry.version} (${entry.scopes.join(", ")}) — ${entry.license} ${labels}`);
    if (entry.source) lines.push("  Source: " + entry.source);
    if (entry.attribution) lines.push("  " + entry.attribution);
  }
  for (const [hash, text] of texts) lines.push("", "----- [" + refs.get(hash) + "] -----", text);
  return Buffer.from(lines.join("\n") + "\n");
}

export function verifyNotices(appRoot, hashes) {
  for (const file of [noticesPath, FONT_NOTICE_PATH, ...Object.keys(reviewed).map(name => resources + "/licenses/" + name)]) {
    checkedFile(path.join(appRoot, file), hashes[file]);
  }
}

export function verifyAppLayout(tree, executable) {
  const main = "Contents/MacOS/" + executable;
  check(tree[main] && tree["Contents/Info.plist"], "missing application executable or plist");
  const base = new Set([main, "Contents/Info.plist", "Contents/PkgInfo", resources + "/icon.icns"]);
  const config = json(path.join(root, desktop, "tauri.official.conf.json"));
  for (const [source, destination] of Object.entries(config.bundle.resources)) {
    const file = resources + "/" + destination;
    check(tree[file] === sha256(read(path.join(root, desktop, source))), "changed application resource: " + file);
    base.add(file);
  }
  check(tree[FONT_NOTICE_PATH] === FONT_NOTICE_SHA256, "missing or changed bundled OFL notice");
  for (const name of Object.keys(tree)) {
    check(base.has(name) || name.startsWith(RUNTIME_SUBTREE + "/"), "unreviewed bundled file: " + name);
  }
}

export function bundleNotices({
  appRoot,
  executable,
  helperSha256,
  databaseReaderSha256,
  connectSha256,
  dist,
}) {
  const assets = verifyFrontend(dist);
  const tree = lightweightFiles(appRoot);
  verifyAppLayout(tree, executable);
  const runtime = path.join(appRoot, RUNTIME_SUBTREE);
  const runtimeBinaries = verifyRuntime(appRoot, { helperSha256, databaseReaderSha256, connectSha256 });
  const scan = scanDependencies();
  verifyDependencyEvidence(scan.evidence);
  verifyRuntimePackages(runtime);
  const documents = brandDocuments(appRoot);
  const notices = renderNotices(scan);
  const noticeHashes = { [FONT_NOTICE_PATH]: FONT_NOTICE_SHA256 };
  function write(name, bytes) {
    const file = path.join(appRoot, name);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    noticeHashes[name] = sha256(bytes);
  }
  for (const [name, bytes] of documents) {
    const prefix = name === "NOTICE" || name === "ASSET_LICENSES.md" ? availability + "\n\n" : "";
    write(resources + "/licenses/" + name, prefix ? Buffer.concat([Buffer.from(prefix), bytes]) : bytes);
  }
  write(noticesPath, notices);
  verifyNotices(appRoot, noticeHashes);
  return {
    target,
    optionalMedia: false,
    ...assets,
    lockfiles: scan.lockfiles,
    evidence: scan.evidence,
    noticeHashes,
    runtimeBinaries,
    components: [
      ...scan.components,
      {
        ecosystem: "artwork",
        name: "Coding Lights icons",
        license: "LicenseRef-Coding-Lights-Brand-Assets",
        sha256: tree[resources + "/icon.icns"],
      },
    ],
    mplSourceNotice: sourceNotice,
  };
}
