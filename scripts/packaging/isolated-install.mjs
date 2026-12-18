import fs from "node:fs";
import path from "node:path";
import { assembleCandidate, sha256, verifyCandidate } from "./sealed-app.mjs";
import { fingerprintArtifactTree, HELPER_PATH, RUNTIME_SUBTREE, VSIX_PATH } from "./runtime-app-integrity.mjs";
import { checkedJson, direct, hostOperations, identity, privateDirectory, runTransaction, withInstallLock } from "./install-transaction.mjs";
export { hostOperations, requireReleasedPorts } from "./install-transaction.mjs";
const read = fs.readFileSync;
const check = (ok, message) => { if (!ok) throw new Error(message); };

export function isolatedRoot(root) {
  const parent = path.dirname(root);
  check((parent === "/private/tmp" || /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/u.test(parent)) && /^cl-[a-zA-Z0-9-]+$/u.test(path.basename(root))
    && fs.realpathSync(root) === root, "expected a direct cl-* temporary isolation root");
  privateDirectory(root);
  return root;
}
export function transact(options) {
  return withInstallLock(isolatedRoot(options.root), () => transactLocked(options));
}

async function transactLocked({ root, action, candidateDigest, baselineDigest, host, checkpoint = () => {} }) {
  check(["install", "rollback", "uninstall"].includes(action), "invalid isolation action");
  const app = path.join(root, "candidate", "Coding Lights.app");
  const baseline = path.join(root, "baseline");
  const input = checkedJson(path.join(root, "baseline.json"), baselineDigest);
  check((await fingerprintArtifactTree(baseline)).sha256 === input.treeSha256, "old baseline tree changed");
  const candidate = path.join(root, "candidate/candidate.json");
  direct(candidate);
  const proof = await verifyCandidate(app, read(candidate), candidateDigest);
  const runtime = path.join(app, RUNTIME_SUBTREE);
  const bundled = path.join(runtime, HELPER_PATH);
  const support = path.join(root, "support");
  const fixed = path.join(support, "native-hook-bin", path.basename(bundled));
  const tx = path.join(root, "transaction");
  const launchDir = path.join(root, "LaunchAgents");
  const label = "dev.coding-lights.isolated." + sha256(root).slice(0, 16);
  const login = path.join(launchDir, label + ".login.plist");
  const installedApp = path.join(root, "Applications", "Coding Lights.app");
  const ports = host ?? hostOperations(root, baseline);
  // The enrollment file is separately pinned. Migration authority consists of
  // exact physical paths from that release, never substring or basename matches.
  function legacyPath(relative) {
    check(typeof relative === "string" && relative && relative.split("/").every(part => part && part !== "." && part !== ".."),
      "invalid legacy path");
    const filename = path.join(root, relative);
    check(filename.startsWith(baseline + "/") || filename === path.join(support, "claude-hook-dispatcher.py"),
      "legacy path outside approved release");
    return filename;
  }
  const legacy = { claude_dispatcher: legacyPath(input.legacy.claude_dispatcher) };
  if (action === "install" && !legacy.claude_dispatcher.startsWith(baseline + "/")) {
    direct(legacy.claude_dispatcher);
    check(sha256(read(legacy.claude_dispatcher)) === input.dispatcherSha256, "unverified fixed dispatcher");
  }
  for (const name of ["claude_interpreters", "claude_scripts", "grok_build_nodes", "grok_build_scripts"]) {
    legacy[name] = input.legacy[name].map(legacyPath);
  }
  for (const directory of [support, path.dirname(fixed), launchDir, path.dirname(installedApp),
    path.join(root, ".claude"), path.join(root, ".cursor"), path.join(root, "projects"),
    path.join(root, "cursor-data"), path.join(root, "extensions")]) privateDirectory(directory);
  const agents = ["monitor", "claude-watcher", "daemon"].map(role => {
    const file = path.join(launchDir, label + "." + role + ".plist");
    return { role, file, identity: action === "install" ? identity(file, read(path.join(baseline, role + ".plist"))) : null };
  });
  return runTransaction({ root, action, app, candidateDigest, manifest: read(candidate), proof, tx, installedApp,
    support, loginLabel: label + ".login", launchDir, legacy, oldVsix: path.join(baseline, VSIX_PATH),
    oldAppSha256: input.oldAppSha256, agents, oldLogin: { role: "login", file: login, identity: null },
    rootsBytes: Buffer.from(JSON.stringify({ schema_version: 1, project_search_roots: [path.join(root, "projects")] }) + "\n"),
    bindings: { candidateDigest, baselineDigest }, hasGrokBuild: true, ports, checkpoint });
}

export async function main(args) {
  const [action, flag, root, first, second, ...extra] = args;
  check(flag === "--isolated-root" && !extra.length, "expected --isolated-root and two pinned inputs");
  isolatedRoot(root);
  if (action === "assemble") {
    direct(first);
    check(first.startsWith(root + "/"), "Node archive must be enrolled under the isolation root");
    check(["source", "official"].includes(second), "expected Node archive and App variant");
    return assembleCandidate({ builtApp: path.join(root, "build", "Coding Lights.app"), output: path.join(root, "candidate"),
      nodeArchive: first, node: process.execPath, helper: process.env.CODING_LIGHT_NATIVE_HELPER,
      helperSha256: process.env.CODING_LIGHT_NATIVE_HELPER_SHA256, variant: second });
  }
  return transact({ root, action, candidateDigest: first, baselineDigest: second });
}
if (import.meta.main) {
  try { const value = await main(process.argv.slice(2)); if (value) console.log(value); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
