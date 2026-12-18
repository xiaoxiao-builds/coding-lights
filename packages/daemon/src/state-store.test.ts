import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  __resetToolDescriptorsForTests, isExtensionTool, listToolDescriptors, registerToolDescriptor, resolveToolDescriptor,
  type PostEventPayload,
} from "@coding-lights/shared";
import { useTestRuntime } from "./__tests__/event-factory.js";
import { buildDaemonApp } from "./app.js";
import { DaemonStateStore, taskKey, type TaskView } from "./state/store.js";

const { runtime, getProjects, processEvent, setTaskObservedAtForTests } = useTestRuntime();
const fifth = "synthetic-tool-5";
const descriptor = {id: fifth, display_name: "Fixture", short_label: "F", aliases: ["fixture-tool"], capabilities: ["delegation"]};
const desktop = () => runtime().getDesktopSnapshot().projects.flatMap(project => project.tasks);
const watcher = () => getProjects({watcherLease: "windows"}).data!.flatMap(project => project.tasks);
const event = (fields: PostEventPayload) => {
  const result = processEvent(fields);
  expect(result.ok, result.error).toBe(true);
  return result.data!;
};
afterEach(__resetToolDescriptorsForTests);

describe("orthogonal daemon state", () => {
  it("keeps storage and the total light independent of built-in provider IDs", () => {
    const dir = new URL("./state/", import.meta.url);
    const core = readdirSync(dir).map(name => readFileSync(new URL(name, dir), "utf8")).join("\n");
    const boundaries = ["../../shared/src/wire-schema.ts", "../../../apps/desktop/src/App.tsx",
      "../../../apps/desktop/src/agent-group-visibility.ts", "../../../apps/desktop/src/jump-acknowledgement.ts"];
    for (const source of [core, ...boundaries.map(file => readFileSync(new URL(file, import.meta.url), "utf8"))]) {
      expect(source).not.toMatch(/claude|codex|cursor|antigravity/i);
    }
  });

  it("rejects an over-capacity commit before creating an orphan session, turn or delegation", () => {
    const store = new DaemonStateStore(1);
    const row: TaskView = {task_id: "one", project_id: "project", agent: fifth, ownerSource: "tool_lifecycle",
      current_status: "running", current_color: "green", generation: "1", changedAtMs: 1, observedAtMs: 1};
    const facts = {presenceOnly: false, isExecutor: false, visibility: "visible", opensTool: true, canParent: true} as const;
    expect(store.commit({kind: "observe", row, facts})).toBe(true);
    expect(store.commit({kind: "observe", row: {...row, task_id: "two", orchestratorAgent: "other"}, facts})).toBe(false);
    expect([...store.sessions.keys()]).toEqual([taskKey(row.project_id, row.task_id, row.agent)]);
    expect([...store.turns.keys()]).toEqual([taskKey(row.project_id, row.task_id, row.agent)]);
    expect(store.delegations.size + store.presence.size + store.presentations.size).toBe(0);
  });

  it("registers atomically, resolves immutable aliases and restores configured tools", () => {
    const configured = listToolDescriptors();
    const input = {...descriptor, aliases: [...descriptor.aliases]};
    const registered = registerToolDescriptor(input);
    input.aliases.push("mutation");
    expect(resolveToolDescriptor("fixture-tool")).toBe(resolveToolDescriptor(fifth));
    expect(resolveToolDescriptor("mutation")).toBeUndefined();
    expect(Object.isFrozen(resolveToolDescriptor(fifth)?.capabilities)).toBe(true);
    expect(() => registerToolDescriptor({...descriptor, id: "conflict", aliases: ["codex"]})).toThrow();
    expect(resolveToolDescriptor("conflict")).toBeUndefined();
    expect(listToolDescriptors()).toEqual([...configured, registered]);
    __resetToolDescriptorsForTests();
    expect(listToolDescriptors()).toEqual(configured);
    expect(resolveToolDescriptor("fixture-tool")).toBeUndefined();
  });

  const extensions = listToolDescriptors().filter(tool => isExtensionTool(tool.id));
  it.each([descriptor, ...extensions])("$id uses the authenticated route and both projections", async tool => {
    if (tool === descriptor) registerToolDescriptor(descriptor);
    const token = "s".repeat(43);
    const app = await buildDaemonApp({ runtime: runtime(), accessToken: token});
    const base = {project_id: "fixture", task_id: "session", agent: tool.id, platform: "windows", source: "tool_lifecycle"};
    const post = async (status: string, extra: object = {}) => app.inject({method: "POST", url: "/event",
      headers: {authorization: "Bearer " + token}, payload: {...base, status, ...extra}});
    try {
      expect((await post("presence", {client_surface: "desktop"})).statusCode).toBe(200);
      expect(runtime().state.presence.size).toBe(1);
      expect(runtime().state.sessions.size + runtime().state.turns.size).toBe(0);
      for (const extra of [{source: "claude_code_stop_hook"}, {agent: "codex-desktop"}, {unknown_field: true}]) {
        expect((await post("running", extra)).statusCode).toBe(400);
      }
      expect(runtime().state.turns.size).toBe(0);
      for (const [status, color] of [["idle", "green"], ["running", "green"], ["waiting_approval", "yellow"],
        ["running", "green"], ["failed", "red"], ["running", "green"], ["waiting_confirm", "yellow"]]) {
        expect((await post(status)).statusCode).toBe(200);
        expect(desktop()[0]).toMatchObject({agent: tool.id, current_status: status, current_color: color});
        expect(runtime().getDesktopSnapshot().globalColor).toBe(color);
        expect(watcher()[0].generation).toBe(desktop()[0].generation);
      }
      expect(runtime().state.presence.size).toBe(1);
      const beforeHeartbeat = desktop()[0];
      expect((await post("presence", {client_surface: "desktop"})).statusCode).toBe(200);
      expect(desktop()).toEqual([beforeHeartbeat]);
      const expected_generation = desktop()[0].generation;
      for (const extra of [{project_id: "other"}, {platform: "macos"}, {completion_id: "b".repeat(64)}]) {
        expect((await post("confirmed", {source: "ui_user_ack", expected_generation, ...extra})).statusCode).toBe(409);
      }
      expect(desktop()).toEqual([beforeHeartbeat]);
      expect((await post("confirmed", {source: "ui_user_ack", expected_generation})).statusCode).toBe(200);
      expect(desktop()[0].current_status).toBe("confirmed");
      expect(runtime().getDesktopSnapshot().globalColor).toBe("green");
      expect((await post("inactive", {expected_generation})).statusCode).toBe(409);
      expect((await post("inactive", {expected_generation: desktop()[0].generation})).statusCode).toBe(200);
      expect(desktop()).toEqual([]);
      expect(runtime().state.turns.size + runtime().state.sessions.size + runtime().state.turns.acknowledgements.size).toBe(0);
    } finally { await app.close(); }
  });

  it("returns the desktop light on watcher reads even when the watcher sees extra actionable executors", async () => {
    registerToolDescriptor(descriptor);
    const app = await buildDaemonApp({ runtime: runtime(), accessToken: "s".repeat(43)});
    const headers = {authorization: "Bearer " + "s".repeat(43)};
    const payload = {agent: fifth, project_id: "p", task_id: "worker", status: "waiting_approval", platform: "windows",
      client_surface: "unknown", source: "tool_lifecycle", orchestrator_agent: "antigravity", delegation_origin: "agent_executor"};
    try {
      expect((await app.inject({method: "POST", url: "/event", headers, payload})).statusCode).toBe(200);
      const result = await app.inject({url: "/projects", headers: {...headers, "x-coding-lights-watcher-lease": "windows"}});
      expect(result.json()).toMatchObject({global_color: "green", data: [{tasks: [{current_color: "yellow"}]}]});
      expect(desktop()).toEqual([]);
      expect(runtime().getDesktopSnapshot().globalColor).toBe(result.json().global_color);
    } finally { await app.close(); }
  });

  it("recovers Antigravity from an empty daemon and reconciles pending executors only inside their project", () => {
    registerToolDescriptor(descriptor);
    const child = {agent: fifth, project_id: "p", task_id: "c1", platform: "macos", source: "tool_lifecycle",
      status: "running", orchestrator_agent: "antigravity", delegation_origin: "agent_executor"} as const;
    event(child);
    expect(desktop()).toEqual([]);
    expect(watcher()).toHaveLength(1);
    expect(runtime().state.sessions.size).toBe(0);
    expect([...runtime().state.presence.values()][0]).toMatchObject({isExecutor: true, kind: "executor"});
    const parent = {agent: "antigravity", project_id: "elsewhere", task_id: "p0", platform: "macos", cwd: "/fixture",
      client_surface: "desktop", source: "antigravity_watcher", status: "running"} as const;
    event(parent);
    expect(desktop()[0].delegated_agents).toBeUndefined();
    event({...parent, project_id: "p", task_id: "p1"});
    const badges = () => desktop().find(row => row.task_id === "p1")?.delegated_agents;
    expect(badges()).toEqual([fifth]);
    event({...parent, project_id: "p", task_id: "p2"});
    event({...child, task_id: "c2"});
    expect(desktop().every(row => row.agent !== fifth && !row.delegated_agents)).toBe(true);
    event({...parent, project_id: "p", task_id: "p2", status: "inactive", cwd: "", client_surface: undefined,
      expected_generation: watcher().find(row => row.task_id === "p2")!.generation});
    expect(badges()).toEqual([fifth]);
    event({...child, status: "waiting_confirm"});
    expect(badges()).toEqual([fifth]);
    event({...child, task_id: "c2", status: "inactive"});
    expect(badges()).toBeUndefined();
    expect(watcher().every(row => row.agent !== fifth)).toBe(true);
    expect(desktop().every(row => row.agent !== fifth)).toBe(true);
  });

  it("never lets a competing parent inherit a worker after its original owner exits", () => {
    registerToolDescriptor(descriptor);
    const base = {project_id: "p", agent: "antigravity", platform: "macos", cwd: "/fixture",
      source: "antigravity_watcher", client_surface: "desktop", status: "running"} as const;
    event({...base, task_id: "original"});
    event({project_id: "p", agent: fifth, task_id: "worker", source: "tool_lifecycle", status: "presence",
      orchestrator_agent: base.agent, delegation_origin: "agent_executor"});
    expect(desktop()[0].delegated_agents).toEqual([fifth]);
    event({...base, task_id: "competitor"});
    event({...base, task_id: "original", cwd: "", client_surface: undefined, status: "inactive",
      expected_generation: watcher().find(task => task.task_id === "original")!.generation});
    expect(desktop().map(task => [task.task_id, task.delegated_agents])).toEqual([["competitor", undefined]]);
    expect(watcher().some(task => task.task_id === "worker")).toBe(true);
  });

  it("owns titles at session lifetime across watcher, hook and turn transitions; revocation and retirement clear them", () => {
    const id = "00000006-0000-4000-8000-000000000006";
    const base = {task_id: "grok-build-hook-" + id, project_id: "titles", agent: "grok-build", platform: "macos"} as const;
    const key = taskKey(base.project_id, base.task_id, base.agent);
    event({...base, status: "running", source: "grok_build_hook_user_prompt_submit"});
    const metadata = () => ({...base, source: "grok_build_metadata", status: "metadata", client_surface: "desktop",
      expected_generation: watcher()[0].generation, conversation: {id, title: "Fixture"}} as const);
    event(metadata());
    const presentation = runtime().state.presentations.get(key)!;
    for (const [source, status] of [["grok_build_hook_stop", "waiting_confirm"], ["grok_build_macos_watcher", "running"],
      ["grok_build_hook_user_prompt_submit", "running"], ["grok_build_hook_attention", "waiting_input"]]) {
      event({...base, source, status});
      expect(desktop()[0].conversation?.title).toBe("Fixture");
      expect(runtime().state.presentations.get(key)).toBe(presentation);
      expect(runtime().state.sessions.get(key)?.sessionGeneration).toBe(presentation.sessionGeneration);
    }
    event({...metadata(), conversation: null});
    expect(runtime().state.presentations.size).toBe(0);
    event(metadata());
    event({...base, source: "grok_build_macos_watcher", status: "inactive", expected_generation: watcher()[0].generation});
    expect(runtime().state.presentations.size + runtime().state.sessions.size + runtime().state.turns.size).toBe(0);
  });

  it("expiring a connector cannot release another tool's process binding with the same local id", () => {
    registerToolDescriptor(descriptor);
    const base = {project_id: "owner", agent: "claude-code", platform: "macos", cwd: "/fixture"} as const;
    const task_id = "claude-cli-process-771-" + "b".repeat(32);
    const terminal_tty = "ttys011";
    event({...base, task_id, terminal_tty, source: "claude_code_watcher", status: "idle"});
    event({...base, terminal_tty, client_surface: "terminal", linked_process_task_id: task_id, task_id: "active",
      source: "claude_code_session_start_hook", status: "idle", claude_session_start_source: "startup"});
    const other = {...base, project_id: "other", agent: fifth, task_id};
    event({...other, source: "tool_lifecycle", status: "idle"});
    expect(setTaskObservedAtForTests(other.project_id, task_id, fifth, Date.now() - 3600_000)).toBe(true);
    desktop();
    expect(runtime().state.get(taskKey(other.project_id, task_id, fifth))).toBeUndefined();
    expect(runtime().state.sessions.processFences.get(task_id)?.sessionTaskId).toBe("active");
  });

  it("keeps a saturated physical-process fence while other Claude sessions retain independent background evidence", () => {
    const base = {project_id: "fences", agent: "claude-code", platform: "macos", cwd: "/fixture"} as const;
    const processId = "claude-cli-process-771-" + "a".repeat(32);
    const tty = {terminal_tty: "ttys011", client_surface: "terminal", linked_process_task_id: processId} as const;
    event({...base, task_id: processId, terminal_tty: tty.terminal_tty, source: "claude_code_watcher", status: "idle"});
    for (let owner = 0; owner <= 65; owner++) {
      event({...base, ...tty, task_id: "owner-" + owner, source: "claude_code_session_start_hook",
        status: "idle", claude_session_start_source: owner ? "resume" : "startup"});
    }
    const fence = runtime().state.sessions.processFences.get(processId);
    expect(fence).toMatchObject({sessionTaskId: "owner-64", switchCapacityReached: true});
    expect(runtime().state.sessions.retiredOwners.get(processId)).toHaveLength(64);
    const status = (id: string) => runtime().state.turns.get(taskKey(base.project_id, id, base.agent));
    event({...base, ...tty, task_id: "owner-2", status: "running", source: "claude_code_user_prompt_submit_hook"});
    expect(status("owner-2")).toBeUndefined();
    for (const task_id of ["quiet", "active", "uncertain"]) {
      event({...base, task_id, status: "running", source: "claude_code_user_prompt_submit_hook"});
    }
    event({...base, task_id: "active", status: "waiting_confirm", source: "claude_code_stop_hook", autonomous_active: true});
    event({...base, task_id: "uncertain", status: "completed", source: "claude_code_stop_hook", autonomous_count: 2});
    expect(status("quiet")).toMatchObject({backgroundState: "clean_empty", current_status: "running"});
    expect(status("active")).toMatchObject({backgroundState: "active", current_status: "waiting_confirm"});
    expect(status("uncertain")).toMatchObject({backgroundState: "incomplete_evidence", current_status: "running"});
    expect(status("owner-64")).toMatchObject({current_color: "red", current_status: "error"});
    expect(runtime().state.sessions.processFences.get(processId)).toBe(fence);
  });

  it("keeps distinct future Codex stops until their own submit and rejects retired-turn replay", () => {
    const base = {project_id: "turns", task_id: "00000006-0000-4000-8000-000000000006", agent: "codex-desktop",
      platform: "macos", client_surface: "desktop"} as const;
    const prefix = new Date(Date.now() - 1000).toISOString().slice(0, -1);
    const hook = (turn: string, tick: number, submit: boolean) => event({...base, codex_turn_id: turn.repeat(64),
      timestamp: prefix + String(tick).padStart(6,"0") + "Z", source: submit ? "codex_hook_user_prompt_submit" : "codex_hook_stop",
      status: submit ? "running" : "waiting_confirm"});
    hook("a", 1, true);
    hook("c", 5, false);
    hook("b", 3, false);
    const key = taskKey(base.project_id, base.task_id, base.agent);
    expect(runtime().state.turns.get(key)?.turnOrder?.pendingTurns).toHaveLength(2);
    hook("b", 2, true);
    expect(desktop()[0].current_status).toBe("waiting_confirm");
    const first = desktop()[0].completion_id;
    hook("c", 4, true);
    expect(desktop()[0].current_status).toBe("waiting_confirm");
    expect(desktop()[0].completion_id).not.toBe(first);
    expect(hook("b", 6, false).state_changed).toBe(false);
    expect(runtime().state.turns.get(key)?.turnOrder?.pendingTurns).toEqual([]);
  });
});
