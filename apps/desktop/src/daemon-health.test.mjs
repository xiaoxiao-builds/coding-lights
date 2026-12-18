import assert from "node:assert/strict";
import test from "node:test";

import {
  readDesktopProjects,
  classifyWebSocketHealthMessage,
  createDaemonTransportAuthority,
  monitoringIncompleteNotice,
} from "./daemon-health.ts";
import { applyLanguage } from "./language.ts";

const epoch = "a".repeat(32);
const project = project_id => ({ project_id, project_name: project_id, current_status: "running", current_color: "green", tasks: [] });
const page = (ids, revision, next_cursor, daemon_epoch = epoch) => ({
  ok: true, tools: [], data: ids.map(project), quotas: [], global_color: "green", daemon_epoch, revision, next_cursor,
});

test("pagination discards an expired revision and follows only the new first page", async () => {
  const replies = [page(["old"], 1, 1), page(["new1"], 2, 1), page(["new2"], 2)];
  const paths = [];
  const result = await readDesktopProjects(async path => { paths.push(path); return Response.json(replies.shift()); });
  assert.deepEqual(paths, ["/projects?cursor=0&limit=64", "/projects?cursor=1&limit=64&revision=1", "/projects?cursor=1&limit=64&revision=2"]);
  assert.deepEqual(result.snapshot.data, ["new1", "new2"].map(project));
});

test("a daemon restart with the same revision restarts at cursor zero", async () => {
  const replies = [page(["old"], 1, 1), page(["wrong offset"], 1, undefined, "b".repeat(32)), page(["complete"], 1, undefined, "b".repeat(32))];
  const paths = [];
  const result = await readDesktopProjects(async path => { paths.push(path); return Response.json(replies.shift()); });
  assert.equal(paths[2], paths[0]);
  assert.deepEqual(result.snapshot.data, [project("complete")]);
});

test("invalid pages, non-advancing cursors and endless churn never yield partial projects", async () => {
  for (const invalid of [{ ok: true, data: [{project_id: "p1"}] }, page([], 1, 1), { ...page([], 1), watcher_leases: [] },
    { ...page([], 1), quotas: null }, { ...page([], 1), tool_states: null }, { ...page([], 1), revision: 0.5 },
    { ...page([], 1), global_color: "blue" }, { ...page([], 1), daemon_epoch: "old" }, page([], 1, -1)]) {
    const result = await readDesktopProjects(async () => Response.json(invalid));
    assert.deepEqual(result, { connected: false });
  }
  let requests = 0;
  const result = await readDesktopProjects(async () => Response.json(page(["new"], ++requests, 1)));
  assert.deepEqual(result, { connected: false });
  assert.equal(requests, 64);
});

test("treats explicit WebSocket health as the connection authority", () => {
  assert.equal(classifyWebSocketHealthMessage({
    type: "health_updated",
    status: "running",
    state_store: "memory",
  }), true);
  assert.equal(classifyWebSocketHealthMessage({
    type: "health_updated",
    status: "degraded",
    state_store: "memory",
  }), false);
  assert.equal(classifyWebSocketHealthMessage({ type: "projects_snapshot", projects: [] }), undefined);
});

test("never lets an older REST result override WebSocket health", () => {
  const authority = createDaemonTransportAuthority();
  const startupRest = authority.beginRest();
  assert.equal(authority.shouldApplyRest(startupRest), true);

  authority.webSocketOpened();
  assert.equal(authority.shouldApplyRest(startupRest), false);
  const restWhileSocketIsOpen = authority.beginRest();
  assert.equal(authority.shouldApplyRest(restWhileSocketIsOpen), false);

  authority.webSocketHealthUpdated();
  assert.equal(authority.shouldApplyRest(restWhileSocketIsOpen), false);

  authority.webSocketClosed();
  const fallbackRest = authority.beginRest();
  assert.equal(authority.shouldApplyRest(fallbackRest), true);
  authority.webSocketOpened();
  assert.equal(authority.shouldApplyRest(fallbackRest), false);
});

test("monitoringIncompleteNotice distinguishes capacity overflow from degraded monitoring lanes", () => {
  try {
    applyLanguage("zh", "zh");
    assert.match(monitoringIncompleteNotice(), /上限/u);
    assert.match(monitoringIncompleteNotice(["capacity"]), /安全上限/u);
    assert.doesNotMatch(monitoringIncompleteNotice(["claude"]), /上限/u);
    assert.match(monitoringIncompleteNotice(["claude"]), /Claude Code 监测暂时异常/u);
    assert.match(monitoringIncompleteNotice(["grok-build", "codex"]), /Grok Build \/ Codex 监测暂时异常/u);
    assert.match(monitoringIncompleteNotice(["monitor"]), /后台采集服务 监测暂时异常/u);
    assert.match(monitoringIncompleteNotice(["antigravity", "capacity"]), /Antigravity 监测暂时异常，且部分会话曾达上限/u);

    const customTools = [{
      id: "synthetic-agent",
      display_name: "Synthetic Agent",
      short_label: "Syn",
      rail_label: "Syn",
      delegation_label: "Syn",
      thread_kind: "session",
      aliases: [],
      capabilities: [],
    }];
    assert.match(monitoringIncompleteNotice(["synthetic-agent"], customTools), /Synthetic Agent 监测暂时异常/u);

    applyLanguage("en", "zh");
    assert.match(monitoringIncompleteNotice(["capacity"]), /safety limit/u);
    assert.doesNotMatch(monitoringIncompleteNotice(["claude"]), /limit/u);
    assert.match(monitoringIncompleteNotice(["claude"]), /Claude Code monitoring is temporarily degraded/u);
    assert.match(monitoringIncompleteNotice(["monitor"]), /Background collector monitoring is temporarily degraded/u);
    assert.match(monitoringIncompleteNotice(["antigravity", "capacity"]), /Antigravity monitoring is degraded and the session safety limit was reached/u);
  } finally {
    applyLanguage("system", "zh");
  }
});
