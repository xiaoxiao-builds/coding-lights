// Rust's test binary supplies the real lease, supervision, child groups and EOF
// pipes. Only process metadata is synthetic. Transport, sockets and locks are real.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import dgram from "node:dgram";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { acquireMacosClaudePublisherLease } from "../../src/macos/monitor-supervisor.mjs";

const checkout = fileURLToPath(new URL("../../../../", import.meta.url));
const directory = fs.mkdtempSync("/private/tmp/cl-lifecycle-");
const project = path.join(directory, "projects", "sample");
const runtime = path.join(directory, "runtime");
const daemonEntry = "packages/daemon/dist/server.js";
const monitorEntry = "packages/platform/src/macos/monitor-supervisor.mjs";
const ipc = path.join(directory, "grok-wake-v2/w.sock");
const ids = (role) => {
  const list = path.join(directory, role);
  return fs.existsSync(list) ? fs.readFileSync(list, "utf8").trim().split("\n").map(Number) : [];
};
const alive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === "ESRCH") return false; throw e; }
};
async function until(label, check, timeout = 15000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error("Timed out waiting for " + label);
}
function entry(relative, role, body) {
  const file = path.join(runtime, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'import fs from "node:fs";\n' +
    'fs.appendFileSync(' + JSON.stringify(path.join(directory, role)) + ', process.pid + "\\n");\n' + body);
}
const upstream = (relative) => JSON.stringify(pathToFileURL(path.join(checkout, relative)).href);
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "README.md"), "synthetic fixture");
fs.writeFileSync(path.join(directory, "runtime.json"), '{"schemaVersion":1}', { mode: 0o600 });
fs.mkdirSync(runtime);
fs.writeFileSync(path.join(runtime, "package.json"), '{"type":"module"}');
// A long, unrelated line must not hide the real readiness message or close stdout.
entry(daemonEntry, "daemons", 'process.stdout.write("x".repeat(8192) + "listening\\n");\n' +
  'process.argv[1] = ' + JSON.stringify(path.join(checkout, daemonEntry)) +
  '; await import(' + upstream(daemonEntry) + ');');
entry(monitorEntry, "monitors",
  'const { runFixtureMonitor } = await import(' + JSON.stringify(new URL("./app-monitor.mjs", import.meta.url).href) +
  '); await runFixtureMonitor(); process.exit(0);');

const udp = dgram.createSocket("udp4");
udp.bind(0, "127.0.0.1"); await once(udp, "listening");
const leasePort = udp.address().port;
udp.close(); await once(udp, "close");
let foreignRequests = 0;
const foreign = net.createServer((socket) => { foreignRequests++; socket.destroy(); });
foreign.listen(0, "127.0.0.1"); await once(foreign, "listening");
const port = foreign.address().port;
const url = "http://127.0.0.1:" + port;
const token = () => fs.readFileSync(path.join(directory, "daemon-access-token"), "utf8").trim();
const owners = [];
function startOwner() {
  const child = spawn(process.argv[2], ["--ignored", "--exact", "backend_supervisor::tests::isolated_app_host", "--nocapture"], {
    env: { HOME: directory, TMPDIR: directory, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      CODING_LIGHT_RUNTIME_PROFILE: process.env.CODING_LIGHT_RUNTIME_PROFILE,
      CODING_LIGHT_ACCESS_TOKEN: "",
      CODING_LIGHT_NODE_BIN: process.execPath, CODING_LIGHT_RUNTIME_ROOT: runtime, CODING_LIGHT_APP_SUPPORT_DIR: directory,
      CODING_LIGHT_PROJECT_SEARCH_ROOTS: path.dirname(project), CL_FIXTURE_PORT: String(port),
      CL_FIXTURE_LEASE: "127.0.0.1:" + leasePort },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const owner = { child, closed: once(child, "close"), output: "" };
  child.stdout.on("data", (chunk) => { owner.output = (owner.output + chunk).slice(-2000); });
  owners.push(owner);
  return owner;
}
async function projects() {
  try {
    const response = await fetch(url + "/projects", { headers: { Authorization: "Bearer " + token() },
      redirect: "error", signal: AbortSignal.timeout(600) });
    return (await response.json()).data ?? [];
  } catch { return []; }
}
const hasClaude = (rows) => rows.some((p) => p.tasks?.some((t) => t.task_id.startsWith("claude-cli-process-220-")));
try {
  const first = startOwner();
  await until("foreign port rejection", () => {
    first.child.stdin.write("status\n");
    return first.output.includes("STATUS port-occupied");
  });
  assert.equal(foreignRequests, 0); assert.deepEqual(ids("monitors"), []);
  foreign.close(); await once(foreign, "close");
  await until("first Claude publication and wake", async () => hasClaude(await projects()) && fs.existsSync(ipc));
  const oldMonitor = ids("monitors").at(-1);
  const oldDaemon = ids("daemons").at(-1);
  const socket = new WebSocket(url.replace("http:", "ws:") + "/stream", ["coding-lights", "coding-lights.auth." + token()]);
  await once(socket, "open", { signal: AbortSignal.timeout(3000) });
  const disconnected = once(socket, "close", { signal: AbortSignal.timeout(12000) });
  first.child.stdin.write("hide\n");
  await until("hidden owner", () => first.output.includes("HIDDEN"));
  assert.equal(socket.readyState, WebSocket.OPEN);
  assert.ok(hasClaude(await projects()));
  await assert.rejects(acquireMacosClaudePublisherLease({ supportDirectory: directory }), /lock|owned/);
  const wake = net.createConnection(ipc);
  wake.on("error", () => {});
  await once(wake, "connect");
  first.child.kill("SIGKILL");
  await first.closed;
  const second = startOwner(); // Do not wait for either orphan or its locks.
  await disconnected;
  wake.destroy();
  await until("immediate reopen and orphan drain", async () => !alive(oldMonitor) && !alive(oldDaemon)
    && ids("monitors").length >= 2 && hasClaude(await projects()) && fs.existsSync(ipc));
  assert.equal(ids("daemons").filter(alive).length, 1);
  assert.equal(ids("monitors").filter(alive).length, 1);
  const response = await fetch(url + "/event", { method: "POST",
    headers: { Authorization: "Bearer " + token(), "Content-Type": "application/json" },
    body: JSON.stringify({ project_id: "receipt-fixture", agent: "grok-build", task_id: "grok-build-hook-fixture",
      status: "running", source: "grok_build_hook_activity", platform: "macos" }) });
  assert.equal(response.status, 200);
  assert.ok((await projects()).some((p) => p.project_id === "receipt-fixture"));
  const lastMonitor = ids("monitors").at(-1);
  process.kill(ids("daemons").at(-1), "SIGKILL");
  await until("fresh daemon state and monitor reconciliation", async () => {
    const rows = await projects();
    return !alive(lastMonitor) && hasClaude(rows) && !rows.some((p) => p.project_id === "receipt-fixture");
  });
  const stableDaemon = ids("daemons").at(-1);
  const beforeMonitorCrash = ids("monitors").at(-1);
  process.kill(beforeMonitorCrash, "SIGKILL");
  await until("monitor-only recovery", async () => {
    if (ids("monitors").at(-1) === beforeMonitorCrash || alive(beforeMonitorCrash)) return false;
    try {
      const temporary = await acquireMacosClaudePublisherLease({ supportDirectory: directory });
      temporary.close();
      return false;
    } catch (error) {
      if (!/owned|lock/.test(error.message)) throw error;
    }
    const probe = net.createConnection(ipc);
    try { await once(probe, "connect"); return true; } catch { return false; } finally { probe.destroy(); }
  });
  assert.deepEqual(ids("daemons").filter(alive), [stableDaemon]);
  assert.equal(ids("monitors").filter(alive).length, 1);
  second.child.stdin.end("quit\n");
  const exit = await Promise.race([second.closed, delay(12_000, "timeout", { ref: false })]);
  assert.deepEqual(exit, [0, null]);
  assert.deepEqual([...ids("daemons"), ...ids("monitors")].filter(alive), []);
  assert.equal(fs.existsSync(ipc), false);
  const released = await acquireMacosClaudePublisherLease({ supportDirectory: directory });
  released.close();
  // A direct invocation has no parent-pipe contract. Its stdin can be closed
  // before readiness and either supported signal must still drain the server.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const direct = spawn(process.execPath, [path.join(checkout, daemonEntry)], {
      cwd: checkout,
      env: { HOME: directory, TMPDIR: directory, CODING_LIGHT_APP_SUPPORT_DIR: directory,
        CODING_LIGHT_DAEMON_PORT: String(port), CODING_LIGHT_RUNTIME_PROFILE: process.env.CODING_LIGHT_RUNTIME_PROFILE },
      stdio: ["pipe", "ignore", "inherit"],
    });
    const closed = once(direct, "close");
    try {
      direct.stdin.end();
      await until("standalone daemon readiness with closed stdin", async () => {
        try {
          const response = await fetch(url + "/health", { headers: { Authorization: "Bearer " + token() },
            signal: AbortSignal.timeout(600) });
          return response.ok && (await response.json()).status === "running";
        } catch { return false; }
      });
      direct.kill(signal);
      assert.deepEqual(await Promise.race([closed, delay(5000, "timeout", { ref: false })]), [0, null]);
    } finally {
      if (direct.exitCode === null && direct.signalCode === null) direct.kill("SIGKILL");
      await closed;
    }
  }
  const probe = dgram.createSocket("udp4");
  probe.bind(leasePort, "127.0.0.1"); await once(probe, "listening"); probe.close();
} finally {
  if (foreign.listening) foreign.close();
  for (const owner of owners) {
    if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill("SIGKILL");
    await owner.closed;
  }
  await until("fixture children to exit", () => [...ids("daemons"), ...ids("monitors")].every((pid) => !alive(pid)));
  fs.rmSync(directory, { recursive: true, force: true });
}
