import assert from "node:assert/strict";
import test from "node:test";
import { buildAgentGroups, compactGroupStatusSummary, projectDisplayName, selectBackgroundQuotas } from "./desktop-projection.ts";
import { compactAgentSummary, compactAttentionProjectCount } from "./agent-group-visibility.ts";
import { applyLanguage } from "./language.ts";

test("without task details the project and its group retain the reported alert", () => {
  for (const [current_color, current_status] of [["yellow", "waiting_confirm"], ["red", "failed"]]) {
    const [group] = buildAgentGroups([{ project_id: "p", project_name: "Fixture", tasks: [], current_color, current_status }]);
    for (const row of [group, group.projects[0]]) {
      assert.equal(row.current_color, current_color);
      assert.equal(row.current_status, current_status);
    }
  }
});

test("the compact tooltip distinguishes a project window from a known idle session", () => {
  const status = { current_color: "green", current_status: "idle" };
  const project = (row_kind) => ({
    ...status, project_id: row_kind, project_name: "Fixture",
    tasks: [{ ...status, agent: "grok-build", row_kind, task_id: row_kind, project_id: row_kind }],
  });
  const summary = (...kinds) => compactGroupStatusSummary(buildAgentGroups(kinds.map(project)), [], "");
  assert.equal(summary("project_presence"), "Grok Build · 已打开");
  assert.equal(summary("session"), "Grok Build · 空闲");
  assert.equal(summary("project_presence", "session"), "Grok Build · 空闲");
});

test("cross-project Claude branches update both displayed project and provider aggregates without changing task identity", () => {
  const parentHost = "local_11111111-1111-4111-8111-111111111111";
  const childHost = "local_22222222-2222-4222-8222-222222222222";
  const makeTask = (id, project, host, color, currentStatus, metadata) => ({ task_id: id, project_id: project,
    agent: "claude-code", platform: "macos", client_surface: "desktop", claude_desktop_session_id: host,
    cwd: `/tmp/fixture/${project}`, current_color: color, current_status: currentStatus, conversation: {id:host,...metadata} });
  for (const [color, currentStatus] of [["yellow", "waiting_confirm"], ["red", "failed"], ["green", "running"]]) {
    const parent = makeTask("parent", "main", parentHost, "green", "running", { title: "Parent" });
    const child = makeTask("child", "worktree", childHost, color, currentStatus,
      { title: "Branch", parent_id: parentHost, relation: "fork" });
    const project = (id, task) => ({ project_id: id, project_name: id, current_color: task.current_color,
      current_status: task.current_status, tasks: [task] });
    const input = [project("main", parent), project("worktree", child)];
    const [group] = buildAgentGroups(input);
    assert.equal(group.projects.length, 1);
    const displayed = group.projects[0];
    assert.equal(displayed.project_id, "main");
    assert.equal(displayed.current_color, color);
    assert.equal(displayed.current_status, currentStatus);
    assert.equal(group.current_color, color);
    assert.equal(group.current_status, currentStatus);
    assert.equal(displayed.tasks.length, 2);
    assert.ok(displayed.tasks.includes(parent));
    assert.ok(displayed.tasks.includes(child));
    assert.equal(displayed.conversation_roots[0].children[0].task, child);
    assert.equal(child.project_id, "worktree");
    assert.equal(input[1].tasks[0], child);
  }
});

test("Codex and Grok Build branches use the same project and provider aggregation as Claude",()=>{
 for(const agent of ['codex-desktop','grok-build']) {
  const a='11111111-1111-4111-8111-111111111111',b='22222222-2222-4222-8222-222222222222';
  const make=(id,p,color,state,meta)=>({task_id:agent==='grok-build'?`grok-build-hook-${id}`:id,project_id:p,agent,platform:'macos',
   source:agent==='grok-build'?'grok_build_hook_stop':'codex-desktop-adapter',current_color:color,current_status:state,conversation:{id,...meta}});
  const parent=make(a,'main','green','running',{title:'Parent'}),child=make(b,'branch','yellow','waiting_confirm',{title:'Branch',parent_id:a,relation:'branch'});
  const project=(id,t)=>({project_id:id,project_name:id,current_color:t.current_color,current_status:t.current_status,tasks:[t]});
  const [group]=buildAgentGroups([project('main',parent),project('branch',child)]);
  assert.equal(group.projects.length,1);assert.equal(group.current_color,'yellow');
  assert.equal(group.projects[0].current_color,'yellow');assert.equal(group.projects[0].conversation_roots[0].children[0].task,child);
  assert.equal(child.project_id,'branch');assert.equal(parent.current_color,'green');
 }
});

test("background samples never create tool cards, including when warning or exhausted", () => {
  for (const [remaining_percent, status] of [[39, "normal"], [10, "quota_limited"], [0, "quota_blocked"]]) {
    const sample = {platform: "codex-desktop", status, windows: [{key: "seven_day", remaining_percent}]};
    const placeholder = {platform: "claude-code", status: "unknown", windows: []};
    const groups = buildAgentGroups([], [sample, placeholder]);
    assert.deepEqual(groups, []);
    assert.deepEqual(selectBackgroundQuotas([sample, placeholder], groups), [sample]);
  }
  for (const status of ["quota_limited", "quota_blocked"]) {
    const warning = {platform: "codex-desktop", status, windows: []};
    assert.deepEqual(selectBackgroundQuotas([warning], []), [warning]);
  }
});

test("a visible tool keeps its own badge and yields the strip to other tools", () => {
  const task = { task_id: "one", project_id: "p", agent: "claude-code", current_color: "green", current_status: "running" };
  const project = { project_id: "p", project_name: "p", tasks: [task], current_color: "green", current_status: "running" };
  const visible = {platform: "claude-code", status: "normal", windows: [{key: "five_hour", remaining_percent: 42}]};
  const background = {platform: "codex-desktop", status: "quota_blocked", windows: [{key: "seven_day", remaining_percent: 0}]};
  const groups = buildAgentGroups([project], [background, visible]);
  assert.deepEqual(groups.map(g => g.agent), ["claude-code"]);
  assert.equal(groups[0].quota, visible);
  assert.deepEqual(selectBackgroundQuotas([visible, background], groups), [background]);
  assert.deepEqual(selectBackgroundQuotas([visible], groups), []);
});

test("an opened desktop without a sample has no quota in its card or capsule", () => {
  const project_id = "codex-desktop-presence";
  const task = {row_kind: "host_presence", project_id, task_id: "codex-desktop-process-42-aaaaaaaaaaaaaaaa",
    source: "codex-desktop-adapter", platform: "macos", agent: "codex-desktop", current_color: "green", current_status: "idle"};
  const quota = {platform: task.agent, status: "unknown", windows: []};
  const [group] = buildAgentGroups([{project_id, tasks: [task]}], [quota]);
  assert.equal(group.agent, task.agent);
  assert.deepEqual(group.projects, []);
  assert.equal(group.quota, undefined);
  assert.equal(group.quota_message, "");
  assert.deepEqual(selectBackgroundQuotas([quota], [group]), []);
});

test("unlinked standalone conversations each appear as their own direct row with real title while linked projects stay grouped", () => {
  try {
    applyLanguage("zh", "en");
    const unlinkedProject = {
      project_id: "antigravity-unlinked",
      project_name: "未关联项目",
      current_color: "yellow",
      current_status: "waiting_confirm",
      tasks: [
        {
          row_kind: "session",
          task_id: "11111111-1111-4111-8111-111111111111",
          project_id: "antigravity-unlinked",
          agent: "antigravity",
          client_surface: "desktop",
          current_color: "yellow",
          current_status: "waiting_confirm",
          conversation: { id: "11111111-1111-4111-8111-111111111111", title: "Orca工具评估" },
        },
        {
          row_kind: "session",
          task_id: "22222222-2222-4222-8222-222222222222",
          project_id: "antigravity-unlinked",
          agent: "antigravity",
          client_surface: "desktop",
          current_color: "yellow",
          current_status: "waiting_input",
          conversation: { id: "22222222-2222-4222-8222-222222222222", title: "品牌视觉重设计" },
        },
        {
          row_kind: "session",
          task_id: "33333333-3333-4333-8333-333333333333",
          project_id: "antigravity-unlinked",
          agent: "antigravity",
          client_surface: "desktop",
          current_color: "green",
          current_status: "running",
        },
      ],
    };
    const linkedProject = {
      project_id: "project-coding-lights",
      project_name: "coding_lights",
      current_color: "green",
      current_status: "running",
      tasks: [
        {
          row_kind: "session",
          task_id: "44444444-4444-4444-8444-444444444444",
          project_id: "project-coding-lights",
          agent: "antigravity",
          client_surface: "desktop",
          current_color: "green",
          current_status: "running",
          conversation: { id: "44444444-4444-4444-8444-444444444444", title: "排查新对话命名" },
        },
      ],
    };
    const [group] = buildAgentGroups([unlinkedProject, linkedProject]);
    assert.equal(group.projects.length, 4);
    const standalone = group.projects.filter(p => p.is_standalone);
    assert.equal(standalone.length, 3);
    assert.deepEqual(
      standalone.map(p => [p.display_name, p.current_color, p.current_status]),
      [
        ["品牌视觉重设计", "yellow", "waiting_input"],
        ["Orca工具评估", "yellow", "waiting_confirm"],
        ["新对话", "green", "running"],
      ],
    );
    const linked = group.projects.find(p => !p.is_standalone);
    assert.equal(linked.display_name, "coding_lights");
    // Compact rail counts both yellow standalone conversations independently.
    assert.equal(compactAttentionProjectCount([group]), 2);
    assert.equal(compactAgentSummary([group]), "Anti 2");

    // English localization covers all four unlinked IDs uniformly.
    applyLanguage("en", "zh");
    for (const id of ["antigravity-unlinked", "codex-desktop-unlinked", "claude-code-unlinked", "grok-build-unlinked"]) {
      assert.equal(projectDisplayName({ project_id: id, project_name: "未关联项目" }), "Unlinked project");
    }
    const [enGroup] = buildAgentGroups([{
      ...unlinkedProject,
      tasks: [unlinkedProject.tasks[2]],
    }]);
    assert.equal(enGroup.projects[0].display_name, "New chat");
  } finally {
    applyLanguage("system", "zh");
  }
});
