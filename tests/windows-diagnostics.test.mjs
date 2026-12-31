import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

function defaultWindowsPowerShellBin(env = process.env) {
  const systemRoot = env.SystemRoot && /^[A-Za-z]:\\/u.test(env.SystemRoot)
    ? env.SystemRoot
    : "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

test("Windows PowerShell helper and smoke script enforce loopback, direct HTTP, strict health/projects readiness, and null aggregate taskCount", () => {
  const common = fs.readFileSync(
    new URL("../scripts/windows-daemon.ps1", import.meta.url),
    "utf8",
  );
  const smoke = fs.readFileSync(
    new URL("../scripts/windows-verify-smoke.ps1", import.meta.url),
    "utf8",
  );
  assert.match(common, /\$Value -match '\^\[A-Za-z0-9_-\]\{43,128\}\\z'/u);
  assert.match(common, /\^http:\/\/\(127\\\.0\\\.0\\\.1\|localhost\):\(\[0-9\]\{1,5\}\)\\z/u);
  assert.match(common, /\$handler\.UseProxy = \$false/u);
  assert.match(common, /\$handler\.AllowAutoRedirect = \$false/u);
  assert.match(common, /CodingLightsDaemonResponseMaxBytes = 262144/u);
  assert.match(common, /\$taskCount = if \(\$isAggregateOnly\) \{ \$null \} else \{ \$rows\.Count \}/u);
  assert.match(common, /\$validColors = @\("green", "yellow", "red"\)/u);
  assert.match(common, /\$validColors -ccontains \$projectsResponse\.global_color/u);
  assert.match(common, /\(\$projectsResponse\.ok -is \[bool\]\) -and \$projectsResponse\.ok/u);
  assert.match(smoke, /\$ErrorActionPreference = "Continue"[\s\S]*& \$Command @Arguments 2>&1/u);
  assert.match(smoke, /\(\$daemonSummary\.health\.data\.status -ceq "running"\)/u);
  assert.match(smoke, /\(\$daemonSummary\.health\.data\.server_ready -is \[bool\]\) -and \$daemonSummary\.health\.data\.server_ready/u);
  assert.match(smoke, /\(\$daemonSummary\.health\.data\.monitoring_ready -is \[bool\]\) -and \$daemonSummary\.health\.data\.monitoring_ready/u);
  assert.match(smoke, /-not \(\(\$daemonSummary\.projectsOk -is \[bool\]\) -and \$daemonSummary\.projectsOk\)/u);
  assert.match(smoke, /-not \(\(\$daemonSummary\.monitoringReady -is \[bool\]\) -and \$daemonSummary\.monitoringReady\)/u);
});

test("Windows diagnostics reject the retired option and omit process arguments from both exports",
  { skip: process.platform !== "win32" }, (t) => {
    const shell = process.env.CODING_LIGHT_POWERSHELL_BIN || defaultWindowsPowerShellBin(process.env);
    assert.ok(shell && path.isAbsolute(shell));
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "coding-lights-diag-")));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^CODING_LIGHT_/iu.test(key)));
    Object.assign(env, { TMP: root, TEMP: root, CODING_LIGHT_ACCESS_TOKEN_FILE: path.join(root, "absent") });
    execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", fileURLToPath(new URL("./fixtures/windows-diagnostics.fixture.ps1", import.meta.url))],
      { cwd: root, env, timeout: 30_000 });
    const plain = path.join(root, "plain");
    const standard = path.join(root, "CodingLightsDiagnostics");
    const previous = "coding-lights-windows-20000101-000000";
    assert.deepEqual(fs.readdirSync(path.join(standard, previous)), ["previous.txt"]);
    const reports = fs.readdirSync(standard).filter(name => name !== previous).sort();
    const [folder] = reports;
    assert.deepEqual(reports, [folder, folder + ".zip"]);
    assert.equal(fs.readdirSync(plain).length, 1);
    for (const dir of [path.join(plain, fs.readdirSync(plain)[0]), path.join(standard, folder), path.join(root, "unpacked")]) {
      const read = name => fs.readFileSync(path.join(dir, name), "utf8").replace(/^\uFEFF/u, "");
      assert.deepEqual(fs.readdirSync(dir).sort(),
        ["README.txt", "daemon-summary.json", "processes.json", "repo.json", "system.json", "tools.json"]);
      for (const name of fs.readdirSync(dir)) assert.equal(/fixture-(?:argument|title|path|unknown)|CommandLine/iu.test(read(name)), false);
      const row = JSON.parse(read("processes.json"));
      assert.equal(row.name, "node");
      assert.equal(row.id, 42);
      const summary = JSON.parse(read("daemon-summary.json"));
      assert.equal(summary.health.ok, true);
      assert.equal(summary.health.data.status, "running");
      assert.equal(summary.health.data.monitoring_ready, true);
      assert.equal(summary.projects.projectCount, 2);
      assert.equal(summary.projects.taskCount, null);
      assert.equal(summary.projects.projectsOk, true);
      assert.equal(summary.projects.monitoringReady, true);
    }
  });
