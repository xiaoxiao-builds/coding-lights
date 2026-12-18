import {createHash, randomBytes} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {approveConnector, ownsFile} from "./connectors/approval.mjs";
import {nodeSender} from "./connectors/sender.mjs";
import {manageOpenCode, preset} from "./connectors/opencode-install.mjs";
import {DEFAULT_PORT, decodeDesktopProjectsResponse, lifecycleStatuses, parseJsonWithoutDuplicateKeys, statusToColor, viewedReply} from "../packages/shared/dist/index.js";
import {connectorPath, loadLocalConnectors, parseConnector, readConnector, registerConnector}
  from "../packages/daemon/dist/adapters/connector.js";
import {resolveProjectIdentity} from "../packages/platform/src/shared/project-identity.mjs";
import {directLoopbackFetch, resolveDaemonAccessToken} from "../packages/platform/src/shared/daemon-loopback.mjs";

const limit = 16 * 1024;
const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const identifier = value => typeof value === "string" && /^[\w.:-]{1,256}$/u.test(value);
const decode = bytes => new TextDecoder("utf-8", {fatal: true}).decode(bytes);
const fields = new Set(["event", "session", "cwd", "completion", "tty"]);

export function observation(config, text) {
  const row = parseJsonWithoutDuplicateKeys(text);
  if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).some(k => !fields.has(k))
    || typeof row.event !== "string" || !Object.hasOwn(config.events, row.event) || !identifier(row.session)
    || typeof row.cwd !== "string" || !path.isAbsolute(row.cwd) || !fs.statSync(row.cwd).isDirectory()
    || (row.tty !== undefined && (typeof row.tty !== "string" || !/^(?:\/dev\/)?ttys\d{3,6}$/u.test(row.tty)))) {
    throw new Error("Invalid structured observation");
  }
  const status = config.events[row.event];
  const done = status === "waiting_confirm";
  if (done ? !identifier(row.completion) : row.completion !== undefined) throw new Error("Invalid result identity");
  const project = resolveProjectIdentity(row.cwd);
  if (!project) throw new Error("Invalid project");
  const task = digest(config.id, project.projectId, row.session);
  return {
    agent: config.id, source: "tool_lifecycle", platform: "macos", status,
    project_id: project.projectId, project_name: project.projectName, cwd: project.projectPath, task_id: task,
    ...(done ? {completion_id: digest(task, row.completion)} : {}),
    ...(row.tty ? {terminal_tty: row.tty.replace(/^\/dev\//u, ""), client_surface: "terminal"} : {}),
  };
}

async function check(config, report = console.log) {
  registerConnector(config);
  const {buildDaemonApp} = await import("../packages/daemon/dist/app.js");
  const accessToken = randomBytes(32).toString("base64url");
  const app = await buildDaemonApp({accessToken});
  const headers = {authorization: "Bearer " + accessToken};
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cl-example-"));
  async function verify(body, status) {
    const page = await app.inject({url: "/projects", headers: {...headers, origin: "tauri://localhost"}});
    const snapshot = decodeDesktopProjectsResponse(page.json());
    if (!snapshot?.tools.some(tool => tool.id === config.id)) throw new Error();
    const task = snapshot.data.flatMap(p => p.tasks).find(t => t.agent === body.agent && t.task_id === body.task_id);
    if (status === "inactive" ? !!task : task?.current_status !== status || task.current_color !== statusToColor(status)) {
      throw new Error();
    }
    return task;
  }
  async function expect(body, status) {
    const sent = await app.inject({method: "POST", url: "/event", headers, payload: body});
    if (sent.statusCode !== 200) throw new Error();
    return verify(body, status);
  }
  try {
    const start = Object.keys(config.events).find(name => config.events[name] === "running");
    for (const [event, status] of Object.entries(config.events)) {
      const observe = (name, completion) => observation(config, JSON.stringify({event: name, cwd, session: event, completion}));
      const payload = observe(event, status === "waiting_confirm" ? "result-1" : undefined);
      if (status === "inactive") await expect({...payload, status: "running"}, "running");
      const task = await expect(payload, status);
      report(event, status, task?.current_color ?? "removed");
      if (status === "waiting_approval" || status === "waiting_input") {
        const viewed = {agent: config.id, platform: "macos", project_id: task.project_id, task_id: task.task_id,
          ...viewedReply(task.generation)};
        const blocked = await app.inject({method: "POST", url: "/event", headers, payload: viewed});
        if (blocked.statusCode !== 409) throw new Error();
        await verify(payload, status);
      }
      if (status !== "waiting_confirm") continue;
      const sibling = observation(config, JSON.stringify({event, cwd, session: digest("sibling", event), completion: "result-1"}));
      await expect(sibling, "waiting_confirm");
      // Only the simulated desktop can confirm. A producer retry must stay quiet.
      const ack = {agent: config.id, platform: "macos", project_id: task.project_id, task_id: task.task_id,
        ...viewedReply(task.generation, task.completion_id)};
      await expect(ack, "confirmed");
      await verify(sibling, "waiting_confirm");
      await expect(payload, "confirmed");
      if (start) await expect(observe(start), "running");
      await expect(observe(event, "result-2"), "waiting_confirm");
      const stale = await app.inject({method: "POST", url: "/event", headers, payload: ack});
      if (stale.statusCode !== 409) throw new Error();
      await verify(payload, "waiting_confirm");
      report(event, "replay quiet, next reply yellow, stale receipt rejected, other session still yellow");
    }
    const mapped = new Set(Object.values(config.events));
    const missing = lifecycleStatuses.filter(status => !mapped.has(status));
    report("Offline checks passed for", [...mapped].join(", "));
    if (missing.length) report("Not mapped by this connector", missing.join(", "));
    report("Still unverified in the host: event delivery, automatic read receipts and exact session navigation.");
    report("Ask the owner before enabling a connector or changing host settings.");
  } finally {
    await app.close();
    fs.rmdirSync(cwd);
  }
}

function manifest(filename) {
  const info = fs.lstatSync(filename);
  if (!info.isFile() || info.size > limit) throw new Error("Invalid manifest");
  return parseConnector(decode(fs.readFileSync(filename)));
}

async function stdin() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > limit) throw new Error("Input too large");
    chunks.push(chunk);
  }
  return decode(Buffer.concat(chunks));
}

export async function sendObservation(id, support, text, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || Buffer.byteLength(text) > limit) throw new Error();
  const payload = observation(readConnector(support, id), text);
  const token = resolveDaemonAccessToken({env: {CODING_LIGHT_ACCESS_TOKEN_FILE: path.join(support, "daemon-access-token")}});
  const response = await directLoopbackFetch("http://127.0.0.1:" + port + "/event", {
    method: "POST", timeoutMs: 1000, headers: {"Content-Type": "application/json", Authorization: "Bearer " + token},
    body: JSON.stringify(payload),
  });
  if (!response.ok || !(await response.json()).ok) throw new Error();
}

async function main([action, value, profile, ...extra]) {
  if (extra.length) throw new Error();
  if (action === "hardware") {
    const {hardware} = await import("./connectors/hardware.mjs");
    return hardware(value, profile);
  }
  if (action === "guide" && value === undefined) {
    process.stdout.write(fs.readFileSync(new URL("../docs/CONNECT.md", import.meta.url)));
    return;
  }
  if (action === "draft" && value && profile && !process.stdin.isTTY) {
    const events = parseJsonWithoutDuplicateKeys(await stdin());
    const text = JSON.stringify({version: 1, id: value, name: profile, events}, null, 2) + "\n";
    if (Buffer.byteLength(text) > limit) throw new Error();
    await check(parseConnector(text), console.error);
    return process.stdout.write(text);
  }
  if (action === "sender" && value && profile === undefined) {
    const config = manifest(value);
    await check(config, console.error);
    return process.stdout.write(nodeSender(config));
  }
  if (action === "check" && profile === undefined) {
    const example = new URL("../skills/coding-lights-platform-parity/references/connector.example.json", import.meta.url);
    return check(manifest(value ?? fileURLToPath(example)));
  }
  if (action === "opencode" && profile === undefined && value === "check") return check(manifest(preset));
  if (process.platform !== "darwin") throw new Error();
  const home = os.userInfo().homedir;
  const appSupport = path.join(home, "Library/Application Support/CodingLights");
  if (action === "opencode" && profile === undefined && (value === "enable" || value === "disable")) {
    const config = manifest(preset);
    if (value === "enable") {
      loadLocalConnectors(appSupport);
      await check(config);
    }
    manageOpenCode(value, home, appSupport, config);
    console.log("Quit and reopen Coding Lights and OpenCode to apply the change.");
    return;
  }
  if (!value || !profile) throw new Error();
  const installed = profile === "installed";
  const support = installed ? appSupport : profile;
  if (action === "enable") {
    const config = manifest(value);
    loadLocalConnectors(support);
    await check(config);
    approveConnector(support, config);
    console.log("Enabled on next app launch. No host settings changed.");
    return;
  }
  if (action === "disable") {
    // A damaged or obsolete mapping cannot be parsed. Only remove its own private copy.
    const filename = connectorPath(support, value);
    if (!ownsFile(filename)) throw new Error();
    fs.unlinkSync(filename);
    console.log("Local approval removed. Restart the app to forget the tool.");
    return;
  }
  if (action !== "send" || process.stdin.isTTY) throw new Error();
  await sendObservation(value, support, await stdin(), installed ? 8765 : DEFAULT_PORT);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    // Never echo host input, file contents, paths or credentials.
    console.error(process.argv[2] === "hardware"
      ? "Hardware output unavailable. See connect hardware guide."
      : "Connector rejected. Check the app version, file ownership and event mapping. See connect guide.");
    process.exitCode = 1;
  });
}
