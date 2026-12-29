import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assembleCandidate, sha256, verifyCandidate } from "./sealed-app.mjs";
import { RUNTIME_BINARIES, RUNTIME_SUBTREE } from "./runtime-app-integrity.mjs";
import { bundleNotices, lightweightFiles, noticesPath, verifyNotices } from "./binary-license-gate.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const appName = "Coding Lights.app";
const read = fs.readFileSync;
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

function command(tool, args) {
  return execFileSync("/usr/bin/" + tool, args, {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, cwd: "/", timeout: 300_000, encoding: "utf8",
  });
}

function removeWork(dir) {
  // Only visit directories in our own scratch tree. The mount point is
  // separate and the Applications symlink is never followed.
  function writable(parent) {
    fs.chmodSync(parent, 0o700);
    for (const child of fs.readdirSync(parent, { withFileTypes: true })) {
      if (child.isDirectory()) writable(path.join(parent, child.name));
    }
  }
  writable(dir);
  fs.rmSync(dir, { recursive: true });
}

export async function verifyDiskImage({ dmg, stage, verifyMounted, run = command }) {
  const hdiutil = (...args) => run("hdiutil", args);
  hdiutil("create", "-volname", "Coding Lights", "-srcfolder", stage, "-fs", "HFS+", "-format", "UDZO", dmg);
  hdiutil("verify", dmg);
  const mount = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cl-mount-"));
  const originalDevice = fs.statSync(mount).dev;
  let attached = false;
  function cleanup() {
    // An interrupted attach can leave a live volume even on nonzero exit.
    if (attached || fs.statSync(mount, { throwIfNoEntry: false })?.dev !== originalDevice) {
      try {
        hdiutil("detach", mount);
      } catch {
        hdiutil("detach", "-force", mount);
      }
    }
    // Never recursively remove a mount, even when detach fails.
    if (fs.existsSync(mount)) fs.rmdirSync(mount);
  }
  try {
    hdiutil("attach", "-readonly", "-nobrowse", "-noautoopen", "-owners", "on", "-mountpoint", mount, dmg);
    attached = true;
    const link = path.join(mount, "Applications");
    check(fs.lstatSync(link).isSymbolicLink() && fs.readlinkSync(link) === "/Applications", "wrong Applications link");
    await verifyMounted(path.join(mount, appName));
  } catch (error) {
    try {
      cleanup();
    } catch {
      // Preserve the original attach or verification failure.
    }
    throw error;
  }
  cleanup();
}

function emptyOutput(requested) {
  const out = path.resolve(requested);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const stat = fs.lstatSync(out, { throwIfNoEntry: false });
  check(!stat || (stat.isDirectory() && !fs.readdirSync(out).length), "output directory must be new or empty");
  return path.join(fs.realpathSync(path.dirname(out)), path.basename(out));
}

function assertNoPersonalBinaryPaths(appRoot, files) {
  const user = path.basename(os.homedir());
  if (!user) return;
  const needles = [
    Buffer.from(`/Users/${user}/`),
    Buffer.from(`/home/${user}/`),
    Buffer.from(`\\Users\\${user}\\`),
  ];
  for (const file of files) {
    const bytes = read(path.join(appRoot, file));
    for (const needle of needles) {
      check(!bytes.includes(needle), `personal build path leaked into binary: ${file}`);
    }
  }
}

export async function releaseDmg({
  builtApp, dist = path.join(root, "apps/desktop/dist"), outDir = path.join(root, "tmp/release-dmg"),
  helper = process.env.CODING_LIGHT_NATIVE_HELPER, helperSha256 = process.env.CODING_LIGHT_NATIVE_HELPER_SHA256,
  databaseReader = process.env.CODING_LIGHT_DATABASE_READER_BIN,
  databaseReaderSha256 = process.env.CODING_LIGHT_DATABASE_READER_SHA256,
  connect = process.env.CODING_LIGHT_CONNECT_BIN,
  connectSha256 = process.env.CODING_LIGHT_CONNECT_SHA256,
}, { assemble = assembleCandidate, verify = verifyCandidate, gate = bundleNotices, run = command } = {}) {
  const output = emptyOutput(outDir);
  lightweightFiles(dist);
  const work = fs.mkdtempSync(path.join(path.dirname(output), ".cl-release-"));
  const stage = path.join(work, "stage");
  const artifacts = path.join(work, "artifacts");
  const appRoot = path.join(stage, appName);
  try {
    let inventory;
    const approved = await assemble({
      builtApp, output: stage, helper, helperSha256, databaseReader, databaseReaderSha256, connect, connectSha256,
      variant: "official", signingIdentity: "-", publicBundle: true,
      beforeSign: async inputs => {
        check(inputs.appRoot === appRoot, "unexpected candidate location");
        inventory = await gate({ ...inputs, dist });
      },
    });
    check(inventory?.noticeHashes, "candidate skipped binary license gate");
    const manifestFile = path.join(stage, "candidate.json");
    const manifest = read(manifestFile);
    check(sha256(manifest) === approved, "candidate manifest changed");
    const { app } = JSON.parse(manifest);
    check(app.variant === "official" && /^\d+\.\d+\.\d+$/u.test(app.version), "invalid official version");
    fs.renameSync(manifestFile, path.join(work, "candidate.json"));
    const verifyApp = async dir => {
      await verify(dir, manifest, approved, { publicBundle: true });
      verifyNotices(dir, inventory.noticeHashes);
      return lightweightFiles(dir);
    };
    const candidateFiles = await verifyApp(appRoot);
    const binaries = ["Contents/MacOS/" + app.executable, ...RUNTIME_BINARIES.map(name => RUNTIME_SUBTREE + "/" + name)];
    for (const file of binaries) {
      check(run("lipo", ["-archs", path.join(appRoot, file)]).trim() === "arm64", "expected arm64: " + file);
    }
    assertNoPersonalBinaryPaths(appRoot, binaries);

    check(fs.readdirSync(stage).join() === appName, "unexpected disk image staging files");
    fs.symlinkSync("/Applications", path.join(stage, "Applications"));
    fs.chmodSync(stage, 0o755);
    fs.mkdirSync(artifacts, { mode: 0o700 });
    const filename = `Coding-Lights-${app.version}-arm64.dmg`;
    const dmg = path.join(artifacts, filename);
    await verifyDiskImage({ dmg, stage, run, verifyMounted: async mounted => {
      const mountedFiles = await verifyApp(mounted);
      check(JSON.stringify(mountedFiles) === JSON.stringify(candidateFiles), "mounted app files changed");
    } });

    const hash = sha256(read(dmg));
    const write = (name, data) => fs.writeFileSync(path.join(artifacts, name), data, { flag: "wx" });
    write(filename + ".sha256", hash + "  " + filename + "\n");
    write("THIRD-PARTY-NOTICES.txt", read(path.join(appRoot, noticesPath)));
    // Hash the final signed bytes externally, avoiding a self-referential inventory.
    write("binary-inventory.json", JSON.stringify({ ...inventory, version: app.version,
      signingIdentity: "-", manifestSha256: approved, candidateFiles }, null, 2) + "\n");
    fs.renameSync(artifacts, output);
    return { dmg: path.join(output, filename), sha256: hash };
  } finally {
    removeWork(work);
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const [builtApp, flag, outDir, ...rest] = process.argv.slice(2);
  check(process.platform === "darwin" && process.arch === "arm64" && process.getuid() !== 0, "requires Apple Silicon macOS");
  check(process.env.CODING_LIGHTS_LIGHTWEIGHT === "1", "use ./run release-dmg");
  check(builtApp && (!flag || (flag === "--out-dir" && outDir && !rest.length)), "invalid release-dmg arguments");
  console.log(JSON.stringify(await releaseDmg({ builtApp, outDir })));
}
