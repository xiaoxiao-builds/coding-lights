import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { vi, afterEach, beforeEach, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import {
  completionJumpCanAcknowledgeTask, currentVisibleReply, foregroundTargets, projectSignals,
  isExtensionTool, listToolDescriptors, registerToolDescriptor, __resetToolDescriptorsForTests,
  decodeDaemonWebSocketMessage, decodeDesktopProjectsResponse, type PostEventPayload,
} from "@coding-lights/shared";
import { readDesktopProjects } from "../../../apps/desktop/src/daemon-health.js";
import { projectAgentDisplayTasks, formatDelegatedAgentsSuffix } from "../../../apps/desktop/src/agent-group-visibility.js";
import { buildViewedTaskAcknowledgement } from "../../../apps/desktop/src/jump-acknowledgement.js";
import { useTestRuntime } from "./__tests__/event-factory.js";
import { buildDaemonApp } from "./app.js";
import { MAX_WEBSOCKET_BUFFERED_BYTES } from "./websocket.js";

const token = "A".repeat(43);
const native = { authorization: `Bearer ${token}`, host: "localhost" };
const desktop = { ...native, origin: "tauri://localhost" };
const lease = { ...native, "x-coding-lights-watcher-lease": "codex-macos" };
const { runtime, setTaskObservedAtForTests } = useTestRuntime();
let app: FastifyInstance;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  app = await buildDaemonApp({ runtime: runtime(), accessToken: token });
  await app.ready();
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await app.close();
  __resetToolDescriptorsForTests();
});

async function stream() {
  const frames: string[] = [];
  const socket = await app.injectWS("/stream", {
    headers: { ...desktop, "sec-websocket-protocol": `coding-lights, coding-lights.auth.${token}` },
  }, { onInit: ws => ws.on("message", data => frames.push(data.toString())) });
  sockets.push(socket);
  const snapshot = async () => {
    const body = decodeDesktopProjectsResponse(await (await readPage("/projects")).json());
    expect(body).not.toBeNull();
    // Drain the in-memory socket, including any completion sent after its snapshot.
    await new Promise<void>(resolve => setImmediate(resolve));
    const messages = frames.map(decodeDaemonWebSocketMessage);
    expect(messages).not.toContain(null);
    const last = messages.filter(frame => frame?.type === "projects_snapshot").at(-1);
    expect(last).toMatchObject({global_color: body!.global_color, revision: body!.revision, daemon_epoch: body!.daemon_epoch});
    expect(last?.projects).toEqual(body!.data);
    expect(last?.tools).toEqual(body!.tools);
    expect(last?.tool_states ?? []).toEqual(body!.tool_states ?? []);
    return body!;
  };
  const notices = () => frames.map(decodeDaemonWebSocketMessage)
    .flatMap(frame => frame?.type === "project_status_updated" ? [frame.project.project_id] : []);
  return { frames, socket, snapshot, notices };
}

async function post(payload: PostEventPayload) {
  const res = await app.inject({ method: "POST", url: "/event", headers: native, payload });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.body).not.toMatch(/"(?:snapshot|projects|tasks|opaque_jump_handle|tool_states)"\s*:/);
  return res.json().data;
}

const readPage = async (url: string) => {
  const res = await app.inject({ url, headers: desktop });
  return new Response(res.body, { status: res.statusCode });
};

it("projects all four providers through authenticated REST and WebSocket while preserving Codex reconciliation", async () => {
  const { frames } = await stream();
  const events: PostEventPayload[] = [
    { agent: "claude-code", source: "claude_code_user_prompt_submit_hook", project_id: "claude", task_id: "session", status: "running" },
    { agent: "codex-desktop", source: "codex_hook_user_prompt_submit", project_id: "codex", status: "running",
      task_id: "00000006-0000-4000-8000-000000000006", client_surface: "terminal", terminal_tty: "ttys003",
      codex_process_instance: "42:1796365586180", timestamp: new Date().toISOString().replace("Z", "000001Z") },
    { agent: "grok-build", source: "grok_build_hook_activity", project_id: "grok-build", task_id: "grok-build-hook-fixture", status: "running" },
    { agent: "antigravity", source: "antigravity_watcher", project_id: "antigravity", task_id: "conversation",
      status: "waiting_input", cwd: "/fixture/antigravity", client_surface: "desktop" },
  ];
  let lastRevision = 0;
  for (const event of events) {
    const before = frames.length;
    expect((await post({ ...event, platform: "macos" })).state_changed).toBe(true);
    const rest = await readPage("/projects");
    const body = await rest.text();
    const decoded = decodeDesktopProjectsResponse(JSON.parse(body));
    expect(decoded?.data.flatMap(p => p.tasks).map(t => t.agent)).toContain(event.agent);
    expect(decoded!.revision).toBeGreaterThan(lastRevision);
    lastRevision = decoded!.revision;
    await expect.poll(() => frames.slice(before).some(f => JSON.parse(f).type === "projects_snapshot")).toBe(true);
    const messages = frames.slice(before).map(decodeDaemonWebSocketMessage);
    expect(messages).not.toContain(null);
    const snapshot = messages.find(m => m?.type === "projects_snapshot");
    expect(snapshot).toMatchObject({ projects: decoded!.data, global_color: decoded!.global_color, revision: lastRevision, daemon_epoch: decoded!.daemon_epoch });
    expect([body, ...frames].join("")).not.toMatch(/"codex_(?:hook_session|process_instance)"|"watcher_leases"|"acknowledged_completions"|"grok_build_hook_transport"/);
  }
  const baseline = await (await readPage("/projects")).text();
  const result = await app.inject({ url: "/projects", headers: lease });
  expect(result.json().data.flatMap((p: { tasks: unknown[] }) => p.tasks)).toContainEqual(expect.objectContaining({
    codex_process_instance: "42:1796365586180", codex_hook_session: true,
  }));
  expect(result.json().watcher_leases).toContain("codex-macos");
  const diagnostic = await app.inject({ url: "/projects", headers: native });
  expect(diagnostic.json().watcher_leases).toContain("codex-macos");
  expect(diagnostic.body).not.toMatch(/"codex_(?:hook_session|process_instance)"/);
  expect((await app.inject({ url: "/projects", headers: { ...lease, origin: desktop.origin } })).statusCode).toBe(403);
  expect((await post({ ...events[2], platform: "macos" })).state_changed).toBe(false);
  expect(await (await readPage("/projects")).text()).toBe(baseline);
  const initial = await stream();
  expect(initial.frames.find(f => JSON.parse(f).type === "projects_snapshot")).toBe(frames.filter(f => JSON.parse(f).type === "projects_snapshot").at(-1));
});

it("projects host, workspace, terminal and conversation evidence before the desktop groups its rows", async () => {
  const process = { agent: "grok-build", source: "grok_build_macos_watcher", platform: "macos", status: "idle",
    project_id: "fixture", cwd: "/fixture", task_id: `grok-build-macos-process-100-${"a".repeat(32)}` } as const;
  await post({ ...process, client_surface: "terminal", terminal_tty: "ttys010" });
  await post({ ...process, task_id: `grok-build-workspace-${"b".repeat(32)}`, source: "grok_build_workspace_watcher", project_id: "workspace-fixture" });
  await post({ ...process, task_id: "grok-build-hook-fixture", source: "grok_build_hook_activity", status: "running" });
  const snapshot = decodeDesktopProjectsResponse(await (await readPage("/projects")).json())!;
  const tasks = snapshot.data.flatMap(project => project.tasks);
  expect(tasks).toContainEqual(expect.objectContaining({task_id: process.task_id, row_kind: "project_presence", group_label: "Grok Build CLI"}));
  expect(tasks).toContainEqual(expect.objectContaining({source: "grok_build_workspace_watcher", row_kind: "host_presence"}));
  expect(tasks).toContainEqual(expect.objectContaining({source: "grok_build_hook_activity", row_kind: "session"}));
});

it("keeps oversized initial and broadcast snapshots on the same socket and atomically recovers the latest pages", async () => {
  const largeEvent = (i: number): PostEventPayload => ({
    project_id: `project-${i}`, task_id: `grok-build-hook-${i}`, agent: "grok-build", source: "grok_build_hook_activity", platform: "macos",
    cwd: "/fixture/" + "路".repeat(680) + i, project_name: "项目标题".repeat(25) + i, status: "running",
  });
  for (let i = 0; i < 65; i++) await post(largeEvent(i));
  const before = decodeDesktopProjectsResponse(await (await readPage("/projects")).json())!;
  expect(before.data).toHaveLength(65);
  const full = JSON.stringify({ type: "projects_snapshot", tools: before.tools, projects: before.data, quotas: before.quotas,
    global_color: before.global_color, daemon_epoch: before.daemon_epoch, revision: before.revision });
  expect(Buffer.byteLength(full)).toBeGreaterThan(MAX_WEBSOCKET_BUFFERED_BYTES);
  const { frames, socket } = await stream();
  const stale = { type: "snapshot_stale", daemon_epoch: before.daemon_epoch, revision: before.revision };
  expect(frames.map(decodeDaemonWebSocketMessage)).toContainEqual(stale);
  const paths: string[] = [];
  const recovered = await readDesktopProjects(async url => {
    paths.push(url);
    if (paths.length === 2) await post({ ...largeEvent(65), source: "grok_build_hook_attention", status: "waiting_input" });
    return readPage(url);
  });
  const after = decodeDesktopProjectsResponse(await (await readPage("/projects")).json())!;
  expect(recovered).toEqual({ connected: true, snapshot: after });
  expect(after.data).toHaveLength(66);
  expect(after.global_color).toBe("yellow");
  expect(after.revision).toBeGreaterThan(before.revision);
  expect(paths).toEqual(["/projects?cursor=0&limit=64", `/projects?cursor=64&limit=64&revision=${before.revision}`,
    `/projects?cursor=64&limit=64&revision=${after.revision}`]);
  expect(frames.map(decodeDaemonWebSocketMessage)).toContainEqual({ ...stale, revision: after.revision });
  expect(frames.map(decodeDaemonWebSocketMessage)).not.toContain(null);
  expect(socket.readyState).toBe(socket.OPEN);
});

it.each(["limit=0", "limit=65", "cursor=-1", "cursor=1.2", "revision=9007199254740992",
  "limit=1&limit=2", "limit=1&extra=0", "revision=2e1", "renew=0"])("rejects invalid desktop query %s", async query => {
  expect((await readPage("/projects?" + query)).status).toBe(400);
});

const conversation = "00000006-0000-4000-8000-000000000006";
const project = {project_id: "repo", platform: "macos"} as const;
const clock = (base = Date.now() - 1000) =>
  (offset: number) => new Date(base + offset).toISOString().replace("Z", "000001Z");
const fixtureTool = {id: "fixture-cli", aliases: [], capabilities: ["delegation"],
  display_name: "Fixture Studio", short_label: "FS", delegation_label: "Fixture Runner"};
const registerFixture = () => registerToolDescriptor(fixtureTool);
const extensions = listToolDescriptors().filter(tool => isExtensionTool(tool.id));

it.each([
  ["claude-code", "claude_code_user_prompt_submit_hook", "claude_code_stop_hook", "claude_code_attention_hook"],
  ["grok-build", "grok_build_hook_activity", "grok_build_hook_stop", "grok_build_hook_attention"],
  ["antigravity", "antigravity_hook_pre_invocation", "antigravity_hook_stop", "antigravity_watcher"],
  ...[fixtureTool, ...extensions].map(({id}) => [id, "tool_lifecycle", "tool_lifecycle", "tool_lifecycle"]),
])("%s distinguishes delegated completion, tool visibility and an independent reply", async (agent, start, stop, wait) => {
  if (agent === fixtureTool.id) registerFixture();
  const timestamp = clock();
  const {snapshot, notices} = await stream();
  const parent = {...project, agent: "codex-desktop", task_id: conversation, client_surface: "desktop",
    source: "codex_hook_user_prompt_submit", status: "running", timestamp: timestamp(0)} as const;
  await post(parent);
  const owner = (await snapshot()).data[0].tasks[0];
  const prefix = agent === "grok-build" ? "grok-build-hook-" : "session-";
  const done = {source: stop, status: agent === "claude-code" ? "completed" : "waiting_confirm"};
  const child = {...project, agent, task_id: prefix + "worker", ...(agent === "antigravity" ? {client_surface: "desktop" as const} : {})};
  const delegated = {...child, orchestrator_agent: parent.agent, delegation_origin: "agent_executor"} as const;
  const begin = async (task_id: string) => {
    await post({...delegated, task_id, source: start, status: "running", timestamp: timestamp(1)});
    const current = await snapshot();
    expect(current.global_color).toBe("green");
    expect(current.data[0].tasks).toEqual([{...owner, delegated_agents: [agent]}]);
  };
  await begin(child.task_id);
  await post({...delegated, ...done, timestamp: timestamp(2)});
  expect((await snapshot()).data[0].tasks).toEqual([owner]);
  const task_id = prefix + "blocker";
  await begin(task_id);
  if (agent === "antigravity") {
    const res = await app.inject({url: "/projects", headers: {...native, "x-coding-lights-watcher-lease": "antigravity-macos"}});
    const row = res.json().data[0].tasks.find((t: {task_id: string}) => t.task_id === task_id);
    await post({...child, task_id, source: wait, status: "waiting_input", expected_generation: row.generation});
  } else {
    await post({...delegated, task_id, source: wait, status: "waiting_input", timestamp: timestamp(3)});
  }
  const blocked = await snapshot();
  const gated = agent === "antigravity" || start === "tool_lifecycle";
  const blocker = expect.objectContaining({task_id, current_status: "waiting_input"});
  expect(blocked.global_color).toBe(gated ? "green" : "yellow");
  if (gated) expect(blocked.data[0].tasks).toEqual([owner]);
  else expect(blocked.data[0].tasks).toContainEqual(blocker);
  expect(notices()).toEqual([]);
  const independent = {...child, task_id: prefix + "independent", project_id: "other"};
  await post({...independent, source: start, status: "running", timestamp: timestamp(4)});
  const open = await snapshot();
  expect(open.global_color).toBe("yellow");
  expect(open.data.flatMap(p => p.tasks)).toContainEqual(blocker);
  expect(notices()).toEqual([]);
  await post({...independent, ...done, timestamp: timestamp(5)});
  const tasks = (await snapshot()).data.flatMap(p => p.tasks);
  expect(tasks).toContainEqual(expect.objectContaining({task_id: independent.task_id, current_status: done.status, current_color: "yellow"}));
  expect(notices()).toEqual(["other"]);
});

it("keeps the last observed equal-priority request as representative without rebroadcasting repeats", async () => {
  const {snapshot, frames} = await stream();
  const a = {...project, agent: "grok-build", source: "grok_build_hook_activity",
    task_id: "grok-build-hook-first", status: "running"} as const;
  const b = {...a, task_id: "grok-build-hook-second"};
  await post(a);
  await post(b);
  await snapshot();
  const count = frames.length;
  for (const event of [a, b, a, b]) expect((await post(event)).state_changed).toBe(false);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(frames).toHaveLength(count);
  const approval = {...a, source: "grok_build_hook_attention", status: "waiting_approval"};
  vi.useFakeTimers({toFake: ["Date"]});
  try {
    await post(approval);
    vi.setSystemTime(Date.now() + 10);
    const input = await post({...b, source: "grok_build_hook_attention", status: "waiting_input"});
    expect(input.project_status).toBe("waiting_input");
    vi.setSystemTime(Date.now() + 10);
    expect((await post(approval)).project_status).toBe("waiting_approval");
  } finally {
    vi.useRealTimers();
  }
});

it("publishes an expired session even when the next observation repeats an unchanged task", async () => {
  const {snapshot, notices, frames} = await stream();
  const live = {...project, agent: "grok-build", source: "grok_build_hook_activity",
    task_id: "grok-build-hook-live", status: "running"} as const;
  const stale = {...live, task_id: "grok-build-hook-stale"};
  await post(stale);
  await post(live);
  expect((await snapshot()).data[0].tasks).toHaveLength(2);
  expect(setTaskObservedAtForTests(stale.project_id, stale.task_id, stale.agent, Date.now() - 3600_000)).toBe(true);
  const before = frames.length;
  expect((await post(live)).state_changed).toBe(false);
  expect((await snapshot()).data[0].tasks.map(task => task.task_id)).toEqual([live.task_id]);
  await post(live);
  await snapshot();
  expect(frames.slice(before)).toHaveLength(1);
  expect(notices()).toEqual([]);
});

it.each([false, true])("ignores a dismissed worker's late completion, including after its parent stops (%s)", async parentStops => {
  const {id: agent} = registerFixture();
  const {snapshot, notices} = await stream();
  const time = clock();
  const parent = {...project, agent: "codex-desktop", task_id: conversation, client_surface: "desktop"} as const;
  await post({...parent, source: "codex_hook_user_prompt_submit", status: "running", timestamp: time(0)});
  const owner = (await snapshot()).data[0].tasks[0];
  const own = {...project, agent, task_id: "own", source: "tool_lifecycle"} as const;
  const worker = {...own, task_id: "worker", client_surface: "unknown",
    orchestrator_agent: owner.agent, delegation_origin: "agent_executor"} as const;
  await post({...own, status: "running"});
  await post({...worker, status: "running"});
  const dismiss = await app.inject({method: "POST", url: "/agent-group-action", headers: native, payload: {agent, action: "dismiss"}});
  expect(dismiss.statusCode).toBe(200);
  expect((await snapshot()).data[0].tasks).toEqual([owner]);

  if (parentStops) {
    await post({...worker, status: "running"});
    await post({...parent, source: "codex_hook_interrupt", status: "idle", timestamp: time(5)});
  }
  const before = await snapshot();
  const late = await post({...worker, status: "waiting_confirm"});
  const quiet = await snapshot();
  expect(quiet.data).toEqual(before.data);
  expect(quiet.global_color).toBe("green");
  expect(notices()).toEqual([]);
  expect(late.task_completed).toBe(false);

  await post({...own, status: "waiting_confirm"});
  const next = await snapshot();
  expect(next.global_color).toBe("yellow");
  expect(next.data[0].tasks.map(task => task.task_id).sort()).toEqual([conversation, own.task_id]);
  expect(notices()).toEqual([project.project_id]);
});

it("keeps a delegated Codex process distinct from its hook and a user's independent turn", async () => {
  const {snapshot, notices} = await stream();
  const timestamp = clock();
  const parent = {...project, agent: "antigravity", task_id: "parent", client_surface: "desktop",
    status: "running", source: "antigravity_hook_pre_invocation", timestamp: timestamp(0)} as const;
  await post(parent);
  const owner = (await snapshot()).data[0].tasks[0];
  const worker = {...project, agent: "codex-desktop", orchestrator_agent: parent.agent, delegation_origin: "agent_executor"} as const;
  await post({...worker, source: "codex-cli-adapter", task_id: "codex-cli-process-42-0123456789abcdef", status: "idle"});
  const running = await snapshot();
  expect(running.data[0].tasks).toEqual([{...owner, delegated_agents: [worker.agent]}]);
  const hook = {...worker, task_id: conversation, client_surface: "unknown", codex_turn_id: "a".repeat(64)} as const;
  await post({...hook, source: "codex_hook_stop", status: "waiting_confirm", timestamp: timestamp(1)});
  expect(await snapshot()).toEqual(running);
  await post({...hook, source: "codex_hook_pre_tool_use", status: "waiting_input", timestamp: timestamp(2)});
  expect((await snapshot()).global_color).toBe("green");
  const independent = {...project, agent: worker.agent, task_id: "00000008-0000-4000-8000-000000000008",
    client_surface: "desktop", codex_turn_id: "b".repeat(64)} as const;
  await post({...independent, source: "codex_hook_user_prompt_submit", status: "running", timestamp: timestamp(3)});
  const opened = await snapshot();
  expect(opened.global_color).toBe("yellow");
  expect(opened.data[0].tasks).toContainEqual(expect.objectContaining({task_id: conversation, current_status: "waiting_input"}));
  expect(notices()).toEqual([]);
});

it("resolves each Anti conversation independently and never confirms the one left behind", async () => {
  const {snapshot} = await stream();
  const time = clock();
  const base = {...project, agent: "antigravity", client_surface: "desktop"} as const;
  const ids = [conversation, "00000008-0000-4000-8000-000000000008"];
  for (const task_id of ids) {
    await post({...base, task_id, source: "antigravity_hook_pre_invocation", status: "running", timestamp: time(0)});
    await post({...base, task_id, source: "antigravity_hook_stop", status: "waiting_confirm",
      antigravity_execution_num: 1, timestamp: time(1)});
  }
  for (const id of ids) {
    const current = (await snapshot()).data[0];
    const task = current.tasks.find(t => t.task_id === id)!;
    const handle = task.opaque_jump_handle!;
    const res = await app.inject({method: "POST", url: "/resolve-jump-target", headers: desktop,
      payload: {opaque_jump_handle: handle}});
    const plan = res.json().data;
    expect(plan).toMatchObject({kind: "ax_focus", handle, detail: id, planned_precision: "exact_session"});
    const receipt = {handle, actual_precision: "exact_session", action: "focused_antigravity_conversation", detail: id} as const;
    expect(completionJumpCanAcknowledgeTask(task, task, plan, {...receipt, detail: ids.find(other => other !== id) ?? null})).toBe(false);
    expect(completionJumpCanAcknowledgeTask(task, task, plan, {...receipt, actual_precision: "window"})).toBe(false);
    expect(completionJumpCanAcknowledgeTask(task, task, plan, receipt)).toBe(true);
    await post(buildViewedTaskAcknowledgement(current, task, "已查看"));
    const after = await snapshot();
    expect(after.global_color).toBe(id === ids[0] ? "yellow" : "green");
  }
});

it("ignores a late Anti stop from an older execution and its replay after completion", async () => {
  const {snapshot, notices} = await stream();
  const timestamp = clock();
  const base = {...project, agent: "antigravity", task_id: conversation, client_surface: "desktop"} as const;
  const stop = {...base, source: "antigravity_hook_stop", status: "waiting_confirm"};
  await post({...base, source: "antigravity_hook_pre_invocation", status: "running", timestamp: timestamp(0)});
  await post({...stop, status: "running", antigravity_execution_num: 2, timestamp: timestamp(1)});
  const running = await snapshot();
  expect(running.global_color).toBe("green");
  await post({...stop, antigravity_execution_num: 1, timestamp: timestamp(2)});
  expect(await snapshot()).toEqual(running);
  expect(notices()).toEqual([]);
  await post({...stop, antigravity_execution_num: 3, timestamp: timestamp(3)});
  const ready = await snapshot();
  expect(ready.global_color).toBe("yellow");
  await post({...stop, antigravity_execution_num: 3, timestamp: timestamp(4)});
  expect(await snapshot()).toEqual(ready);
  expect(notices()).toEqual([project.project_id]);
});

it("keeps a Codex desktop conversation in its project while tools work elsewhere", async () => {
  const {snapshot} = await stream();
  const timestamp = clock();
  const thread = {...project, agent: "codex-desktop", task_id: conversation, client_surface: "desktop",
    project_name: "Workspace", cwd: "/fixture/repo", codex_turn_id: "a".repeat(64)} as const;
  const elsewhere = {project_id: "output", project_name: "Output", cwd: "/fixture/output"};
  const submit = {source: "codex_hook_user_prompt_submit", status: "running"};
  await post({...thread, ...submit, timestamp: timestamp(0)});
  const tool = {...thread, ...elsewhere, source: "codex_hook_post_tool_use", status: "running"};
  await post({...tool, timestamp: timestamp(1)});
  const after = await snapshot();
  expect(after.data).toMatchObject([{project_id: thread.project_id, project_name: thread.project_name,
    repo_path: thread.cwd, tasks: [{task_id: conversation, cwd: thread.cwd, current_status: "running"}]}]);
  const jump = await app.inject({method: "POST", url: "/resolve-jump-target", headers: desktop,
    payload: {opaque_jump_handle: after.data[0].tasks[0].opaque_jump_handle}});
  expect(jump.json().data).toMatchObject({kind: "deep_link_uri", uri: `codex://threads/${conversation}`});

  await post({...tool, source: "codex_hook_pre_tool_use", status: "waiting_input", timestamp: timestamp(2)});
  expect((await snapshot()).data).toMatchObject([{project_id: thread.project_id, current_status: "waiting_input"}]);
  await post({...tool, timestamp: timestamp(3)});
  expect((await snapshot()).data).toMatchObject([{project_id: thread.project_id, current_status: "running"}]);

  await post({...thread, ...elsewhere, ...submit, codex_turn_id: "b".repeat(64), timestamp: timestamp(4)});
  expect((await snapshot()).data).toMatchObject([{project_id: elsewhere.project_id, project_name: elsewhere.project_name,
    tasks: [{task_id: conversation, cwd: elsewhere.cwd}]}]);
});

it("keeps a projectless Codex desktop conversation unlinked when a tool visits a repo", async () => {
  const {snapshot} = await stream();
  const timestamp = clock();
  const thread = {agent: "codex-desktop", task_id: conversation, client_surface: "desktop", platform: "macos"} as const;
  await post({...thread, project_id: "codex-desktop-unlinked", source: "codex_hook_user_prompt_submit",
    status: "running", timestamp: timestamp(0)});
  await post({...thread, ...project, cwd: "/fixture/repo", source: "codex_hook_post_tool_use",
    status: "running", timestamp: timestamp(1)});
  const {data} = await snapshot();
  expect(data).toMatchObject([{project_id: "codex-desktop-unlinked", tasks: [{task_id: conversation}]}]);
  expect(data[0].tasks[0].cwd).toBeUndefined();
});

it("confirms only the Codex thread reached after completion and stays quiet when its Stop retries", async () => {
  const {snapshot, notices} = await stream();
  const timestamp = clock();
  const other = "00000008-0000-4000-8000-000000000008";
  const thread = (task_id: string) => ({...project, agent: "codex-desktop", task_id,
    client_surface: "desktop", codex_turn_id: (task_id === other ? "a" : "b").repeat(64)} as const);
  const stop = (id: string) => ({...thread(id), source: "codex_hook_stop", status: "waiting_confirm", timestamp: timestamp(1)});
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  try {
    for (const id of [conversation, other]) {
      await post({...thread(id), source: "codex_hook_user_prompt_submit", status: "running", timestamp: timestamp(0)});
      await post(stop(id));
    }
    await vi.advanceTimersByTimeAsync(750);
    const alerts = (await snapshot()).data;
    expect(foregroundTargets(alerts).targets.thread_route?.sort()).toEqual([conversation, other].sort());
    const current = currentVisibleReply(alerts, alerts,
      {kind: "thread_route", id: conversation, observed_at: new Date().toISOString()})!;
    expect(current?.task.task_id).toBe(conversation);
    await post(buildViewedTaskAcknowledgement(current.project, current.task, "已查看"));
    await post(stop(conversation));
    await vi.advanceTimersByTimeAsync(750);
    const after = await snapshot();
    expect(after.global_color).toBe("yellow");
    expect(foregroundTargets(after.data).targets.thread_route).toEqual([other]);
    expect(after.data[0].tasks.find(task => task.task_id === conversation)?.current_status).toBe("confirmed");
    expect(notices()).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a temporary Codex stop and rejects the old receipt without disturbing a sibling", async () => {
  const {snapshot, notices, frames} = await stream();
  const timestamp = clock();
  const base = {...project, agent: "codex-desktop", task_id: conversation, client_surface: "desktop",
    codex_turn_id: "a".repeat(64)} as const;
  const stop = {...base, source: "codex_hook_stop", status: "waiting_confirm"};
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  try {
    await post({...base, task_id: "00000008-0000-4000-8000-000000000008", codex_turn_id: "c".repeat(64),
      source: "codex_hook_user_prompt_submit", status: "running", timestamp: timestamp(0)});
    const sibling = (await snapshot()).data[0].tasks[0];
    await post({...base, source: "codex_hook_user_prompt_submit", status: "running", timestamp: timestamp(0)});
    await post({...stop, timestamp: timestamp(1)});
    await vi.advanceTimersByTimeAsync(749);
    expect((await snapshot()).global_color).toBe("green");
    await post({...base, source: "codex_hook_pre_model_request", status: "running", timestamp: timestamp(2)});
    await vi.advanceTimersByTimeAsync(750);
    expect((await snapshot()).global_color).toBe("green");
    await post({...stop, timestamp: timestamp(3)});
    await vi.advanceTimersByTimeAsync(749);
    expect((await snapshot()).global_color).toBe("green");
    expect(notices()).toEqual([]);
    expect(frames.map(decodeDaemonWebSocketMessage).some(m => m?.type === "projects_snapshot" && m.global_color === "yellow")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const completed = (await snapshot()).data[0];
    expect(completed.current_color).toBe("yellow");
    expect(notices()).toEqual([project.project_id]);
    const old = buildViewedTaskAcknowledgement(completed, completed.tasks.find(t => t.task_id === conversation)!, "已查看");
    const next = {...base, codex_turn_id: "b".repeat(64)};
    await post({...next, source: "codex_hook_user_prompt_submit", status: "running", timestamp: timestamp(4)});
    await post({...stop, ...next, timestamp: timestamp(5)});
    await vi.advanceTimersByTimeAsync(750);
    const fresh = await snapshot();
    const reply = fresh.data[0].tasks.find(t => t.task_id === conversation);
    expect(reply?.current_status).toBe("waiting_confirm");
    expect(reply?.completion_id).not.toBe(old.completion_id);
    expect(fresh.data[0].tasks).toContainEqual(sibling);
    expect((await app.inject({method: "POST", url: "/event", headers: native, payload: old})).statusCode).toBe(409);
    expect(await snapshot()).toEqual(fresh);
    expect(notices()).toEqual([project.project_id, project.project_id]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([fixtureTool, ...extensions])("$id completes, navigates, acknowledges and delegates across both desktop transports", async entry => {
  const tool = entry.id === fixtureTool.id ? registerFixture() : entry;
  if (entry === fixtureTool) expect(tool).toMatchObject({thread_kind: "session", rail_label: "FS"});
  const {frames, snapshot, notices} = await stream();
  const base = {agent: tool.id, task_id: "s", project_id: "p", platform: "macos", source: "tool_lifecycle",
    client_surface: "terminal", terminal_tty: "ttys012"} as const;
  const resolve = async (handle: string) => (await app.inject({method: "POST", url: "/resolve-jump-target", headers: desktop,
    payload: {opaque_jump_handle: handle}})).json();
  const groupAction = async (action: string) => (await app.inject({method: "POST", url: "/agent-group-action", headers: desktop,
    payload: {agent: tool.id, action}})).json();
  await post({...base, status: "presence"});
  expect((await snapshot()).data[0].tasks[0].row_kind).toBe("host_presence");
  for (const status of ["idle", "running", "waiting_input", "running", "waiting_confirm"]) {
    await post({...base, status, ...(status === "waiting_confirm" ? {completion_id: "e".repeat(64)} : {})});
    const current = await snapshot();
    expect(current.data[0].tasks[0]).toMatchObject({row_kind: "session", current_status: status});
    expect(current.tools.find(entry => entry.id === tool.id)).toEqual(tool);
  }
  const {data: [project]} = await snapshot();
  const task = project.tasks[0];
  const display = projectAgentDisplayTasks(project.tasks, agent => agent);
  expect(display.groups.get(tool.id)?.terminalTasks[0].task).toBe(task);

  // Only the OS process table and native focus receipt are simulated.
  const exec = vi.spyOn(childProcess, "execFile");
  vi.stubEnv("CODING_LIGHT_PS_BIN", "/fixture/ps");
  exec.mockImplementation(((file: string, args: string[], _options: unknown, callback: (err: null, output: string) => void) => {
    expect(file).toBe("/fixture/ps");
    expect(args).toEqual(["-axo", "pid=,ppid=,state=,tty=,comm="]);
    callback(null, `1 0 S ?? /Applications/iTerm.app/Contents/MacOS/iTerm2\n2 1 S ttys012 /fixture/bin/${tool.id}`);
  }) as unknown as typeof childProcess.execFile);
  syncBuiltinESMExports();
  try {
    const {data: plan} = await resolve(task.opaque_jump_handle);
    expect(plan).toMatchObject({kind: "terminal_tty", handle: task.opaque_jump_handle, planned_precision: "exact_session",
      target_label: tool.display_name, detail: "ttys012", terminalApp: "iterm2"});
    const result = {handle: plan.handle, action: "focused_terminal_session", detail: "ttys012", actual_precision: "exact_session"} as const;
    expect(completionJumpCanAcknowledgeTask(task, task, plan, result)).toBe(true);
    await post(buildViewedTaskAcknowledgement(project, task, "已查看"));
  } finally {
    exec.mockRestore();
    syncBuiltinESMExports();
    vi.unstubAllEnvs();
  }
  const confirmed = await snapshot();
  expect(confirmed.global_color).toBe("green");
  expect(confirmed.data[0].tasks[0].current_status).toBe("confirmed");
  expect(await resolve(task.opaque_jump_handle)).toMatchObject({ok: false, stale: true});
  await post({...base, status: "waiting_confirm", completion_id: task.completion_id});
  expect(await snapshot()).toEqual(confirmed);
  expect(notices()).toEqual(["p"]);
  await post({...base, status: "inactive", expected_generation: confirmed.data[0].tasks[0].generation});
  expect((await snapshot()).data).toEqual([]);
  expect(await groupAction("dismiss")).toMatchObject({ok: true});
  expect((await snapshot()).tool_states).toContainEqual({agent: tool.id, dismissed: true});
  await post({...base, status: "running"});
  expect((await snapshot()).data[0].tasks[0].agent).toBe(tool.id);
  await post({...base, status: "inactive"});
  await post({project_id: "p", task_id: "parent", agent: "antigravity", platform: "macos", cwd: "/fixture",
    source: "antigravity_watcher", client_surface: "desktop", status: "running"});
  const worker = {...base, task_id: "worker", terminal_tty: "", client_surface: "unknown" as const,
    orchestrator_agent: "antigravity", delegation_origin: "agent_executor" as const};
  await post({...worker, status: "running"});
  const delegated = await snapshot();
  const rows = delegated.data.flatMap(entry => entry.tasks);
  const grouped = projectAgentDisplayTasks(rows, agent => agent);
  expect([...grouped.groups.keys(), ...grouped.presentAgents]).toEqual(["antigravity"]);
  expect(rows).toHaveLength(1);
  expect(rows[0].task_id).toBe("parent");
  expect(formatDelegatedAgentsSuffix(rows[0].delegated_agents, delegated.tools)).toBe(" · 调 " + entry.delegation_label);
  await post({...worker, status: "waiting_confirm"});
  expect((await snapshot()).data[0].tasks[0].delegated_agents).toBeUndefined();
  expect(frames.map(decodeDaemonWebSocketMessage)).not.toContain(null);
});

it("preserves a pending human decision across direct Grok view, desktop bulbs, hardware and break scheduling", async () => {
  const tool = registerFixture();
  const {snapshot} = await stream();
  const grok = {...project, agent: "grok-build", task_id: "grok-build-hook-" + conversation};
  const action = {...project, agent: tool.id, task_id: "question", source: "tool_lifecycle"};
  const expectSignal = async (color: string, pending: boolean) => {
    const current = await snapshot();
    expect(current.global_color).toBe(color);
    expect(projectSignals(current.data, current.quotas ?? [], current.tool_states ?? []).globalColor).toBe(color);
    expect((await app.inject({url: "/global-color", headers: native})).json().data.color).toBe(color);
    expect((await app.inject({url: "/activity-summary", headers: native})).json().hasPendingAttention).toBe(pending);
    return current.data;
  };
  await post({...grok, source: "grok_build_hook_user_prompt_submit", status: "running"});
  const running = await expectSignal("green", false);
  await post({...grok, source: "grok_build_metadata", status: "metadata", client_surface: "desktop",
    expected_generation: running[0].tasks[0].generation, conversation: {id: conversation, title: "Fixture"}});
  await post({...action, status: "waiting_approval"});
  await post({...grok, source: "grok_build_hook_stop", status: "waiting_confirm"});
  const alerts = await expectSignal("yellow", true);
  expect(alerts[0].current_status).toBe("waiting_approval");
  expect(foregroundTargets(alerts)).toEqual({terminal: false, targets: {chat_tab: [conversation]}});
  const observed = currentVisibleReply(alerts, alerts, {kind: "chat_tab", id: conversation})!;
  const receipt = buildViewedTaskAcknowledgement(observed.project, observed.task, "已查看");
  await post(receipt);
  const after = await expectSignal("yellow", true);
  expect(after[0].tasks.find(t => t.agent === tool.id)?.current_status).toBe("waiting_approval");
  expect(after[0].tasks.find(t => t.agent === "grok-build")?.current_status).toBe("confirmed");
  await post({...action, status: "running"});
  await expectSignal("green", false);
  await post({...grok, source: "grok_build_hook_user_prompt_submit", status: "running"});
  await post({...grok, source: "grok_build_hook_stop", status: "waiting_confirm"});
  expect((await app.inject({method: "POST", url: "/event", headers: desktop, payload: receipt})).statusCode).toBe(409);
  const fresh = await expectSignal("yellow", true);
  expect(currentVisibleReply(alerts, fresh, {kind: "chat_tab", id: conversation})).toBeNull();
});

it("an extension must bind the terminal on this event, even if the preceding turn used that tab", async () => {
  const tool = registerFixture();
  const {snapshot} = await stream();
  const base = {...project, agent: tool.id, source: "tool_lifecycle", task_id: "terminal", terminal_tty: "ttys007"};
  const cases: Partial<PostEventPayload>[] = [{}, {client_surface: "desktop"}, {client_surface: "unknown"},
    {client_surface: "terminal", terminal_tty: "ttys!007"}];
  for (const [index, invalid] of cases.entries()) {
    await post({...base, client_surface: "terminal", status: "running"});
    await post({...base, ...invalid, status: "waiting_confirm", completion_id: String(index).repeat(64)});
    const {data} = await snapshot();
    expect(data[0].tasks[0].current_status).toBe("waiting_confirm");
    expect(data[0].tasks[0].terminal_tty).toBeFalsy();
    expect(data[0].tasks[0].client_surface).toBe(invalid.client_surface);
    expect(currentVisibleReply(data, data, {kind: "terminal", tty: "ttys007"})).toBeNull();
  }
});

it("a connector proves one terminal result only when this reply carries its own terminal identity", async () => {
  const tool = registerFixture();
  const {snapshot} = await stream();
  const base = {...project, agent: tool.id, source: "tool_lifecycle", task_id: "terminal"};
  const surface = {terminal_tty: "ttys007", client_surface: "terminal"} as const;
  const evidence = {kind: "terminal", tty: surface.terminal_tty} as const;
  await post({...base, ...surface, status: "running"});
  await post({...base, status: "waiting_confirm", completion_id: "a".repeat(64)});
  const missing = (await snapshot()).data;
  expect(currentVisibleReply(missing, missing, evidence)).toBeNull();
  await post({...base, ...surface, status: "running"});
  await post({...base, ...surface, status: "waiting_confirm", completion_id: "b".repeat(64)});
  const ready = (await snapshot()).data;
  const visible = currentVisibleReply(ready, ready, evidence)!;
  expect(visible.task.task_id).toBe(base.task_id);
  await post({...base, ...surface, task_id: "other", status: "waiting_input"});
  const conflict = (await snapshot()).data;
  expect(currentVisibleReply(ready, conflict, evidence)).toBeNull();
  const old = buildViewedTaskAcknowledgement(visible.project, visible.task, "已查看");
  expect((await app.inject({method: "POST", url: "/event", headers: desktop, payload: old})).statusCode).toBe(409);
});

it.each([
  ["claude-code", "claude_code_stop_hook", "claude_code_attention_hook"],
  ["grok-build", "grok_build_hook_stop", "grok_build_hook_attention"],
])("%s keeps new human requests and newer results after a view even if the start signal went missing", async (agent, stop, attention) => {
  const { snapshot } = await stream();
  const base = { ...project, agent, task_id: agent === "grok-build" ? "grok-build-hook-" + conversation : conversation };
  const time = clock(Date.now() - 5000);
  const result = { ...base, source: stop, status: agent === "claude-code" ? "completed" : "waiting_confirm", timestamp: time(1) };
  await post(result);
  const first = (await snapshot()).data[0];
  await post(buildViewedTaskAcknowledgement(first, first.tasks[0], "已查看"));
  await post(result);
  expect((await snapshot()).global_color).toBe("green");
  await post({...base, source: attention, status: "waiting_input", timestamp: time(2)});
  expect((await snapshot()).data[0]?.current_status).toBe("waiting_input");
  await post({...result, timestamp: time(3)});
  const second = (await snapshot()).data[0];
  await post(buildViewedTaskAcknowledgement(second, second.tasks[0], "已查看"));
  await post({...result, timestamp: time(4)});
  const latest = (await snapshot()).data[0];
  expect(latest.current_status).toBe(result.status);
  const stale = buildViewedTaskAcknowledgement(latest, latest.tasks[0], "已查看");
  await post({...result, timestamp: time(5)});
  expect((await app.inject({method: "POST", url: "/event", headers: desktop, payload: stale})).statusCode).toBe(409);
  expect((await snapshot()).global_color).toBe("yellow");
});

it("never infers a repeated connector reply from two missing identifiers", async () => {
  const {snapshot} = await stream();
  const result = {...project, agent: registerFixture().id, task_id: conversation, source: "tool_lifecycle", status: "waiting_confirm"};
  await post(result);
  const first = (await snapshot()).data[0];
  await post(buildViewedTaskAcknowledgement(first, first.tasks[0], "已查看"));
  await post(result);
  expect((await snapshot()).global_color).toBe("yellow");
});

it("applies a muted tool alias to the same quota without hiding other tools", () => {
  const muted = [{agent: "claude", quota_phase: "quota_muted"}] as const;
  const quota = {platform: "claude-code" as const, windows: [], status: "quota_blocked" as const};
  expect(projectSignals([], [quota], muted).globalColor).toBe("green");
  expect(projectSignals([], [{...quota, platform: "antigravity"}], muted).globalColor).toBe("red");
});

it("keeps five tools independent across one project, reused IDs, duplicate stops and delayed views", async () => {
  const tool = registerFixture();
  const {snapshot} = await stream();
  const time = clock();
  const base = {...project, task_id: conversation, client_surface: "desktop"} as const;
  const grok = {...project, agent: "grok-build", task_id: "grok-build-hook-" + conversation};
  const codex = {...base, agent: "codex-desktop", codex_turn_id: "a".repeat(64)};
  await post({...grok, source: "grok_build_hook_user_prompt_submit", status: "running"});
  const generation = (await snapshot()).data[0].tasks[0].generation;
  await post({...grok, source: "grok_build_metadata", status: "metadata", client_surface: "desktop", expected_generation: generation,
    conversation: {id: conversation, title: "Fixture"}});
  const stop = {...grok, source: "grok_build_hook_stop", status: "waiting_confirm", timestamp: time(1)};
  await post(stop);
  await post({...base, agent: "claude-code", source: "claude_code_user_prompt_submit_hook", status: "running"});
  await post({...base, agent: "antigravity", source: "antigravity_watcher", status: "waiting_input", cwd: "/fixture/repo"});
  await post({...project, agent: tool.id, source: "tool_lifecycle", task_id: conversation, status: "waiting_approval"});
  await post({...codex, source: "codex_hook_user_prompt_submit", status: "running", timestamp: time(0)});
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  try {
    await post({...codex, source: "codex_hook_stop", status: "waiting_confirm", timestamp: time(1)});
    await vi.advanceTimersByTimeAsync(750);
    const before = (await snapshot()).data;
    expect(foregroundTargets(before).targets).toEqual({chat_tab: [conversation], thread_route: [conversation]});
    for (const kind of ["thread_route", "chat_tab"] as const) {
      const selected = currentVisibleReply(before, (await snapshot()).data,
        {kind, id: conversation, observed_at: new Date().toISOString()})!;
      expect(selected.task.agent).toBe(kind === "thread_route" ? codex.agent : grok.agent);
      await post(buildViewedTaskAcknowledgement(selected.project, selected.task, "已查看"));
    }
    await post(stop);
    const after = await snapshot();
    expect(Object.fromEntries(after.data.flatMap(p => p.tasks.map(t => [t.agent, t.current_status])))).toEqual({
      "codex-desktop": "confirmed", "grok-build": "confirmed", "claude-code": "running",
      antigravity: "waiting_input", [tool.id]: "waiting_approval",
    });
    expect(after.global_color).toBe("yellow");
    expect(foregroundTargets(after.data).targets).toEqual({});
    expect((await app.inject({url: "/activity-summary", headers: native})).json().hasPendingAttention).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
