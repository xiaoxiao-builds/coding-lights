import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const tscBin = require.resolve("typescript/bin/tsc");

const outDir = fs.mkdtempSync(path.join(packageDir, ".test-dist-"));
try {
  execFileSync(process.execPath, [tscBin, "-p", path.join(packageDir, "tsconfig.json"), "--outDir", outDir], {
    cwd: packageDir,
    stdio: "inherit",
  });
  const testFiles = fs
    .readdirSync(outDir)
    .filter((entry) => entry.endsWith(".test.js"))
    .sort()
    .map((entry) => path.join(outDir, entry));
  if (testFiles.length === 0) {
    throw new Error("no compiled test files found in codex-desktop adapter");
  }
  execFileSync(process.execPath, ["--test", ...testFiles], {
    cwd: packageDir,
    stdio: "inherit",
  });
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
