import {
  codexAcknowledgementRow,
} from "./__tests__/watcher-fixture.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  CodexReportTracker,
  markInactiveCodexTasks,
  projectIdFromPath,
} from "./watcher.js";
import { codexCurrentDesktopSignals, createColdBootUnreadEnhancer, codexUnreadCompletionId } from "./cold-boot-unread-enhancer.js";
import { exactViewReceipt } from "./read-receipt-enhancer.js";
import { createCodexConversationPublisher } from "./title-enhancer.js";

test("cold boot restores only the starting unread set, without deriving event time from file metadata", () => {
  const first = "00000000-0000-4000-8000-000000000001";
  const later = "00000000-0000-4000-8000-000000000002";
  const read = createColdBootUnreadEnhancer();
  const state = { loaded: true, unreadStateLoaded: true, localProjectsLoaded: true,
    threadProjectAssignmentsLoaded: true, threadProjectMappingsComplete: true,
    projectNamesByPath: new Map<string, string>(), threadProjectPathsById: new Map<string, string>(),
    projectlessThreadIds: new Set([first, later]), unreadThreadIds: new Set([first]) };
  const [report] = read(state, "account-a:desktop-a");
  assert.equal(report.taskId, first);
  assert.equal("timestamp" in report || "completedAtMs" in report, false);
  assert.deepEqual(read({ ...state, unreadThreadIds: new Set([later]) }, "account-a:desktop-a"), []);
  assert.deepEqual(read(state, "account-a:desktop-a"), []);
  assert.equal(read({ ...state, unreadThreadIds: new Set([later]) }, "account-b:desktop-a")[0].taskId, later);
});

test("a Codex unread-to-read receipt must match the same account, host, generation and completion", () => {
  const task = { task_id: "thread", current_status: "waiting_confirm", generation: "one", completion_id: "result" };
  const baseline = new Map<string, string>();
  const evidence = { readScope: "account:desktop", mapped: new Set(["thread"]), unread: new Set(["thread"]),
    views: new Map<string, number>(), observedUnread: baseline };
  assert.equal(exactViewReceipt(task, 1, evidence, baseline), undefined);
  evidence.unread.clear();
  for (const mismatched of [{ generation: "two" }, { completion_id: "other" }]) {
    assert.equal(exactViewReceipt({ ...task, ...mismatched }, 1, evidence, new Map()), undefined);
  }
  assert.equal(exactViewReceipt(task, 1, { ...evidence, readScope: "other:desktop" }, new Map()), undefined);
  assert.ok(exactViewReceipt(task, 1, evidence, new Map()));
});

test("forwards a mapped Codex unread completion from before monitor startup during reconciliation", async () => {
  const projectPath = "/Users/fixture/work/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const completionId = codexUnreadCompletionId(taskId);
  const unreadThreadIds = new Set([taskId]);
  const currentReports = codexCurrentDesktopSignals({
    projectNamesByPath: new Map([[projectPath, "Project A"]]),
    threadProjectPathsById: new Map([[taskId, projectPath]]),
    unreadThreadIds,
    unreadStateLoaded: true,
    localProjectsLoaded: true,
    threadProjectAssignmentsLoaded: true,
    threadProjectMappingsComplete: true,
    loaded: true,
  });
  const reportedCompletionIds: string[] = [];

  assert.equal(await markInactiveCodexTasks(
    new Set([`${projectId}:${taskId}`]),
    undefined,
    async () => ({ ok: true, status: 200, data: { ok: true, data: [] } }),
    async (
      _projectName,
      status,
      _message,
      _cwd,
      _taskId,
      source,
      _terminalTty,
      _timestamp,
      _force,
      currentCompletionId = "",
    ) => {
      assert.equal(status, "waiting_confirm");
      assert.equal(source, "codex_desktop_unread");
      reportedCompletionIds.push(currentCompletionId);
      return "delivered";
    },
    currentReports,
  ), true);
  assert.deepEqual(reportedCompletionIds, [completionId]);
});

test("unanchored views require an existing completion and its observation time", async () => {
  const projectPath = "/synthetic/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const generation = "a".repeat(32);
  const updatedAtMs = 5000;
  const task = {
    task_id: taskId, project_id: projectId, cwd: projectPath, agent: "codex-desktop", platform: "macos",
    source: "codex_desktop_unread", current_status: "waiting_confirm", current_color: "yellow",
    generation, updated_at: new Date(updatedAtMs).toISOString(), last_message: "New reply",
    completion_id: codexUnreadCompletionId(taskId, 4000),
  };
  const state = {
    projectNamesByPath: new Map([[projectPath, "Project A"]]), threadProjectPathsById: new Map([[taskId, projectPath]]),
    unreadThreadIds: new Set([taskId]), unreadStateLoaded: true, localProjectsLoaded: true,
    threadProjectAssignmentsLoaded: true, threadProjectMappingsComplete: true, loaded: true,
  };
  for (const [present, viewTime, expected] of [
    [false, 4000, "codex_desktop_unread"], [true, 4999, undefined],
    [true, 5000, "codex_desktop_view_ack"], [true, 5001, "codex_desktop_view_ack"],
  ] as const) {
    const reports = codexCurrentDesktopSignals(state);
    const sent: unknown[][] = [];
    assert.equal(await markInactiveCodexTasks(new Set([`${projectId}:${taskId}`]), undefined,
      async () => ({ ok: true, status: 200, data: { ok: true, data: present ? [{
        project_id: projectId, project_name: "Project A", repo_path: projectPath, tasks: [task],
      }] : [] } } as never),
      async (...args) => { sent.push(args); return "delivered"; }, reports, undefined, "complete", undefined, {
        desktopRunning: true, processes: new Map(), unread: new Set(), mapped: new Set(), observedUnread: new Map(),
        views: new Map([[taskId, viewTime]]),
      }), true);
    assert.deepEqual(sent.map(args => [args[5], args[1], args[9], args[10]]), expected === undefined ? []
      : [[expected, present ? "confirmed" : "waiting_confirm",
        present ? task.completion_id : codexUnreadCompletionId(taskId), present ? generation : ""]]);
  }
});

test("does not force-post a current unread completion already acknowledged in daemon memory", async () => {
  const projectPath = "/Users/fixture/work/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const completionId = codexUnreadCompletionId(taskId);
  let reportCalls = 0;

  assert.equal(await markInactiveCodexTasks(
    new Set([`${projectId}:${taskId}`]),
    undefined,
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [],
        acknowledged_completions: [codexAcknowledgementRow({
          project_id: projectId,
          project_name: "Project A",
          task_id: taskId,
          source: "codex_desktop_view_ack",
          completion_id: completionId,
          cwd: projectPath,
          generation: "c".repeat(32),
        })],
      },
    }),
    async () => {
      reportCalls += 1;
      return "delivered";
    },
    [{
      projectName: "Project A",
      status: "waiting_confirm",
      message: "New reply",
      projectPath,
      taskId,
      source: "codex_desktop_unread",
      completionId,
    }],
  ), true);
  assert.equal(reportCalls, 0);
});

test("Codex unread reconciliation preserves an acknowledged identity across log rotation and late discovery", async () => {
  const projectPath = "/Users/fixture/work/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const threadOnly = codexUnreadCompletionId(taskId);
  const timestamped = codexUnreadCompletionId(taskId, 1_000);
  for (const [priorId, nextId] of [
    [timestamped, threadOnly],
    [threadOnly, timestamped],
    [threadOnly, codexUnreadCompletionId(taskId, 3_000)],
  ] as const) {
    const statuses: string[] = [];
    assert.equal(await markInactiveCodexTasks(
      new Set([`${projectId}:${taskId}`]),
      undefined,
      async () => ({ ok: true, status: 200, data: { ok: true, data: [], acknowledged_completions: [codexAcknowledgementRow({
        project_id: projectId,
        task_id: taskId,
        source: "codex_desktop_view_ack",
        completion_id: priorId,
        completion_observed_at_ms: 2_000,
        generation: "c".repeat(32),
      })] } }),
      async (_project, status) => { statuses.push(status); return "delivered"; },
      [{ projectName: "Project A", status: "waiting_confirm", message: "New reply", projectPath, taskId,
        source: "codex_desktop_unread", completionId: nextId }],
    ), true);
    assert.deepEqual(statuses, []);
  }
});

test("a Codex view must match the result and be at least as recent as the task", async () => {
  const projectPath = "/Users/fixture/work/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const completionId = codexUnreadCompletionId(taskId);
  const updatedAt = "2026-08-03T03:00:00.000Z";
  const updated = Date.parse(updatedAt);
  const previous = codexUnreadCompletionId(taskId, updated - 1_000);
  for (const [viewed, offset, accepted] of [
    [completionId, 60_000, true],
    [completionId, 0, true],
    [completionId, -1, false],
    [previous, 60_000, false],
    [previous, -1, false],
  ] as const) {
    const generation = "7".repeat(32);
    const task = {
      project_id: projectId, task_id: taskId, cwd: projectPath, agent: "codex-desktop", platform: "macos",
      source: "codex_desktop_unread", current_status: "waiting_confirm", current_color: "yellow",
      last_message: "New reply", completion_id: completionId, generation, updated_at: updatedAt,
    } as const;
    const reports: unknown[][] = [];
    const ok = await markInactiveCodexTasks(
      new Set([projectId + ":" + taskId]),
      undefined,
      async () => ({ ok: true, status: 200, data: { ok: true, data: [{
        project_id: projectId, project_name: "Project A", repo_path: projectPath, tasks: [task],
        current_status: task.current_status, current_color: task.current_color,
      }] } }),
      async (...args) => { reports.push(args); return "delivered"; },
      [{
        projectName: "Project A", status: "confirmed", message: "Seen", projectPath, taskId,
        source: "codex_desktop_view_ack", completionId: viewed, viewObservedAtMs: updated + offset,
      }],
      new CodexReportTracker(),
    );
    assert.equal(ok, true);
    assert.equal(reports.length, accepted ? 1 : 0, "same result=" + (viewed === completionId) + ", offset=" + offset);
    if (accepted) {
      const [, status, , , id, source, , , , result, expectedGeneration] = reports[0];
      assert.deepEqual([status, id, source, result, expectedGeneration],
        ["confirmed", taskId, "codex_desktop_view_ack", completionId, generation]);
    }
  }
});

test("prevalidates Codex task generation and updated_at before any view acknowledgement", async () => {
  const projectPath = "/Users/fixture/work/project-a";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  for (const invalidCase of [
    { name: "missing generation", field: "generation", value: undefined },
    { name: "missing updated_at", field: "updated_at", value: undefined },
    { name: "invalid generation", field: "generation", value: "A".repeat(32) },
    { name: "invalid updated_at", field: "updated_at", value: "not-a-time" },
  ] as const) {
    let reportCalls = 0;
    const task: Record<string, unknown> = {
      project_id: projectId,
      agent: "codex-desktop",
      platform: "macos",
      source: "codex_desktop_unread",
      task_id: taskId,
      cwd: projectPath,
      generation: "9".repeat(32),
      updated_at: "2026-08-03T03:00:00.000Z",
    };
    if (invalidCase.value === undefined) delete task[invalidCase.field];
    else task[invalidCase.field] = invalidCase.value;
    assert.equal(await markInactiveCodexTasks(
      new Set([`${projectId}:${taskId}`]),
      undefined,
      async () => ({
        ok: true,
        status: 200,
        data: {
          ok: true,
          data: [{
            project_id: projectId,
            project_name: "Project A",
            repo_path: projectPath,
            tasks: [task],
          }],
          acknowledged_completions: [codexAcknowledgementRow({
            project_id: projectId,
            project_name: "Project A",
            task_id: "older-ack",
            completion_id: "a".repeat(64),
          })],
        },
      } as never),
      async () => {
        reportCalls += 1;
        return "delivered";
      },
      [{
        projectName: "Project A",
        status: "confirmed",
        message: "Seen",
        projectPath,
        taskId,
        source: "codex_desktop_view_ack",
        completionId: codexUnreadCompletionId(taskId),
        viewObservedAtMs: Date.parse("2026-08-03T03:01:00.000Z"),
      }],
    ), false, invalidCase.name);
    assert.equal(reportCalls, 0, invalidCase.name);
  }
});

test("clears a Codex acknowledgement with its generation when the source is empty", async () => {
  const projectId = "codex-ack-without-cwd";
  const taskId = "0000000d-0000-4000-9000-00000000000d";
  const completionId = codexUnreadCompletionId(taskId);
  const generation = "d".repeat(32);
  const reports: string[] = [];

  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [],
        acknowledged_completions: [codexAcknowledgementRow({
          project_id: projectId,
          project_name: "Project Without Cwd",
          task_id: taskId,
          completion_id: completionId,
          generation,
        })],
      },
    }),
    async (
      _projectName,
      status,
      _message,
      cwd,
      reportedTaskId,
      _source,
      _terminalTty,
      _timestamp,
      force,
      _completionId,
      expectedGeneration,
      projectIdOverride,
    ) => {
      reports.push([
        status,
        cwd,
        reportedTaskId,
        String(force),
        expectedGeneration,
        projectIdOverride,
      ].join(":"));
      return "delivered";
    },
  ), true);
  assert.deepEqual(reports, [
    `inactive::${taskId}:true:${generation}:${projectId}`,
  ]);
});

test("fails Codex acknowledgement reconciliation closed for invalid generations", async () => {
  let reportCalls = 0;
  const acknowledgement = (taskId: string, generation?: string) => ({
    project_id: "codex-invalid-ack",
    project_name: "Invalid Ack",
    task_id: taskId,
    agent: "codex-desktop",
    platform: "macos",
    source: "ui_user_ack",
    completion_id: "e".repeat(64),
    ...(generation ? { generation } : {}),
  });
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [],
        acknowledged_completions: [
          acknowledgement("valid-before-invalid", "1".repeat(32)),
          acknowledgement("missing-generation"),
          acknowledgement("invalid-generation", "D".repeat(32)),
        ],
      },
    } as never),
    async () => {
      reportCalls += 1;
      return "delivered";
    },
  ), false);
  assert.equal(reportCalls, 0);
});

test("reports an old Codex acknowledgement generation as an unhealthy retry", async () => {
  const generation = "f".repeat(32);
  const expectedGenerations: string[] = [];
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    async () => ({
      ok: true,
      status: 200,
      data: {
        ok: true,
        data: [],
        acknowledged_completions: [codexAcknowledgementRow({
          project_id: "codex-old-ack",
          project_name: "Old Ack",
          task_id: "old-ack-task",
          completion_id: "a".repeat(64),
          generation,
        })],
      },
    }),
    async (
      _projectName,
      _status,
      _message,
      _cwd,
      _taskId,
      _source,
      _terminalTty,
      _timestamp,
      _force,
      _completionId,
      expectedGeneration,
    ) => {
      if (typeof expectedGeneration !== "string") {
        throw new Error("Codex acknowledgement reconciliation must provide a generation");
      }
      expectedGenerations.push(expectedGeneration);
      return "failed";
    },
  ), false);
  assert.deepEqual(expectedGenerations, [generation]);
});

test("production watcher reads only allowlisted current-view metadata with no content, database, or write path", () => {
  const source = ["watcher", "poll-scheduler", "process-discovery", "read-receipt-enhancer", "cold-boot-unread-enhancer"].map(name =>
    fs.readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8")).join("\n");
  const packageJson = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { scripts?: Record<string, string> };
  assert.equal(packageJson.scripts?.start, undefined);
  assert.doesNotMatch(source, /CODING_LIGHT_CODEX_WATCHER_POLL_ONCE/u);
  assert.doesNotMatch(source, /\breadCodexProcessTable\b/u);
  assert.doesNotMatch(source, /CODING_LIGHT_PS_BIN/u);
  assert.doesNotMatch(source, /createCodexAdaptivePoller\(\{\s*poll:\s*runCodexPoll/u);
  assert.match(source, /Codex polling requires a structured process snapshot/u);
  assert.doesNotMatch(source, /command=|commandWords|parseCommandArg/u);
  assert.doesNotMatch(source, /["'`]sessions["'`]/u);
  assert.doesNotMatch(source, /\.jsonl\b|rollout_path/u);
  assert.doesNotMatch(source, /\b(?:history|transcript)\b/iu);
  assert.doesNotMatch(source, /\b(?:guardian|tokenizeJavaScript)\b/iu);
  assert.doesNotMatch(source, /fs\.(?:readFile|write|append|truncate|createWriteStream)/u);
  assert.doesNotMatch(source, /fs\.readdirSync\(/u);
  assert.equal(source.match(/fs\.opendirSync\(/gu)?.length, 1);
  assert.match(source, /thread_stream_view_activity_changed/u);
  assert.doesNotMatch(source, /method=turn\/start/u);
  assert.doesNotMatch(source, /show notification/u);
  assert.match(source, /local-projects/u);
  assert.match(source, /thread-project-assignments/u);
  assert.match(source, /projectless-thread-ids/u);
  assert.doesNotMatch(source, /thread-workspace-state-v1|project-order|active-workspace-roots/u);
  assert.match(source, /CODEX_VIEW_EVENT_FIELDS/u);
  assert.doesNotMatch(source, /Reasoning summary|summaryPartCount/u);
  assert.doesNotMatch(source, /\b(?:DatabaseSync|node:sqlite|sqlite3)\b/iu);
  assert.doesNotMatch(source, /codexRecentForegroundCompletions/u);
  assert.equal(
    (source.match(/X-Coding-Lights-Watcher-Lease/gu) ?? []).length,
    1,
  );
  assert.equal((source.match(/codex-macos/gu) ?? []).length, 1);
  assert.doesNotMatch(source, /\bheartbeat\b/iu);
  assert.doesNotMatch(source, /\b(?:heartbeat|lease)(?:Timer|Interval|Timeout|Loop|Schedule)\b/iu);
  assert.doesNotMatch(source, /\bsetInterval\s*\(/u);
  assert.doesNotMatch(source, /\/events\b|postEvent/u);
  assert.match(source, /mappedStatus === "inactive"[\s\S]+codexReportTracker\.forget\(reportKey\)/u);
  const cacheEntry = source.match(
    /interface CodexViewLogCacheEntry extends CodexViewLogIdentity \{([\s\S]*?)\n\}/u,
  )?.[1] ?? "";
  assert.match(cacheEntry, /viewActivities: readonly CodexDesktopViewActivity\[\];/u);
  assert.match(cacheEntry, /processedSize: number;/u);
  assert.doesNotMatch(cacheEntry, /\b(?:buffer|body|content|line|raw|text)\b/iu);
  assert.doesNotMatch(source, /Codex Desktop Adapter \(macOS\) starting|Adaptive polling active=|Shutting down/u);
});

test("Codex optional conversation publisher isolates permission, current identity, throttle and display failures", async () => {
  const a="00000006-0000-4000-8000-000000000006", parent="00000009-0000-4000-8000-000000000009";
  const task = {task_id:a,project_id:"fixture",agent:"codex-desktop",platform:"macos",source:"codex-desktop-adapter",
    current_status:"working",current_color:"green" as const,generation:"a".repeat(32)};
  let enabled=false, now=0, reads=0;
  const events: Record<string, unknown>[]=[];
  const value={id:a,title:"Original name",parent_id:parent,parent_title:"Parent",relation:"branch" as const};
  const publish=createCodexConversationPublisher({
    readConfig:()=>({codexSessionAccessEnabled:true,codexConversationMetadataAccessEnabled:enabled}),now:()=>now,
    readPresentations:ids=>{ reads++;assert.deepEqual([...ids],[a]);return new Map([[a,value]]); },
    deliver:async event=>{events.push(event);throw Error("test rejection");},
  });
  await publish([task]);assert.equal(reads,0);assert.equal(events.length,0);
  await publish([{...task,conversation:value}]);assert.equal(events.length,1);assert.equal(events[0]!.conversation,null);
  enabled=true;events.length=0;
  await publish([]);assert.equal(reads,0);
  await publish([{...task,terminal_tty:"ttys007"},{...task,task_id:"codex-desktop-process-7"}]);assert.equal(reads,0);
  await publish([task]);assert.equal(reads,1);assert.equal(events.length,1);
  assert.deepEqual(events[0],{project_id:"fixture",task_id:a,agent:"codex-desktop",platform:"macos",client_surface:"desktop",
    source:"codex_desktop_metadata",status:"metadata",expected_generation:"a".repeat(32),conversation:value});
  assert.equal(task.current_status,"working");
  now=14999;await publish([task]);assert.equal(reads,1);
  now=15000;await publish([{...task,conversation:{relation:"branch",parent_title:"Parent",parent_id:parent,title:"Original name",id:a}}]);
  assert.equal(reads,2);assert.equal(events.length,1,"field order alone cannot republish a display update");
});

test("Codex conversation publishing limits delivery to eight exact current generations", async () => {
  const tasks=Array.from({length:12},(_,i)=>({task_id:`${String(i).padStart(8,"0")}-1234-4234-8234-123456789abc`,
    project_id:"p",agent:"codex-desktop",source:"codex_desktop_unread",platform:"macos",generation:"b".repeat(32),
    current_status:"waiting_confirm",current_color:"yellow" as const}));
  const events:Record<string,unknown>[]=[];
  const publish=createCodexConversationPublisher({readConfig:()=>({codexSessionAccessEnabled:true,codexConversationMetadataAccessEnabled:true}),
    readPresentations:ids=>new Map([...ids].map(id=>[id,{id,title:"Name"}])), deliver:async event=>{events.push(event);}});
  await publish(tasks);assert.equal(events.length,8);assert.ok(events.every(e=>e.expected_generation==="b".repeat(32)));
});

test("Codex titles rotate past 32 IDs even when every delivery fails, then clear on revocation", async () => {
  let enabled = true, now = 0;
  const attempted = new Set<string>();
  const revoked: string[] = [];
  const tasks = Array.from({length: 70}, (_, i) => ({
    task_id: `${String(i).padStart(8, "0")}-1234-4234-8234-123456789abc`,
    project_id: "fixture", agent: "codex-desktop", source: "codex_hook_stop", platform: "macos",
    generation: "a".repeat(32), current_status: "waiting_confirm", current_color: "yellow" as const,
  }));
  const publish = createCodexConversationPublisher({
    now: () => now,
    readConfig: () => ({ codexSessionAccessEnabled: true, codexConversationMetadataAccessEnabled: enabled }),
    readPresentations: ids => {
      assert.ok(enabled && ids.size <= 32);
      return new Map([...ids].map(id => [id, {id, title: "Current title"}]));
    },
    deliver: async event => {
      const id = String(event.task_id);
      if (event.conversation === null) revoked.push(id);
      else { attempted.add(id); throw Error("retry"); }
    },
  });
  for (let poll = 0; poll < 9; poll++) { await publish(tasks); now += 15_000; }
  assert.deepEqual(attempted, new Set(tasks.map(t => t.task_id)));
  enabled = false;
  await publish(tasks.map(t => ({ ...t, conversation: { id: t.task_id, title: "cached" } })));
  assert.equal(revoked.length, tasks.length);
});

test("degraded Codex account authority revokes display metadata using the same GET without private reads or task retirement", async () => {
  const id="00000006-0000-4000-8000-000000000006",cwd="/tmp/metadata-degraded-fixture",projectId=projectIdFromPath(cwd);
  const task={task_id:id,project_id:projectId,agent:"codex-desktop",platform:"macos",source:"codex-desktop-adapter",
    cwd,current_status:"working",current_color:"green" as const,generation:"c".repeat(32),updated_at:"2026-11-02T01:00:00.000Z",
    conversation:{id,title:"Current label"}};
  const posted:Record<string,unknown>[]=[];let loads=0,retirements=0,reads=0;
  const publisher=createCodexConversationPublisher({readConfig:()=>({codexSessionAccessEnabled:true,codexConversationMetadataAccessEnabled:true}),
    readPresentations:()=>{reads++;throw Error("must never read on degraded identity");},deliver:async p=>{posted.push(p);}});
  const ok=await markInactiveCodexTasks(new Set(),undefined,async()=>{loads++;return {ok:true,status:200,data:{ok:true,data:[{
    project_id:projectId,project_name:"Fixture",repo_path:cwd,current_status:"working",current_color:"green",tasks:[task],
  }]}};},async()=>{retirements++;return "delivered";},[],new CodexReportTracker(),"positive_only",publisher);
  assert.equal(ok,true);assert.equal(loads,1);assert.equal(reads,0);assert.equal(retirements,0);
  assert.equal(posted.length,1);assert.equal(posted[0]!.conversation,null);assert.equal(posted[0]!.expected_generation,task.generation);
  assert.equal(task.current_status,"working");
});

test("Codex desktop view acknowledgement degrades watcher health on failed delivery but stays healthy on stale conflict", async () => {
  const projectPath = "/tmp/codex-view-health-project";
  const projectId = projectIdFromPath(projectPath);
  const taskId = "00000017-0000-4000-9000-000000000017";
  const completionId = codexUnreadCompletionId(taskId);
  const generation = "e".repeat(32);
  const updatedAt = "2026-08-03T03:00:00.000Z";
  const loadProjects = async () => ({
    ok: true,
    status: 200,
    data: {
      ok: true,
      data: [{
        project_id: projectId,
        project_name: "View Health Project",
        repo_path: projectPath,
        current_status: "waiting_confirm",
        current_color: "yellow" as const,
        tasks: [{
          task_id: taskId,
          project_id: projectId,
          agent: "codex-desktop",
          platform: "macos" as const,
          source: "codex_hook_stop",
          cwd: projectPath,
          current_status: "waiting_confirm",
          current_color: "yellow" as const,
          completion_id: completionId,
          generation,
          updated_at: updatedAt,
        }],
      }],
    },
  });
  const receiptReport = [{
    projectName: "View Health Project",
    status: "confirmed",
    message: "Seen",
    projectPath,
    taskId,
    source: "codex_desktop_view_ack",
    completionId,
    viewObservedAtMs: Date.parse("2026-08-03T03:01:00.000Z"),
  }];

  assert.equal(
    await markInactiveCodexTasks(new Set([`${projectId}:${taskId}`]), undefined, loadProjects, async () => "conflict", receiptReport),
    true,
    "stale conflict on read receipt must keep watcher healthy",
  );
  assert.equal(
    await markInactiveCodexTasks(new Set([`${projectId}:${taskId}`]), undefined, loadProjects, async () => "failed", receiptReport),
    false,
    "real delivery failure on read receipt must degrade watcher health",
  );

  const emptyLoad = async () => ({ ok: true, status: 200, data: { ok: true, data: [] } });
  const unreadReport = [{
    projectName: "View Health Project",
    status: "waiting_confirm",
    message: "New reply",
    projectPath,
    taskId,
    source: "codex_desktop_unread",
    completionId,
  }];
  assert.equal(
    await markInactiveCodexTasks(new Set([`${projectId}:${taskId}`]), undefined, emptyLoad, async () => "conflict", unreadReport),
    true,
    "stale conflict on cold-boot unread backfill must keep watcher healthy",
  );
  assert.equal(
    await markInactiveCodexTasks(new Set([`${projectId}:${taskId}`]), undefined, emptyLoad, async () => "failed", unreadReport),
    false,
    "real delivery failure on cold-boot unread backfill must degrade watcher health",
  );
});
