import assert from "node:assert/strict";
import { CODEX_DESKTOP_UNLINKED_PROJECT_ID } from "@coding-lights/shared";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  CodexReportTracker,
  loadCodexProjectsSnapshot,
  markInactiveCodexTasks,
  projectIdFromPath,
} from "./watcher.js";
import {
  codexCurrentDesktopSignals,
  findCodexGlobalStatePath,
  inspectCodexDesktopStateHealth,
  readCodexDesktopState,
  readCodexCurrentDesktopState,
} from "./cold-boot-unread-enhancer.js";
import { parseCodexDesktopViewActivityLine } from "./read-receipt-enhancer.js";
import { codexDaemonEndpoints, codexRuntimeConfigPath, readCodexUnreadBinding } from "./watcher-runtime.js";
import { createCodexConversationPublisher } from "./title-enhancer.js";
import {
  LOCAL_PROJECT_A,
  UUID_LOCAL_PROJECT,
  UNREAD_BINDING,
  unreadState,
} from "./__tests__/watcher-fixture.js";

test("keeps direct source adapter defaults outside the installed namespace", () => {
  assert.deepEqual(codexDaemonEndpoints({}), {
    baseUrl: "http://127.0.0.1:18765",
    eventUrl: "http://127.0.0.1:18765/event",
  });
  assert.deepEqual(codexDaemonEndpoints({ CODING_LIGHT_DAEMON_PORT: "8765" }), {
    baseUrl: "http://127.0.0.1:8765",
    eventUrl: "http://127.0.0.1:8765/event",
  });
  assert.deepEqual(codexDaemonEndpoints({ CODING_LIGHT_DAEMON_PORT: "8765@attacker.invalid" }), {
    baseUrl: "http://127.0.0.1:18765",
    eventUrl: "http://127.0.0.1:18765/event",
  });
  assert.equal(codexRuntimeConfigPath({
    env: {},
    platform: "darwin",
    homeDir: "/Users/fixture",
  }), "/Users/fixture/Library/Application Support/CodingLightsSource/runtime.json");
  assert.equal(codexRuntimeConfigPath({
    env: { LOCALAPPDATA: "C:\\Users\\fixture\\AppData\\Local" },
    platform: "win32",
    homeDir: "C:\\Users\\fixture",
  }), "C:\\Users\\fixture\\AppData\\Local\\CodingLightsSource\\runtime.json");
  assert.equal(codexRuntimeConfigPath({
    env: {},
    platform: "linux",
    homeDir: "/home/fixture",
  }), "/home/fixture/.coding-lights-source/runtime.json");
});

test("marks Codex current-state reconciliation as an in-memory watcher lease", async () => {
  const requests: Array<{
    url: string;
    headers: Record<string, string> | undefined;
  }> = [];
  await loadCodexProjectsSnapshot(async (url, options) => {
    requests.push({ url, headers: options.headers });
    return {
      ok: true,
      status: 200,
      data: { ok: true, data: [], acknowledged_completions: [] },
    };
  });

  assert.deepEqual(requests, [{
    url: "http://127.0.0.1:18765/projects",
    headers: { "X-Coding-Lights-Watcher-Lease": "codex-macos" },
  }]);
});

test("Codex project identity matches shared vectors, separates same basenames, and honors overrides", (t) => {
  const fixturePath = new URL(
    "../../../packages/platform/fixtures/project-identity.json",
    import.meta.url,
  );
  const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as {
    vectors: Array<{
      name: string;
      platform: "posix" | "windows";
      input: string;
      project_id: string;
    }>;
  };
  for (const vector of fixture.vectors) {
    assert.equal(
      projectIdFromPath(vector.input, {
        platform: vector.platform === "windows" ? "win32" : "darwin",
        nativePlatform: "fixture",
      }),
      vector.project_id,
      vector.name,
    );
  }
  assert.notEqual(
    projectIdFromPath("/Users/fixture/company/demo", { nativePlatform: "fixture" }),
    projectIdFromPath("/Users/fixture/personal/demo", { nativePlatform: "fixture" }),
  );

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "codex-project-id-")));
  const project = path.join(root, "configured");
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, ".coding-light.json"),
    `${JSON.stringify({ project_id: "stable-id", project_name: "Stable Name" })}\n`,
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(projectIdFromPath(project), "stable-id");
});

test("fails closed instead of reconciling a truncated Codex global state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-global-state-"));
  const statePath = path.join(root, ".codex-global-state.json");
  const projectPaths = Array.from({ length: 200 }, (_, index) => path.join(root, `project-${index}`));
  const localProjects = Object.fromEntries(projectPaths.map((projectPath, index) => {
    const projectId = `local-${index.toString(16).padStart(32, "0")}`;
    return [projectId, { id: projectId, name: `Project ${index}`, rootPaths: [projectPath] }];
  }));
  fs.writeFileSync(statePath, JSON.stringify({
    "local-projects": localProjects,
    "thread-project-assignments": {},
    ...unreadState([]),
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const state = readCodexDesktopState(statePath);
  assert.equal(state.loaded, false);
  assert.equal(state.projectNamesByPath.size, 0);
  assert.equal(state.threadProjectPathsById.size, 0);
  assert.equal(state.unreadThreadIds.size, 0);

  const symlinkPath = path.join(root, "state-link.json");
  fs.symlinkSync(statePath, symlinkPath);
  assert.equal(readCodexDesktopState(symlinkPath).loaded, false);

  const oversizedPath = path.join(root, "state-oversized.json");
  fs.writeFileSync(oversizedPath, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
  assert.equal(readCodexDesktopState(oversizedPath).loaded, false);
});

test("accepts a current UUID local-project identity without relaxing malformed ids", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-uuid-project-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, ".codex-global-state.json");
  const projectPath = path.join(root, "project");
  const threadId = "00000002-0000-7000-a000-000000000002";
  const state = {
    "local-projects": {
      [UUID_LOCAL_PROJECT]: { id: UUID_LOCAL_PROJECT, rootPaths: [projectPath] },
    },
    "thread-project-assignments": {
      [threadId]: { projectId: UUID_LOCAL_PROJECT, projectKind: "local" },
    },
    ...unreadState([]),
  };
  fs.writeFileSync(statePath, JSON.stringify(state));
  const loaded = readCodexDesktopState(statePath);
  assert.equal(loaded.loaded, true);
  assert.equal(loaded.threadProjectPathsById.get(threadId), projectPath);
  const invalid = "12345678-1234-4234-8234-123456789abz";
  const invalidStatePath = path.join(root, ".codex-global-state-invalid.json");
  fs.writeFileSync(invalidStatePath, JSON.stringify({
    ...state,
    "local-projects": { [invalid]: { id: invalid, rootPaths: [projectPath] } },
  }));
  assert.equal(readCodexDesktopState(invalidStatePath).loaded, false);
});

test("decodes only selected current-state strings and reuses an unchanged snapshot", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-selective-state-"));
  const statePath = path.join(root, ".codex-global-state.json");
  const projectPath = path.join(root, "current-project");
  const threadId = "00000002-0000-7000-a000-000000000002";
  const privateBodyMarker = "PRIVATE_BODY_MARKER_MUST_NOT_BE_DECODED";
  fs.writeFileSync(statePath, JSON.stringify({
    "local-projects": {
      [LOCAL_PROJECT_A]: {
        id: LOCAL_PROJECT_A,
        name: "Current Project",
        rootPaths: [projectPath],
        ignored: { prompt: privateBodyMarker, response: privateBodyMarker },
      },
    },
    "thread-project-assignments": {
      [threadId]: {
        projectId: LOCAL_PROJECT_A,
        projectKind: "local",
        ignored: { prompt: privateBodyMarker },
      },
    },
    ...unreadState([threadId]),
    "electron-persisted-atom-state": {
      "prompt-history": [{
        draft: privateBodyMarker,
      }],
    },
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const decodedTokens: string[] = [];
  const decodeSelectedString = (token: string): string => {
    assert.doesNotMatch(token, new RegExp(privateBodyMarker, "u"));
    decodedTokens.push(token);
    const value = JSON.parse(token) as unknown;
    assert.equal(typeof value, "string");
    return value as string;
  };
  const originalOpenSync = fs.openSync;
  let openCalls = 0;
  t.mock.method(fs, "openSync", ((...args: unknown[]) => {
    openCalls += 1;
    return Reflect.apply(originalOpenSync, fs, args) as number;
  }) as typeof fs.openSync);

  const first = readCodexDesktopState(statePath, decodeSelectedString, UNREAD_BINDING);
  const firstOpenCalls = openCalls;
  const firstDecodeCalls = decodedTokens.length;
  assert.equal(first.loaded, true);
  assert.equal(first.localProjectsLoaded, true);
  assert.equal(first.threadProjectAssignmentsLoaded, true);
  assert.equal(first.threadProjectMappingsComplete, true);
  assert.equal(first.threadProjectPathsById.get(threadId), projectPath);
  assert.deepEqual([...first.unreadThreadIds], [threadId]);
  assert.ok(firstOpenCalls > 0);
  assert.ok(firstDecodeCalls > 0);

  const second = readCodexDesktopState(statePath, decodeSelectedString, UNREAD_BINDING);
  assert.strictEqual(second, first);
  assert.equal(openCalls, firstOpenCalls);
  assert.equal(decodedTokens.length, firstDecodeCalls);
});

test("rejects invalid JSON escapes in skipped Codex state without decoding private strings", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-skipped-escape-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const metadata = '"local-projects":{},"thread-project-assignments":{}';
  const marker = "PRIVATE_SKIPPED_STRING";
  const invalidStrings = [
    `"${marker}\\x"`,
    `"${marker}\\v"`,
    `"${marker}\\u123x"`,
    `"${marker}\\u123"`,
    `"${marker}\\u"`,
    `"${marker}\\${String.fromCharCode(0x0a)}"`,
  ];
  let skippedStringDecoded = false;
  const decodeSelectedString = (token: string): string => {
    if (token.includes(marker)) skippedStringDecoded = true;
    return JSON.parse(token) as string;
  };

  for (const [index, token] of invalidStrings.entries()) {
    const cases = [
      `{${metadata},"ignored":${token}}`,
      `{${metadata},"ignored":{${token}:[]}}`,
      `{${metadata},"electron-persisted-atom-state":{"ignored":[${token}]}}`,
    ];
    for (const [placement, body] of cases.entries()) {
      const statePath = path.join(root, `case-${index}-${placement}.json`);
      fs.writeFileSync(statePath, body);
      const state = readCodexDesktopState(statePath, decodeSelectedString);
      assert.equal(skippedStringDecoded, false, "skipped state must not reach the string decoder");
      assert.equal(state.loaded, false, `escape ${index}, placement ${placement}`);
      assert.equal(state.unreadStateLoaded, false);
      assert.equal(state.projectNamesByPath.size, 0);
      assert.equal(state.threadProjectPathsById.size, 0);
    }
  }
});

test("rejects invalid UTF-8 in skipped Codex strings before decoding selected metadata", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-skipped-utf8-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const invalidSequences = [
    [0x80],
    [0xc0, 0xaf],
    [0xe2, 0x82],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
  ];
  const metadata = '"local-projects":{},"thread-project-assignments":{}';
  for (const [index, bytes] of invalidSequences.entries()) {
    const cases = [
      [`{${metadata},"ignored":"PRIVATE_`, '"}'],
      [`{${metadata},"PRIVATE_`, '":null}'],
    ];
    for (const [placement, [prefix, suffix]] of cases.entries()) {
      const statePath = path.join(root, `case-${index}-${placement}.json`);
      fs.writeFileSync(statePath, Buffer.concat([
        Buffer.from(prefix),
        Buffer.from(bytes),
        Buffer.from(suffix),
      ]));
      let decodedTokens = 0;
      const state = readCodexDesktopState(statePath, () => {
        decodedTokens += 1;
        throw new Error("invalid UTF-8 must be rejected before token decoding");
      });
      assert.equal(state.loaded, false, `UTF-8 ${index}, placement ${placement}`);
      assert.equal(decodedTokens, 0);
    }
  }
});

test("accepts valid skipped Unicode and escapes and recovers after an invalid Codex snapshot", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-skipped-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, "state.json");
  const projectPath = path.join(root, "project");
  const threadId = "00000002-0000-7000-a000-000000000002";
  const marker = "PRIVATE_SKIPPED_STRING";
  const validState = JSON.stringify({
    "local-projects": {
      [LOCAL_PROJECT_A]: {
        id: LOCAL_PROJECT_A,
        rootPaths: [projectPath],
        ignored: `${marker} 中文 😀 \\ \" / \b \f \n \r \t ${"x".repeat(64 * 1024)}`,
      },
    },
    "thread-project-assignments": {
      [threadId]: { projectId: LOCAL_PROJECT_A, projectKind: "local" },
    },
    ...unreadState([threadId]),
  });
  const withEscapedUnicode = validState.slice(0, -1)
    + `,"ignored-escapes":"${marker}\\/\\u0041\\ud83d\\ude00\\ud800\\udfff"}`;
  const decodedTokens: string[] = [];
  const decodeSelectedString = (token: string): string => {
    assert.ok(!token.includes(marker), "skipped state must not reach the string decoder");
    decodedTokens.push(token);
    return JSON.parse(token) as string;
  };

  fs.writeFileSync(statePath, `{ "ignored":"${marker}\\q" }`);
  assert.equal(readCodexDesktopState(statePath, decodeSelectedString).loaded, false);
  fs.writeFileSync(statePath, withEscapedUnicode);
  const state = readCodexDesktopState(statePath, decodeSelectedString, UNREAD_BINDING);
  assert.equal(state.loaded, true);
  assert.equal(state.threadProjectMappingsComplete, true);
  assert.equal(state.threadProjectPathsById.get(threadId), projectPath);
  assert.deepEqual([...state.unreadThreadIds], [threadId]);
  assert.ok(decodedTokens.length > 0);
  const decodeCalls = decodedTokens.length;
  assert.strictEqual(readCodexDesktopState(statePath, decodeSelectedString, UNREAD_BINDING), state);
  assert.equal(decodedTokens.length, decodeCalls);
});

test("fails closed for malformed or duplicate latest Codex project mappings", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-latest-shape-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const threadId = "00000002-0000-7000-a000-000000000002";
  const localProject = `{"id":"${LOCAL_PROJECT_A}","rootPaths":["/safe/project"]}`;
  const unread = `${JSON.stringify(unreadState([])).slice(1, -1)}`;
  const cases = [
    `{"local-projects":[],"thread-project-assignments":{},${unread}}`,
    `{"local-projects":{},"thread-project-assignments":[],${unread}}`,
    `{"local-projects":{"${LOCAL_PROJECT_A}":${localProject},"${LOCAL_PROJECT_A}":${localProject}},"thread-project-assignments":{},${unread}}`,
    `{"local-projects":{"${LOCAL_PROJECT_A}":${localProject}},"thread-project-assignments":{"${threadId}":{"projectId":"${LOCAL_PROJECT_A}","projectKind":"local"},"${threadId}":{"projectId":"${LOCAL_PROJECT_A}","projectKind":"local"}},${unread}}`,
  ];

  for (const [index, body] of cases.entries()) {
    const statePath = path.join(root, `case-${index}.json`);
    fs.writeFileSync(statePath, body);
    const state = readCodexDesktopState(statePath);
    assert.equal(state.loaded, false);
    assert.equal(state.threadProjectPathsById.size, 0);
  }
});

test("streams a large Codex unread backlog but retains only loaded workspace threads", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-large-unread-state-"));
  const statePath = path.join(root, ".codex-global-state.json");
  const projectPath = path.join(root, "current-project");
  const currentThreadId = "00000002-0000-7000-a000-000000000002";
  const historicalThreadIds = Array.from(
    { length: 1_456 },
    (_, index) => `019fbca8-fc98-70a0-a729-${index.toString(16).padStart(12, "0")}`,
  );
  fs.writeFileSync(statePath, JSON.stringify({
    "local-projects": {
      [LOCAL_PROJECT_A]: {
        id: LOCAL_PROJECT_A,
        name: "Current Project",
        rootPaths: [projectPath],
      },
    },
    "thread-project-assignments": {
      [currentThreadId]: { projectId: LOCAL_PROJECT_A, projectKind: "local" },
    },
    ...unreadState([...historicalThreadIds, currentThreadId]),
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const state = readCodexDesktopState(statePath, undefined, UNREAD_BINDING);
  assert.equal(state.loaded, true);
  assert.equal(state.unreadStateLoaded, true);
  assert.deepEqual([...state.unreadThreadIds], [currentThreadId]);
  assert.equal(state.threadProjectPathsById.get(currentThreadId), projectPath);
});

test("binds Codex unread to the selected account and host without reusing another account's cache", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-identity-state-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, "state.json");
  const threadId = "00000002-0000-7000-a000-000000000002";
  const other = { identityKey: "c".repeat(64), hostKey: UNREAD_BINDING.hostKey };
  const state = {
    "local-projects": { [LOCAL_PROJECT_A]: { id: LOCAL_PROJECT_A, rootPaths: [root] } },
    "thread-project-assignments": {
      [threadId]: { projectId: LOCAL_PROJECT_A, projectKind: "local" },
    },
    "electron-thread-read-state-v1": {
      version: 1,
      unreadByIdentity: {
        [UNREAD_BINDING.identityKey]: { [UNREAD_BINDING.hostKey]: [threadId] },
        [other.identityKey]: { [other.hostKey]: [] },
      },
    },
  };
  fs.writeFileSync(statePath, JSON.stringify(state));
  const selected = readCodexDesktopState(statePath, undefined, UNREAD_BINDING);
  assert.equal(selected.unreadStateLoaded, true);
  assert.deepEqual([...selected.unreadThreadIds], [threadId]);
  const switched = readCodexDesktopState(statePath, undefined, other);
  assert.notStrictEqual(switched, selected);
  assert.equal(switched.unreadStateLoaded, true);
  assert.deepEqual([...switched.unreadThreadIds], []);
  assert.strictEqual(readCodexDesktopState(statePath, undefined, other), switched);
  const otherHost = readCodexDesktopState(statePath, undefined, {
    ...other, hostKey: `local:${"d".repeat(64)}`,
  });
  assert.equal(otherHost.unreadStateLoaded, true);
  assert.equal(otherHost.unreadThreadIds.size, 0);
  const otherAccount = readCodexDesktopState(statePath, undefined, {
    ...other, identityKey: "e".repeat(64),
  });
  assert.equal(otherAccount.unreadStateLoaded, true);
  assert.equal(otherAccount.unreadThreadIds.size, 0);
  fs.writeFileSync(statePath, JSON.stringify({
    ...state,
    "electron-thread-read-state-v1": { ...state["electron-thread-read-state-v1"], version: 2 },
  }));
  assert.equal(readCodexDesktopState(statePath, undefined, UNREAD_BINDING).unreadStateLoaded, false);
});

test("discards a Codex snapshot when the account switches during the read and recovers next poll", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-account-switch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, "state.json");
  fs.writeFileSync(statePath, JSON.stringify({
    "local-projects": {},
    "thread-project-assignments": {},
    ...unreadState([]),
  }));
  const other = { identityKey: "c".repeat(64), hostKey: UNREAD_BINDING.hostKey };
  const observations = [UNREAD_BINDING, other];
  const crossed = readCodexCurrentDesktopState(statePath, () => observations.shift() ?? other);
  assert.equal(crossed.loaded, false);
  assert.equal(crossed.unreadStateLoaded, false);
  const recovered = readCodexCurrentDesktopState(statePath, () => UNREAD_BINDING);
  assert.equal(recovered.loaded, true);
  assert.equal(recovered.unreadStateLoaded, true);
});

test("rejects retired or malformed Codex unread state without selecting an unrelated account", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-unread-shape-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statePath = path.join(root, "state.json");
  const base = { "local-projects": {}, "thread-project-assignments": {} };
  fs.writeFileSync(statePath, JSON.stringify({
    ...base,
    "electron-persisted-atom-state": { "unread-thread-ids-by-host-v1": { local: [] } },
  }));
  assert.equal(readCodexDesktopState(statePath, undefined, UNREAD_BINDING).unreadStateLoaded, false);
  fs.writeFileSync(statePath, JSON.stringify({
    ...base,
    "electron-thread-read-state-v1": {
      version: 1,
      unreadByIdentity: { ["c".repeat(64)]: { [UNREAD_BINDING.hostKey]: [] } },
    },
  }));
  assert.equal(readCodexDesktopState(statePath, undefined, UNREAD_BINDING).unreadStateLoaded, true);
  fs.writeFileSync(statePath, JSON.stringify({
    ...base,
    "electron-thread-read-state-v1": {
      version: 1,
      unreadByIdentity: { [UNREAD_BINDING.identityKey]: { [UNREAD_BINDING.hostKey]: [false] } },
    },
  }));
  assert.equal(readCodexDesktopState(statePath, undefined, UNREAD_BINDING).unreadStateLoaded, false);
});

test("derives only a bounded current Codex account binding from a protected auth snapshot", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-binding-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authPath = path.join(root, "auth.json");
  const nowMs = 1_700_000_000_000;
  const token = (accountId: string, userId: string, exp: number) => [
    Buffer.from('{"alg":"none"}').toString("base64url"),
    Buffer.from(JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId, user_id: userId },
      exp,
    })).toString("base64url"),
    "signature",
  ].join(".");
  const write = (accountId: string, userId: string, exp: number, recordedAccount = accountId) => {
    fs.writeFileSync(authPath, JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: token(accountId, userId, exp), account_id: recordedAccount },
    }), { mode: 0o600 });
    fs.chmodSync(authPath, 0o600);
  };
  write("account-a", "user-a", nowMs / 1000 + 3600);
  const binding = readCodexUnreadBinding(authPath, nowMs);
  assert.deepEqual(binding, {
    identityKey: createHash("sha256").update(JSON.stringify(["chatgpt", "account-a", "user-a"])).digest("hex"),
    hostKey: `local:${createHash("sha256").update(JSON.stringify(["local", "local", null])).digest("hex")}`,
  });
  write("account-a", "user-a", nowMs / 1000 - 1);
  assert.equal(readCodexUnreadBinding(authPath, nowMs), null);
  write("account-a", "user-a", nowMs / 1000 + 3600, "account-b");
  assert.equal(readCodexUnreadBinding(authPath, nowMs), null);
  fs.chmodSync(authPath, 0o644);
  assert.equal(readCodexUnreadBinding(authPath, nowMs), null);
  const linkPath = path.join(root, "auth-link.json");
  fs.symlinkSync(authPath, linkPath);
  assert.equal(readCodexUnreadBinding(linkPath, nowMs), null);
});

test("fails closed when an ignored Codex state value exceeds the nesting bound", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-deep-state-"));
  const statePath = path.join(root, ".codex-global-state.json");
  let nested: unknown = "ignored";
  for (let index = 0; index < 70; index += 1) nested = [nested];
  fs.writeFileSync(statePath, JSON.stringify({
    "local-projects": {},
    "thread-project-assignments": {},
    ignored: nested,
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.equal(readCodexDesktopState(statePath).loaded, false);
});

test("invalidates current-state cache after a same-size rewrite with restored mtime", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-rewritten-state-"));
  const statePath = path.join(root, ".codex-global-state.json");
  const projectA = path.join(root, "project-a");
  const projectB = path.join(root, "project-b");
  const stateForProject = (projectPath: string) => JSON.stringify({
    "local-projects": {
      [LOCAL_PROJECT_A]: { id: LOCAL_PROJECT_A, name: "Project", rootPaths: [projectPath] },
    },
    "thread-project-assignments": {},
    ...unreadState([]),
  });
  const firstBody = stateForProject(projectA);
  const secondBody = stateForProject(projectB);
  assert.equal(secondBody.length, firstBody.length);
  fs.writeFileSync(statePath, firstBody);
  const fixedTimestampSeconds = 1_700_000_000;
  fs.utimesSync(statePath, fixedTimestampSeconds, fixedTimestampSeconds);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const first = readCodexDesktopState(statePath, undefined, UNREAD_BINDING);
  const before = fs.statSync(statePath);
  assert.equal(first.projectNamesByPath.has(projectA), true);

  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  fs.writeFileSync(statePath, secondBody);
  fs.utimesSync(statePath, fixedTimestampSeconds, fixedTimestampSeconds);
  const after = fs.statSync(statePath);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.notEqual(after.ctimeMs, before.ctimeMs);

  const second = readCodexDesktopState(statePath, undefined, UNREAD_BINDING);
  assert.notStrictEqual(second, first);
  assert.equal(second.projectNamesByPath.has(projectA), false);
  assert.equal(second.projectNamesByPath.has(projectB), true);
});

test("reads Codex global state from .codex-global-state.sqlite, enforces bounds, and rejects unfocused host-app-server-manager view lines", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sqlite-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, ".codex-global-state.sqlite");
  const projectPath = path.join(dir, "demo-project");
  fs.mkdirSync(projectPath, { recursive: true });
  const threadId = "00000005-0000-7000-8000-000000000005";
  const projectId = "local-" + "c".repeat(32);
  const identityKey = "a".repeat(64);
  const hostKey = `local:${"b".repeat(64)}`;
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;");
  const insert = db.prepare("INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)");
  insert.run("global", "local-projects", JSON.stringify({ [projectId]: { id: projectId, name: "demo-project", rootPaths: [projectPath] } }));
  insert.run("global", "thread-project-assignments", JSON.stringify({ [threadId]: { projectKind: "local", projectId } }));
  insert.run("global", "projectless-thread-ids", JSON.stringify([]));
  insert.run("global", "electron-thread-read-state-v1", JSON.stringify({ version: 1, unreadByIdentity: { [identityKey]: { [hostKey]: [threadId] } } }));
  insert.run("atom", "prompt-history", JSON.stringify(["NEVER_READ_SECRET_PROMPT"]));
  db.close();

  const inspectDirect = <R>(p: string, fn: (d: DatabaseSync) => R): R => {
    const ro = new DatabaseSync(p, { readOnly: true });
    try { return fn(ro); } finally { ro.close(); }
  };
  assert.equal(findCodexGlobalStatePath(dir), dbPath);
  const state = readCodexDesktopState(dbPath, undefined, { identityKey, hostKey }, inspectDirect);
  assert.equal(state.loaded, true);
  assert.equal(state.localProjectsLoaded, true);
  assert.equal(state.threadProjectAssignmentsLoaded, true);
  assert.equal(state.threadProjectMappingsComplete, true);
  assert.equal(state.unreadStateLoaded, true);
  assert.equal(state.unreadThreadIds.has(threadId), true);
  assert.equal(state.threadProjectPathsById.get(threadId), fs.realpathSync.native(projectPath));

  // Unfocused host-app-server-manager stream resumes cannot prove foreground user viewing.
  assert.equal(parseCodexDesktopViewActivityLine(
    `2026-11-30T00:59:56.050Z info [host-app-server-manager] thread_stream_view_activity_changed active=true conversationId=${threadId} historyAttached=true resumeState=resumed`,
  ), null);

  // Oversized SQLite value fails closed inside SQL before materialization.
  const oversizeDbPath = path.join(dir, "oversize.sqlite");
  const oversizeDb = new DatabaseSync(oversizeDbPath);
  oversizeDb.exec("CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;");
  oversizeDb.prepare("INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)").run("global", "local-projects", "x".repeat(2 * 1024 * 1024 + 16));
  oversizeDb.close();
  assert.equal(readCodexDesktopState(oversizeDbPath, undefined, { identityKey, hostKey }, inspectDirect).loaded, false);

  // Symlinked .sqlite does not silently fall back to a stale .json file.
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sqlite-link-"));
  t.after(() => fs.rmSync(linkDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(linkDir, ".codex-global-state.json"), "{}");
  fs.symlinkSync(dbPath, path.join(linkDir, ".codex-global-state.sqlite"));
  assert.equal(findCodexGlobalStatePath(linkDir), path.join(linkDir, ".codex-global-state.sqlite"));
  assert.equal(readCodexDesktopState(findCodexGlobalStatePath(linkDir), undefined, { identityKey, hostKey }, inspectDirect).loaded, false);
});

test("supports Codex projectless threads end-to-end across parsing, precedence, bounds, reconciliation, and metadata", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-projectless-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "project-a");
  const assignedThread = "00000002-0000-7000-a000-000000000002";
  const unlinkedThread = "00000004-0000-7000-b000-000000000004";

  const onlyProjectlessPath = path.join(root, "only-projectless.json");
  fs.writeFileSync(onlyProjectlessPath, JSON.stringify({
    "projectless-thread-ids": [unlinkedThread],
    ...unreadState([unlinkedThread]),
  }));
  const onlyProjectless = readCodexDesktopState(onlyProjectlessPath, undefined, UNREAD_BINDING);
  assert.equal(onlyProjectless.loaded, true);
  assert.deepEqual([...(onlyProjectless.projectlessThreadIds ?? [])], [unlinkedThread]);
  assert.deepEqual([...onlyProjectless.unreadThreadIds], [unlinkedThread]);
  assert.deepEqual(await inspectCodexDesktopStateHealth(onlyProjectless), { ok: true });

  const mixedPath = path.join(root, "mixed.json");
  fs.writeFileSync(mixedPath, JSON.stringify({
    "local-projects": {
      [LOCAL_PROJECT_A]: { id: LOCAL_PROJECT_A, rootPaths: [projectPath] },
    },
    "thread-project-assignments": {
      [assignedThread]: { projectId: LOCAL_PROJECT_A, projectKind: "local" },
    },
    "projectless-thread-ids": [assignedThread, unlinkedThread],
    ...unreadState([assignedThread, unlinkedThread]),
  }));
  const mixed = readCodexDesktopState(mixedPath, undefined, UNREAD_BINDING);
  assert.equal(mixed.loaded, true);
  assert.deepEqual([...(mixed.projectlessThreadIds ?? [])], [unlinkedThread]);
  assert.equal(mixed.threadProjectPathsById.get(assignedThread), projectPath);
  assert.deepEqual(await inspectCodexDesktopStateHealth(mixed), { ok: true });

  const overflowPath = path.join(root, "overflow.json");
  const manyAssigned = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [
    `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
    { projectId: LOCAL_PROJECT_A, projectKind: "local" },
  ]));
  const manyProjectless = Array.from({ length: 57 }, (_, i) =>
    `${(i + 1000).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );
  fs.writeFileSync(overflowPath, JSON.stringify({
    "local-projects": { [LOCAL_PROJECT_A]: { id: LOCAL_PROJECT_A, rootPaths: [projectPath] } },
    "thread-project-assignments": manyAssigned,
    "projectless-thread-ids": manyProjectless,
    ...unreadState([]),
  }));
  assert.equal(readCodexDesktopState(overflowPath, undefined, UNREAD_BINDING).loaded, false);

  const invalidPath = path.join(root, "invalid.json");
  fs.writeFileSync(invalidPath, JSON.stringify({
    "local-projects": {},
    "thread-project-assignments": {},
    "projectless-thread-ids": ["not-a-uuid"],
    ...unreadState([]),
  }));
  assert.equal(readCodexDesktopState(invalidPath, undefined, UNREAD_BINDING).loaded, false);

  const signals = codexCurrentDesktopSignals(onlyProjectless);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.projectIdOverride, CODEX_DESKTOP_UNLINKED_PROJECT_ID);
  assert.equal(signals[0]?.projectName, "Unlinked project");
  assert.equal(signals[0]?.projectPath, "");
  assert.equal(signals[0]?.status, "waiting_confirm");
  const completionId = signals[0]!.completionId!;
  const currentKey = `${CODEX_DESKTOP_UNLINKED_PROJECT_ID}:${unlinkedThread}`;
  const generation = "9".repeat(32);
  const daemonTask = {
    project_id: CODEX_DESKTOP_UNLINKED_PROJECT_ID,
    agent: "codex-desktop",
    platform: "macos",
    source: "codex_desktop_unread",
    task_id: unlinkedThread,
    cwd: "",
    current_status: "waiting_confirm",
    current_color: "yellow" as const,
    last_message: "New reply",
    completion_id: completionId,
    generation,
    updated_at: "2026-08-03T00:00:02.000Z",
  };
  const reports: unknown[][] = [];
  const snapshot = async () => ({
    ok: true, status: 200, data: { ok: true, data: [{
      project_id: CODEX_DESKTOP_UNLINKED_PROJECT_ID, project_name: "Unlinked project", tasks: [daemonTask],
    }] },
  } as never);
  const record = async (...args: unknown[]) => {
    reports.push(args);
    return "delivered" as const;
  };
  const publishedIds: string[] = [];
  const publisher = createCodexConversationPublisher({
    readConfig: () => ({ codexSessionAccessEnabled: true, codexConversationMetadataAccessEnabled: true }),
    readPresentations: (ids) => {
      publishedIds.push(...ids);
      return new Map([[unlinkedThread, { id: unlinkedThread, title: "Standalone Draft" }]]);
    },
    deliver: async () => {},
  });
  assert.equal(await markInactiveCodexTasks(
    new Set([currentKey]),
    undefined,
    snapshot, record,
    signals,
    new CodexReportTracker(),
    "complete",
    publisher,
  ), true);
  assert.equal(reports.length, 0);
  assert.deepEqual(publishedIds, [unlinkedThread]);

  const views = new Map([[unlinkedThread, daemonTask.updated_at]]);
  assert.equal(await markInactiveCodexTasks(
    new Set([currentKey]),
    undefined,
    snapshot, record,
    signals, undefined, "complete", undefined, {
      processSnapshotAtMs: 0, desktopRunning: true, processes: new Map(), unread: new Set(),
      mapped: new Set(), observedUnread: new Map(), views: new Map([...views].map(([id, time]) => [id, Date.parse(time)])),
    },
  ), true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.[1], "confirmed");
  assert.equal(reports[0]?.[5], "codex_desktop_view_ack");
  assert.equal(reports[0]?.[10], generation);
  assert.equal(reports[0]?.[11], CODEX_DESKTOP_UNLINKED_PROJECT_ID);

  reports.length = 0;
  assert.equal(await markInactiveCodexTasks(
    new Set(),
    undefined,
    snapshot, record,
    [],
  ), true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]?.[1], "inactive");
  assert.equal(reports[0]?.[11], CODEX_DESKTOP_UNLINKED_PROJECT_ID);
});

test("Codex SQLite state rejects aggregate selected byte total over 2 MiB before materializing values", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-sqlite-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, ".codex-global-state.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID;");
  const insert = db.prepare("INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)");
  const chunk = JSON.stringify("x".repeat(600 * 1024));
  insert.run("global", "local-projects", chunk);
  insert.run("global", "thread-project-assignments", chunk);
  insert.run("global", "projectless-thread-ids", chunk);
  insert.run("global", "electron-thread-read-state-v1", chunk);
  db.close();

  let valueQueryExecuted = false;
  const inspectChecked = <R>(p: string, fn: (d: { prepare(sql: string): { all(...params: Array<string | number>): unknown[] } }) => R): R => {
    const ro = new DatabaseSync(p, { readOnly: true });
    try {
      return fn({
        prepare(sql: string) {
          if (sql.includes("END AS value")) valueQueryExecuted = true;
          return ro.prepare(sql) as unknown as { all(...params: Array<string | number>): unknown[] };
        },
      });
    } finally {
      ro.close();
    }
  };
  const state = readCodexDesktopState(dbPath, undefined, null, inspectChecked);
  assert.equal(state.loaded, false);
  assert.equal(valueQueryExecuted, false, "aggregate SQL budget check must reject before selecting value strings");
});
