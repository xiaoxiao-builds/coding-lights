import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { listToolDescriptors } from "./tool-descriptor.ts";
import { applyLanguage } from "./language.ts";
import {
  applyConnection,
  canSubmitConnectionPreview,
  errorText,
  normalizeConnectionRequest,
  prepareUninstall,
  previewConnection,
  setupSessionKeyFor,
  summarizeSetupView,
} from "./setup-connections.ts";

const setupWindowSource = readFileSync(new URL("./components/SetupWindow.tsx", import.meta.url), "utf8");
const dashboardPanelSource = readFileSync(new URL("./components/DashboardPanel.tsx", import.meta.url), "utf8");
const languagePickerSource = readFileSync(new URL("./components/LanguagePicker.tsx", import.meta.url), "utf8");
const requireFromComponents = createRequire(new URL("./components/SetupWindow.tsx", import.meta.url));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createHookRuntime() {
  let stateSlots = [];
  let refSlots = [];
  let memoSlots = [];
  let effectSlots = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let pendingRender = null;

  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const hooks = {
    ...React,
    useId() {
      return "setup-test-id";
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap();
    },
    useState(initial) {
      const idx = stateIdx++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(stateSlots[idx]) : next;
        if (!Object.is(value, stateSlots[idx])) {
          stateSlots[idx] = value;
          pendingRender?.();
        }
      };
      return [stateSlots[idx], setState];
    },
    useRef(initial) {
      const idx = refIdx++;
      if (!(idx in refSlots)) refSlots[idx] = { current: initial };
      return refSlots[idx];
    },
    useMemo(factory, deps) {
      const idx = memoIdx++;
      const prev = memoSlots[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        memoSlots[idx] = { deps, value: factory() };
      }
      return memoSlots[idx].value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      const prev = effectSlots[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        effectSlots[idx] = { deps, fn, cleanup: prev?.cleanup, dirty: true };
      }
    },
  };

  let currentTree = null;
  let renderFn = null;
  let flushing = false;
  let dirtyRender = false;
  let batchDepth = 0;

  function runRenderCycle() {
    if (!renderFn) return;
    if (batchDepth > 0) {
      dirtyRender = true;
      return;
    }
    if (flushing) {
      dirtyRender = true;
      return;
    }
    flushing = true;
    try {
      let guard = 0;
      do {
        dirtyRender = false;
        stateIdx = 0;
        refIdx = 0;
        memoIdx = 0;
        effectIdx = 0;
        currentTree = renderFn();
        for (const slot of effectSlots) {
          if (slot?.dirty) {
            slot.dirty = false;
            slot.cleanup?.();
            slot.cleanup = slot.fn?.() ?? undefined;
          }
        }
        if (++guard > 80) throw new Error("Hook runtime exceeded render guard");
      } while (dirtyRender);
    } finally {
      flushing = false;
    }
  }

  pendingRender = runRenderCycle;

  return {
    hooks,
    mount(fn) {
      renderFn = fn;
      runRenderCycle();
    },
    batch(fn) {
      batchDepth += 1;
      try {
        return fn();
      } finally {
        batchDepth -= 1;
        if (batchDepth === 0 && dirtyRender) runRenderCycle();
      }
    },
    flushRender() {
      if (dirtyRender && batchDepth === 0) runRenderCycle();
    },
    tree() {
      return currentTree;
    },
    unmount() {
      for (const slot of effectSlots) slot?.cleanup?.();
      effectSlots = [];
      stateSlots = [];
      refSlots = [];
      memoSlots = [];
      renderFn = null;
      currentTree = null;
    },
  };
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  out.push(node);
  if (typeof node.type === "function") {
    collectNodes(node.type(node.props ?? {}), out);
    return out;
  }
  if (node.props?.children) collectNodes(node.props.children, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && typeof node.type === "function") {
    return textOf(node.type(node.props ?? {}));
  }
  if (typeof node === "object" && node.props?.children) return textOf(node.props.children);
  return "";
}

function findButtons(tree, matcher) {
  return collectNodes(tree).filter((el) => {
    if (el.type !== "button") return false;
    const label = `${el.props?.["aria-label"] ?? ""} ${textOf(el)}`;
    return typeof matcher === "string" ? label.includes(matcher) : matcher.test(label);
  });
}

function findDialog(tree) {
  return collectNodes(tree).find((el) => el.type === "dialog");
}

function hasClass(tree, classFragment) {
  return collectNodes(tree).some(
    (el) => typeof el.props?.className === "string" && el.props.className.includes(classFragment),
  );
}

function compileComponent(source, requireFn) {
  const exports = {};
  const fn = new Function(
    "exports",
    "require",
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
  );
  fn(exports, requireFn);
  return exports;
}

function mountTauriSetup({ invokeImpl, listenImpl, setupViewImpl }) {
  const runtime = createHookRuntime();
  const listeners = new Map();
  const invokeCalls = [];
  const setupViewCalls = [];

  const defaultListen = async (event, cb) => {
    listeners.set(event, cb);
    return () => {
      if (listeners.get(event) === cb) listeners.delete(event);
    };
  };

  const panelExports = compileComponent(dashboardPanelSource, (name) => {
    if (name === "react") return runtime.hooks;
    if (name === "./LanguagePicker") {
      return compileComponent(languagePickerSource, (sub) =>
        sub === "react" ? runtime.hooks : requireFromComponents(sub.startsWith(".") && !sub.endsWith(".ts") ? `${sub}.ts` : sub),
      );
    }
    return requireFromComponents(name.startsWith(".") && !name.endsWith(".ts") ? `${name}.ts` : name);
  });

  const requireFromSetupSubdir = createRequire(new URL("./components/setup/HostDeck.tsx", import.meta.url));
  const loadSetupSubmodule = (subPath) => {
    const tsxUrl = new URL(`./components/${subPath.slice(2)}.tsx`, import.meta.url);
    if (existsSync(tsxUrl)) {
      return compileComponent(readFileSync(tsxUrl, "utf8"), (dep) => {
        if (dep === "react") return runtime.hooks;
        if (dep.startsWith("./")) {
          const tsUrl = new URL(`./components/setup/${dep.slice(2)}.ts`, import.meta.url);
          if (existsSync(tsUrl)) return requireFromSetupSubdir(`${dep}.ts`);
        }
        return requireFromSetupSubdir(dep.startsWith(".") && !dep.endsWith(".ts") ? `${dep}.ts` : dep);
      });
    }
    return requireFromComponents(subPath.endsWith(".ts") ? subPath : `${subPath}.ts`);
  };

  const { SetupWindow } = compileComponent(setupWindowSource, (name) => {
    if (name === "react") return runtime.hooks;
    if (name === "@tauri-apps/api/core") {
      return {
        isTauri: () => true,
        invoke: async (cmd, args) => {
          invokeCalls.push({ cmd, args });
          if (cmd === "get_setup_view") {
            setupViewCalls.push({ cmd, args });
            if (setupViewImpl) return setupViewImpl();
            return greenSetupView();
          }
          return invokeImpl(cmd, args);
        },
      };
    }
    if (name === "@tauri-apps/api/event") {
      return {
        listen: listenImpl ?? defaultListen,
      };
    }
    if (name === "../break-config") {
      return { notifyFrontendReady: async () => {} };
    }
    if (name === "./DashboardPanel") return panelExports;
    if (name === "./LanguagePicker") {
      return { LanguagePicker: () => React.createElement("div", { className: "language-picker-stub" }) };
    }
    if (name.startsWith("./setup/")) return loadSetupSubmodule(name);
    return requireFromComponents(name.startsWith(".") && !name.endsWith(".ts") ? `${name}.ts` : name);
  });

  const prevLang = "zh";
  applyLanguage(prevLang, "zh-CN");
  runtime.mount(() => SetupWindow({}));

  return {
    runtime,
    invokeCalls,
    setupViewCalls,
    emit(event, payload) {
      listeners.get(event)?.({ payload });
    },
    tree: () => runtime.tree(),
    text: () => textOf(runtime.tree()),
    cleanup() {
      runtime.unmount();
      applyLanguage("system", "zh-CN");
    },
  };
}

function makeStatus(overrides = {}) {
  return {
    state: "ready",
    enabled_hosts: ["claude"],
    bundled_app: true,
    detail: null,
    ...overrides,
  };
}

function greenSetupView(overrides = {}) {
  return {
    version: { engine_epoch: "ep-1", revision: 1 },
    tools: listToolDescriptors(),
    monitoring_issues: [],
    server_ready: true,
    monitoring_ready: true,
    global_color: "green",
    host_signals: [
      { lane: "claude", observed: true, active_count: 1, attention_count: 0, color: "green", degraded: false },
      { lane: "codex", observed: false, active_count: 0, attention_count: 0, degraded: false },
      { lane: "grok-build", observed: false, active_count: 0, attention_count: 0, degraded: false },
      { lane: "antigravity", observed: false, active_count: 0, attention_count: 0, degraded: false },
    ],
    ...overrides,
  };
}

test("setupSessionKeyFor unlocks only for ready states and tracks host, dev, and custom connector changes", () => {
  const base = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  assert.equal(setupSessionKeyFor(null), null);
  assert.equal(setupSessionKeyFor(base), null);
  assert.equal(setupSessionKeyFor({ ...base, state: "running_from_dmg" }), null);
  assert.equal(setupSessionKeyFor({ ...base, state: "corrupt_config" }), null);
  assert.equal(setupSessionKeyFor(makeStatus({ enabled_hosts: ["claude"] })), "ready:claude");
  assert.equal(setupSessionKeyFor(makeStatus({ enabled_hosts: ["claude", "codex"] })), "ready:claude,codex");
  // Dev mode (bundled_app: false) must still reflect host and custom connector changes.
  assert.equal(
    setupSessionKeyFor(makeStatus({ bundled_app: false, enabled_hosts: ["claude"] })),
    "ready:claude",
  );
  assert.equal(
    setupSessionKeyFor(makeStatus({
      bundled_app: false,
      enabled_hosts: [],
      custom_connectors: [{ id: "opencode", name: "OpenCode" }],
    })),
    'ready:|custom:[["opencode","OpenCode"]]',
  );
  assert.equal(
    setupSessionKeyFor(makeStatus({
      enabled_hosts: ["codex"],
      custom_connectors: [{ id: "opencode", name: "OpenCode" }],
    })),
    'ready:codex|custom:[["opencode","OpenCode"]]',
  );
  // Delimiter characters inside connector names must never cause session-key collisions.
  assert.notEqual(
    setupSessionKeyFor(makeStatus({
      enabled_hosts: [],
      custom_connectors: [{ id: "a", name: "b,c:d" }],
    })),
    setupSessionKeyFor(makeStatus({
      enabled_hosts: [],
      custom_connectors: [{ id: "a", name: "b" }, { id: "c", name: "d" }],
    })),
  );
});

test("normalizeConnectionRequest enforces strict uniform host contract for all four platforms", () => {
  assert.deepEqual(normalizeConnectionRequest({ action: "prepare_uninstall" }), {
    action: "prepare_uninstall",
  });
  assert.deepEqual(
    normalizeConnectionRequest({
      action: "connect",
      host: "codex",
    }),
    { action: "connect", host: "codex" },
  );
  assert.deepEqual(
    normalizeConnectionRequest({
      action: "disconnect",
      host: "claude",
    }),
    { action: "disconnect", host: "claude" },
  );
  assert.deepEqual(
    normalizeConnectionRequest({
      action: "connect",
      host: "claude",
    }),
    { action: "connect", host: "claude" },
  );
});

test("canSubmitConnectionPreview requires a non-empty confirmation_token and idle state", () => {
  const basePreview = {
    target_files: ["~/.codex/hooks.json"],
    plan: [{ code: "install_hooks" }],
    hosts: [{ host: "codex", managed_hooks: false, third_party_hooks: false }],
    conflicts: [],
    recovery_required: false,
    codex_trust_required: true,
    confirmation_token: "tok-123",
  };
  assert.equal(canSubmitConnectionPreview(null, false), false);
  assert.equal(canSubmitConnectionPreview({ ...basePreview, confirmation_token: null }, false), false);
  assert.equal(canSubmitConnectionPreview({ ...basePreview, confirmation_token: "" }, false), false);
  assert.equal(canSubmitConnectionPreview(basePreview, true), false);
  assert.equal(canSubmitConnectionPreview(basePreview, false), true);
});

test("typed IPC wrappers use exact Day 2 Tauri command names and snake_case args", async () => {
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    return { ok: true };
  };

  await previewConnection(
    { action: "connect", host: "claude" },
    invoke,
  );
  await applyConnection(
    { action: "connect", host: "codex" },
    "tok-codex",
    invoke,
  );
  await prepareUninstall("tok-uninstall", invoke);

  assert.deepEqual(calls, [
    {
      cmd: "preview_connection",
      args: { request: { action: "connect", host: "claude" } },
    },
    {
      cmd: "apply_connection",
      args: { request: { action: "connect", host: "codex" }, confirmation_token: "tok-codex" },
    },
    {
      cmd: "prepare_uninstall",
      args: { confirmation_token: "tok-uninstall" },
    },
  ]);

  await assert.rejects(
    () => applyConnection({ action: "prepare_uninstall" }, "tok", invoke),
    /prepare_uninstall/,
  );
  await assert.rejects(
    () => applyConnection({ action: "connect", host: "codex" }, "", invoke),
    /confirmation is required/i,
  );
  await assert.rejects(
    () => prepareUninstall("", invoke),
    /confirmation is required/i,
  );
  assert.equal(calls.length, 3, "client-side guard must fail before calling IPC");
});

test("summarizeSetupView reflects truthful per-host live state without false-blaming healthy hosts", () => {
  assert.deepEqual(summarizeSetupView(null), {
    connected: false,
    monitoringIncomplete: false,
    monitoringReady: false,
    monitoringIssues: [],
    globalColor: null,
    hosts: {
      claude: { ready: false, observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
      codex: { ready: false, observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
      antigravity: { ready: false, observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
      "grok-build": { ready: false, observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
    },
  });

  // Single degraded lane (claude) turns globalColor red while keeping healthy codex ready+green
  // and distinguishing a real task failure (`color: "red", degraded: false`) from sync errors!
  const degraded = summarizeSetupView(greenSetupView({
    global_color: "red",
    monitoring_ready: false,
    monitoring_issues: [
      { code: "collector_error", source: { kind: "host_poll", lane: "claude" }, failure: { stage: "process", cause: "failed" } },
    ],
    host_signals: [
      { lane: "claude", ready: true, observed: true, active_count: 0, attention_count: 0, degraded: true },
      { lane: "codex", ready: true, observed: true, active_count: 2, attention_count: 0, color: "green", degraded: false },
      { lane: "grok-build", ready: true, observed: true, active_count: 0, attention_count: 1, color: "red", degraded: false },
      { lane: "antigravity", ready: true, observed: false, active_count: 0, attention_count: 0, degraded: false },
    ],
  }));
  assert.equal(degraded.monitoringIncomplete, true);
  assert.equal(degraded.globalColor, "red");
  assert.equal(degraded.hosts.claude.degraded, true);
  assert.equal(degraded.hosts.claude.color, "idle");
  assert.equal(degraded.hosts.codex.degraded, false);
  assert.equal(degraded.hosts.codex.ready, true);
  assert.equal(degraded.hosts.codex.color, "green");
  assert.equal(degraded.hosts["grok-build"].degraded, false, "task failure must NOT be mislabeled as collector degradation");
  assert.equal(degraded.hosts["grok-build"].color, "red");
  assert.equal(degraded.hosts.antigravity.ready, true, "healthy host with no sessions stays ready even when another lane degrades");

  // Awaiting initial sample keeps globalColor neutral (null), never fake green!
  const awaiting = summarizeSetupView(greenSetupView({
    monitoring_ready: false,
    monitoring_issues: [{ code: "awaiting_sample", source: { kind: "host_poll", lane: "claude" } }],
  }));
  assert.equal(awaiting.connected, true);
  assert.equal(awaiting.monitoringIncomplete, false);
  assert.equal(awaiting.globalColor, null);
});

test("errorText unwraps string and Error values with fallback", () => {
  assert.equal(errorText("Files changed", "fallback"), "Files changed");
  assert.equal(errorText(new Error("boom"), "fallback"), "boom");
  assert.equal(errorText("   ", "fallback"), "fallback");
  assert.equal(errorText({ code: 500 }, "fallback"), "fallback");
});

test("switching authorized hosts clears old green bulb and blocks get_setup_view until new backend_status resolves", async () => {
  const backendChecks = [];
  const harness = mountTauriSetup({
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") return Promise.resolve(makeStatus({ enabled_hosts: ["claude"] }));
      if (cmd === "backend_status") {
        const d = deferred();
        backendChecks.push(d);
        return d.promise;
      }
      return Promise.resolve({});
    },
    setupViewImpl: async () => greenSetupView(),
  });
  try {
    await flushMicrotasks();
    assert.equal(backendChecks.length, 1);
    assert.equal(harness.setupViewCalls.length, 0, "must not pull get_setup_view before initial backend_status resolves");

    backendChecks[0].resolve("");
    await flushMicrotasks();
    assert.equal(harness.setupViewCalls.length, 1);
    assert.equal(hasClass(harness.tree(), "setup-bulb-green is-on"), true);

    harness.emit("setup-status-changed", makeStatus({ enabled_hosts: ["codex"] }));
    await flushMicrotasks();

    assert.equal(hasClass(harness.tree(), "setup-bulb-green is-on"), false, "old green bulb must clear immediately");
    assert.equal(backendChecks.length, 2, "must trigger fresh backend_status for new host session");
    assert.equal(harness.setupViewCalls.length, 1, "must NOT pull get_setup_view before new backend_status resolves");

    backendChecks[1].resolve("port-occupied");
    await flushMicrotasks();
    assert.equal(harness.setupViewCalls.length, 1, "port-occupied must keep get_setup_view blocked");
    assert.equal(hasClass(harness.tree(), "setup-bulb-red is-on"), true);
  } finally {
    harness.cleanup();
  }
});

test("listener registration failure fails closed and never pulls get_setup_view", async () => {
  const harness = mountTauriSetup({
    listenImpl: async (event) => {
      if (event === "setup-status-changed") throw new Error("event permission denied");
      return () => {};
    },
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") return Promise.resolve(makeStatus({ enabled_hosts: ["codex"] }));
      if (cmd === "backend_status") return Promise.resolve("");
      return Promise.resolve({});
    },
    setupViewImpl: async () => greenSetupView(),
  });
  try {
    await flushMicrotasks();
    assert.equal(harness.setupViewCalls.length, 0, "must never pull get_setup_view when listeners fail");
    assert.equal(hasClass(harness.tree(), "setup-bulb-green is-on"), false);
    assert.equal(hasClass(harness.tree(), "setup-bulb-red is-on"), true);
    assert.match(harness.text(), /状态同步监听未就绪/u);
  } finally {
    harness.cleanup();
  }
});

test("port-occupied race: backend-status-changed disposes in-flight get_setup_view so late response never restores green", async () => {
  const viewDeferred = deferred();
  const backendChecks = [];
  const harness = mountTauriSetup({
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") return Promise.resolve(makeStatus({ enabled_hosts: ["claude"] }));
      if (cmd === "backend_status") {
        const d = deferred();
        backendChecks.push(d);
        return d.promise;
      }
      return Promise.resolve({});
    },
    setupViewImpl: () => viewDeferred.promise,
  });
  try {
    await flushMicrotasks();
    backendChecks[0].resolve("");
    await flushMicrotasks();
    assert.equal(harness.setupViewCalls.length, 1);

    harness.emit("backend-status-changed", null);
    await flushMicrotasks();

    backendChecks[1].resolve("port-occupied");
    viewDeferred.resolve(greenSetupView());
    await flushMicrotasks();
    assert.equal(hasClass(harness.tree(), "setup-bulb-green is-on"), false, "stale setup view must never restore green");
    assert.equal(hasClass(harness.tree(), "setup-bulb-red is-on"), true);
  } finally {
    harness.cleanup();
  }
});

test("failed reconnect after clean uninstall invalidates safe_to_trash and runs recheck_setup_status", async () => {
  const needsSetup = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status" || cmd === "recheck_setup_status") return Promise.resolve(needsSetup);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        return Promise.resolve({
          target_files: ["~/.codex/hooks.json"],
          plan: [{ code: "install_hooks" }],
          hosts: [{ host: "codex", managed_hooks: false, third_party_hooks: false }],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: true,
          confirmation_token: "tok-1",
        });
      }
      if (cmd === "prepare_uninstall") {
        return Promise.resolve({
          status: needsSetup,
          cleaned_hosts: ["codex"],
          helper_removed: true,
          manual_steps: [],
          safe_to_trash: true,
        });
      }
      if (cmd === "apply_connection") {
        return Promise.reject("settings_changed_or_unclear");
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    // 1) Complete uninstall cleanup -> safe_to_trash shown
    findButtons(harness.tree(), "卸载清理")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认清理并停止")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /可以安全移至废纸篓了/u);

    // 2) User changes mind, tries to connect Codex, and apply fails
    findButtons(harness.tree(), "连接 Codex")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认连接")[0].props.onClick();
    await flushMicrotasks();

    assert.doesNotMatch(harness.text(), /可以安全移至废纸篓了/u, "stale safe_to_trash banner must be cleared");
    assert.ok(findButtons(harness.tree(), "卸载清理").length > 0, "cleanup button must reappear");
    assert.ok(
      harness.invokeCalls.some((c) => c.cmd === "recheck_setup_status"),
      "apply failure must re-evaluate real disk config via recheck_setup_status",
    );
    assert.ok(findButtons(harness.tree(), "重新预览").length > 0, "failed token must switch CTA to Preview again");
  } finally {
    harness.cleanup();
  }
});

test("Claude connect flows directly into preview and confirm without a folder picker step", async () => {
  const needsSetup = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const previewDeferred = deferred();
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status") return Promise.resolve(needsSetup);
      if (cmd === "preview_connection") {
        assert.deepEqual(args, { request: { action: "connect", host: "claude" } });
        return previewDeferred.promise;
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    findButtons(harness.tree(), "连接 Claude Code")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "选择文件夹").length, 0, "Claude connect must not ask for folders");

    previewDeferred.resolve({
      target_files: ["~/.claude/settings.json"],
      plan: [{ code: "install_hooks" }],
      hosts: [{ host: "claude", managed_hooks: false, third_party_hooks: false }],
      conflicts: [],
      recovery_required: false,
      codex_trust_required: false,
      confirmation_token: "tok-claude",
    });
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "确认连接")[0].props.disabled, false);
  } finally {
    harness.cleanup();
  }
});

test("stale dialog onClose ignored, external status beats stale uninstall, recovery UX & partial uninstall stay truthful", async () => {
  const needsSetup = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const uninstallDeferred = deferred();
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status" || cmd === "recheck_setup_status") return Promise.resolve(needsSetup);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        if (args?.request?.action === "prepare_uninstall") {
          return Promise.resolve({
            target_files: ["<support>/connections.json", "~/.claude/settings.json", "~/.codex/hooks.json"],
            plan: [{ code: "uninstall_all_hooks" }],
            hosts: [],
            conflicts: [],
            recovery_required: false,
            codex_trust_required: false,
            confirmation_token: "tok-uninstall",
          });
        }
        return Promise.resolve({
          target_files: ["<support>/connections.json"],
          plan: [{ code: "recover_interrupted" }],
          hosts: [{ host: "codex", managed_hooks: false, third_party_hooks: false }],
          conflicts: [],
          recovery_required: true,
          codex_trust_required: false,
          confirmation_token: "tok-rec",
        });
      }
      if (cmd === "apply_connection") {
        return Promise.reject("interrupted_rolled_back");
      }
      if (cmd === "prepare_uninstall") return uninstallDeferred.promise;
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    // Interrupted recovery uses honest button label and calm recovery notice
    findButtons(harness.tree(), "连接 Codex")[0].props.onClick();
    await flushMicrotasks();
    assert.ok(findButtons(harness.tree(), "恢复中断前的状态").length > 0);
    findButtons(harness.tree(), "恢复中断前的状态")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /已恢复中断前的状态/u);
    assert.doesNotMatch(harness.text(), /暂时无法继续/u);
    assert.ok(findButtons(harness.tree(), "重新预览").length > 0);

    // Cancel dialog A, immediately open dialog B -> stale queued `close` event while
    // shared <dialog>.open is true must NOT close dialog B or discard its preview.
    const dialogBefore = findDialog(harness.tree());
    const idBefore = dialogBefore.props["data-dialog-id"];
    const mockDialogEl = {
      open: true,
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
    };
    if (dialogBefore.props?.ref) dialogBefore.props.ref.current = mockDialogEl;
    findButtons(harness.tree(), "取消")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "卸载清理")[0].props.onClick();
    await flushMicrotasks();
    const dialogAfter = findDialog(harness.tree());
    const idAfter = dialogAfter.props["data-dialog-id"];
    assert.notEqual(idAfter, idBefore);
    mockDialogEl.open = true;
    dialogAfter.props.onClose();
    await flushMicrotasks();
    assert.equal(findDialog(harness.tree()).props["data-dialog-id"], idAfter, "stale close must not close newer dialog");
    assert.ok(findButtons(harness.tree(), "确认清理并停止").length > 0, "newer dialog preview must remain intact");

    // Partial uninstall returning corrupt_config with manual_steps must NOT say no cleanup needed
    findButtons(harness.tree(), "确认清理并停止")[0].props.onClick();
    await flushMicrotasks();
    uninstallDeferred.resolve({
      status: makeStatus({ state: "corrupt_config", enabled_hosts: [], detail: "invalid enabled_hosts field" }),
      cleaned_hosts: [],
      helper_removed: false,
      manual_steps: [{ code: "review_host_hooks", host: "claude" }],
      safe_to_trash: false,
    });
    await flushMicrotasks();
    assert.match(harness.text(), /尚未完成全部自动清理/u);
    assert.match(harness.text(), /Claude Code 里有部分设置需要手动检查后重试/u);
    assert.doesNotMatch(harness.text(), /没有需要额外清理的设置/u);
    assert.doesNotMatch(harness.text(), /invalid enabled_hosts field/u, "raw internal error must not leak in Chinese");
  } finally {
    harness.cleanup();
  }
});

test("diverging external setup-status-changed prevents stale prepare_uninstall from restoring safe_to_trash", async () => {
  const needsSetup = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const readyClaude = makeStatus({ state: "ready", enabled_hosts: ["claude"] });
  const uninstallDeferred = deferred();
  let authoritative = needsSetup;

  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status" || cmd === "recheck_setup_status") return Promise.resolve(authoritative);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        return Promise.resolve({
          target_files: ["<support>/connections.json"],
          plan: [{ code: "uninstall_all_hooks" }],
          hosts: [],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: "tok-un",
        });
      }
      if (cmd === "prepare_uninstall") return uninstallDeferred.promise;
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    findButtons(harness.tree(), "卸载清理")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认清理并停止")[0].props.onClick();
    await flushMicrotasks();

    // Newer external status arrives while prepare_uninstall is still in flight
    authoritative = readyClaude;
    harness.emit("setup-status-changed", readyClaude);
    await flushMicrotasks();

    // Now the older prepare_uninstall resolves with stale needs_setup + safe_to_trash: true
    uninstallDeferred.resolve({
      status: needsSetup,
      cleaned_hosts: [],
      helper_removed: true,
      manual_steps: [],
      safe_to_trash: true,
    });
    await flushMicrotasks();

    assert.match(harness.text(), /已连接/u, "stale uninstall result must not overwrite newer ready status");
    assert.doesNotMatch(harness.text(), /可以安全移至废纸篓了/u, "stale safe_to_trash must not appear");
  } finally {
    harness.cleanup();
  }
});

test("deferred React batching preserves synchronous statusRef and revokes token on same-batch revoke+restore", async () => {
  const needsSetup = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const readyClaude = makeStatus({ state: "ready", enabled_hosts: ["claude"] });
  const uninstallDeferred = deferred();
  const backendChecks = [];
  let authoritative = readyClaude;

  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status" || cmd === "recheck_setup_status") return Promise.resolve(authoritative);
      if (cmd === "backend_status") {
        const d = deferred();
        backendChecks.push(d);
        return d.promise;
      }
      if (cmd === "preview_connection") {
        return Promise.resolve({
          target_files: ["<support>/connections.json"],
          plan: [{ code: "uninstall_all_hooks" }],
          hosts: [],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: "tok-u",
        });
      }
      if (cmd === "prepare_uninstall") return uninstallDeferred.promise;
      return Promise.resolve({});
    },
    setupViewImpl: async () => greenSetupView(),
  });
  try {
    await flushMicrotasks();
    backendChecks[0].resolve("");
    await flushMicrotasks();
    assert.equal(hasClass(harness.tree(), "setup-bulb-green is-on"), true);

    // Revoke + restore of the exact same host inside ONE batched render must STILL
    // clear old green bulb and re-query backend_status before pulling get_setup_view again.
    const backendCountBefore = backendChecks.length;
    harness.runtime.batch(() => {
      harness.emit("setup-status-changed", needsSetup);
      harness.emit("setup-status-changed", readyClaude);
    });
    await flushMicrotasks();
    assert.equal(hasClass(harness.tree(), "setup-bulb-green is-on"), false, "old green bulb must clear");
    assert.equal(backendChecks.length, backendCountBefore + 1, "must re-query backend_status after revoke+restore");
    backendChecks[backendChecks.length - 1].resolve("");
    await flushMicrotasks();

    // Start prepare_uninstall, then emit diverging readyClaude and resolve stale uninstall
    // BEFORE React re-renders (deferred batch) — synchronous statusRef must reject stale safe_to_trash.
    findButtons(harness.tree(), "卸载前清理连接")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认清理并停止")[0].props.onClick();
    await flushMicrotasks();

    authoritative = readyClaude;
    await harness.runtime.batch(async () => {
      harness.emit("setup-status-changed", readyClaude);
      uninstallDeferred.resolve({
        status: needsSetup,
        cleaned_hosts: [],
        helper_removed: true,
        manual_steps: [],
        safe_to_trash: true,
      });
      await flushMicrotasks();
    });
    await flushMicrotasks();
    assert.match(harness.text(), /已连接/u);
    assert.doesNotMatch(harness.text(), /可以安全移至废纸篓了/u);
  } finally {
    harness.cleanup();
  }
});

test("recheck re-queries backend after self-emitted event, in-flight preview aborts on status change, single listener failure cleans up, and partial ready uninstall stays visible", async () => {
  const readyClaude = makeStatus({ state: "ready", enabled_hosts: ["claude"] });
  const readyCodex = makeStatus({ state: "ready", enabled_hosts: ["codex"] });
  let firstUnlistenCalls = 0;

  // Only one of two listeners succeeds -> its unlisten must be called with zero leak.
  const failedHarness = mountTauriSetup({
    listenImpl: async (event) => {
      if (event === "setup-status-changed") {
        return () => {
          firstUnlistenCalls += 1;
        };
      }
      throw new Error("backend listener denied");
    },
    invokeImpl: (cmd) => (cmd === "get_setup_status" ? Promise.resolve(readyClaude) : Promise.resolve("")),
  });
  try {
    await flushMicrotasks();
    assert.equal(firstUnlistenCalls, 1, "surviving listener must be cleaned up when sibling registration fails");
  } finally {
    failedHarness.cleanup();
  }

  // Combined recheck, stale-preview invalidation, and partial ready uninstall on a healthy harness
  let backendStatusCalls = 0;
  let emitOnRecheck = null;
  const previewDeferred = deferred();
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status") return Promise.resolve(readyClaude);
      if (cmd === "recheck_setup_status") {
        // Real Rust lib.rs emits setup-status-changed BEFORE returning from recheck_setup_status.
        emitOnRecheck?.(readyClaude);
        return Promise.resolve(readyClaude);
      }
      if (cmd === "backend_status") {
        backendStatusCalls += 1;
        return Promise.resolve("runtime-unavailable");
      }
      if (cmd === "preview_connection") {
        if (args?.request?.action === "prepare_uninstall") {
          return Promise.resolve({
            target_files: ["<support>/connections.json"],
            plan: [{ code: "uninstall_all_hooks" }],
            hosts: [],
            conflicts: [],
            recovery_required: false,
            codex_trust_required: false,
            confirmation_token: "tok-partial",
          });
        }
        return previewDeferred.promise;
      }
      if (cmd === "prepare_uninstall") {
        return Promise.resolve({
          status: readyClaude,
          cleaned_hosts: [],
          helper_removed: false,
          manual_steps: [{ code: "monitoring_not_confirmed_stopped" }],
          safe_to_trash: false,
        });
      }
      return Promise.resolve({});
    },
  });
  emitOnRecheck = (payload) => harness.emit("setup-status-changed", payload);
  try {
    await flushMicrotasks();
    const callsBeforeRecheck = backendStatusCalls;
    // Re-check on unchanged host must still re-query backend_status and retain error notice.
    findButtons(harness.tree(), "重新检查")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(backendStatusCalls, callsBeforeRecheck + 1, "recheck must still re-query backend_status");
    assert.match(harness.text(), /后台服务异常/u);

    // Partial uninstall returning status=ready with safe_to_trash=false must stay visible!
    findButtons(harness.tree(), "卸载前清理连接")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认清理并停止")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /尚未完全清理，请先确认以下几项/u);
    assert.match(harness.text(), /尚未确认后台同步已完全停止/u);

    // External status change during loadingPreview must invalidate late confirmation_token!
    findButtons(harness.tree(), "连接 Codex")[0].props.onClick();
    await flushMicrotasks();
    harness.emit("setup-status-changed", readyCodex);
    await flushMicrotasks();
    previewDeferred.resolve({
      target_files: ["~/.codex/hooks.json"],
      plan: [{ code: "install_hooks" }],
      hosts: [],
      conflicts: [],
      recovery_required: false,
      codex_trust_required: true,
      confirmation_token: "stale-tok",
    });
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "确认连接").length, 0, "stale preview resolving after status change must not enable Confirm");
    assert.match(harness.text(), /连接状态刚刚发生变化/u);
  } finally {
    harness.cleanup();
  }
});

test("batched preview-before-render and click-before-render invalidate tokens, and external status change clears preview cleanly", async () => {
  const readyClaude = makeStatus({ state: "ready", enabled_hosts: ["claude"] });
  const readyCodex = makeStatus({ state: "ready", enabled_hosts: ["codex"] });
  const preview1 = deferred();
  const preview2 = deferred();
  let previewCount = 0;

  const harness = mountTauriSetup({
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") return Promise.resolve(readyClaude);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        previewCount += 1;
        if (previewCount === 1) return preview1.promise;
        if (previewCount === 2) return preview2.promise;
        return Promise.resolve({
          target_files: ["~/.claude/settings.json"],
          plan: [{ code: "install_hooks" }],
          hosts: [{ host: "claude", managed_hooks: true, third_party_hooks: false }],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: "tok-claude-3",
        });
      }
      if (cmd === "prepare_uninstall") return Promise.resolve({});
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();

    // 1) after-open-before-render: open uninstall dialog and emit setup-status-changed in ONE batch
    harness.runtime.batch(() => {
      findButtons(harness.tree(), "卸载前清理连接")[0].props.onClick();
      harness.emit("setup-status-changed", readyCodex);
    });
    preview1.resolve({
      target_files: ["<support>/connections.json"],
      plan: [{ code: "uninstall_all_hooks" }],
      hosts: [],
      conflicts: [],
      recovery_required: false,
      codex_trust_required: false,
      confirmation_token: "stale-tok-1",
    });
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "确认清理并停止").length, 0, "pre-render status change must abort in-flight preview");

    // 2) click-before-render: once preview2 resolves, emit status change AND click Confirm in ONE batch
    findButtons(harness.tree(), "重新预览")[0].props.onClick();
    await flushMicrotasks();
    preview2.resolve({
      target_files: ["<support>/connections.json"],
      plan: [{ code: "uninstall_all_hooks" }],
      hosts: [],
      conflicts: [],
      recovery_required: false,
      codex_trust_required: false,
      confirmation_token: "stale-tok-2",
    });
    await flushMicrotasks();
    const confirmBtn = findButtons(harness.tree(), "确认清理并停止")[0];
    harness.runtime.batch(() => {
      harness.emit("setup-status-changed", readyClaude);
      confirmBtn.props.onClick();
    });
    await flushMicrotasks();
    assert.equal(
      harness.invokeCalls.some((c) => c.cmd === "prepare_uninstall"),
      false,
      "same-batch status change before click must block prepare_uninstall",
    );
    findButtons(harness.tree(), "取消")[0].props.onClick();
    await flushMicrotasks();

    // 3) Claude repair opens preview directly; external status change invalidates token and leaves Cancel usable
    findButtons(harness.tree(), "修复 Claude Code 连接")[0].props.onClick();
    await flushMicrotasks();
    assert.ok(findButtons(harness.tree(), "确认修复").length > 0);
    harness.emit("setup-status-changed", readyCodex);
    await flushMicrotasks();
    const cancelBtn = findButtons(harness.tree(), "取消")[0];
    assert.equal(cancelBtn.props.disabled, false);
    assert.equal(findButtons(harness.tree(), "确认修复").length, 0, "old preview token must be invalidated");
    cancelBtn.props.onClick();
    await flushMicrotasks();
    assert.equal(findDialog(harness.tree()).props["data-dialog-id"], "");
  } finally {
    harness.cleanup();
  }
});

test("SetupWindow renders all four platforms without explanatory clutter and completes Antigravity and Cursor / Grok Build connects", async () => {
  const needs = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status") return Promise.resolve(needs);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        const host = args.request.host;
        return Promise.resolve({
          target_files:
            host === "antigravity"
              ? ["~/.gemini/config/hooks.json"]
              : ["~/.cursor/hooks.json"],
          plan: [{ code: "install_hooks" }],
          hosts: [{ host, managed_hooks: false, third_party_hooks: false }],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: `tok-${host}`,
        });
      }
      if (cmd === "apply_connection") {
        const host = args.request.host;
        return Promise.resolve({
          status: makeStatus({ enabled_hosts: [host] }),
          summary: { code: "hooks_installed" },
          codex_trust_required: false,
          manual_steps: [],
        });
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    const text = harness.text();
    assert.match(text, /Claude Code/u);
    assert.match(text, /Codex/u);
    assert.match(text, /Antigravity/u);
    assert.match(text, /Cursor \/ Grok Build/u);
    assert.equal(hasClass(harness.tree(), "setup-footnote"), false);
    assert.equal(hasClass(harness.tree(), "setup-footer"), false);

    // Connect Antigravity
    findButtons(harness.tree(), "连接 Antigravity")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /~\/\.gemini\/config\/hooks\.json/u);
    findButtons(harness.tree(), "确认连接")[0].props.onClick();
    await flushMicrotasks();
    assert.ok(
      harness.invokeCalls.some(
        (c) =>
          c.cmd === "apply_connection"
          && c.args?.request?.host === "antigravity"
          && c.args?.confirmation_token === "tok-antigravity",
      ),
    );

    // Connect Cursor / Grok Build
    findButtons(harness.tree(), "连接 Cursor / Grok Build")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /~\/\.cursor\/hooks\.json/u);
    findButtons(harness.tree(), "确认连接")[0].props.onClick();
    await flushMicrotasks();
    assert.ok(
      harness.invokeCalls.some(
        (c) =>
          c.cmd === "apply_connection"
          && c.args?.request?.host === "grok-build"
          && c.args?.confirmation_token === "tok-grok-build",
      ),
    );
  } finally {
    harness.cleanup();
  }
});

test("SetupWindow invalidates an open preview token when async refreshAuthoritativeState detects a status change", async () => {
  const readyClaude = makeStatus({ enabled_hosts: ["claude"] });
  const readyCodex = makeStatus({ enabled_hosts: ["codex"] });
  const recheckDeferred = deferred();
  let previewCount = 0;
  const harness = mountTauriSetup({
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") return Promise.resolve(readyClaude);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        previewCount += 1;
        return Promise.resolve({
          target_files: ["~/.claude/settings.json"],
          plan: [{ code: "install_hooks" }],
          hosts: [{ host: "claude", managed_hooks: true, third_party_hooks: false }],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: `tok-preview-${previewCount}`,
        });
      }
      if (cmd === "apply_connection") {
        return Promise.reject(new Error("files_or_confirmation_changed"));
      }
      if (cmd === "recheck_setup_status") {
        return recheckDeferred.promise;
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    // Open repair dialog, attempt apply which fails and starts async recheck_setup_status.
    findButtons(harness.tree(), "修复 Claude Code 连接")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认修复")[0].props.onClick();
    await flushMicrotasks();

    // User immediately clicks Re-preview before recheck_setup_status resolves, getting a fresh preview token.
    findButtons(harness.tree(), "重新预览")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "确认修复").length, 1);

    // Now the in-flight recheck_setup_status resolves with a changed status: the preview token MUST be invalidated.
    recheckDeferred.resolve(readyCodex);
    await flushMicrotasks();
    assert.equal(
      findButtons(harness.tree(), "确认修复").length,
      0,
      "async refreshAuthoritativeState returning changed status must invalidate open preview token",
    );
  } finally {
    harness.cleanup();
  }
});

test("SetupWindow invalidates an open preview token when listener-recovery loadStatus returns a changed status", async () => {
  const readyClaude = makeStatus({ enabled_hosts: ["claude"] });
  const readyCodex = makeStatus({ enabled_hosts: ["codex"] });
  let listenAttempts = 0;
  let getStatusCalls = 0;
  const secondLoad = deferred();
  const harness = mountTauriSetup({
    listenImpl: (event) => {
      if (event === "setup-status-changed") listenAttempts += 1;
      // Fail initial listener setup so clicking Re-check triggers listener recovery -> loadStatus().
      if (listenAttempts === 1) return Promise.reject(new Error("listener unavailable"));
      return Promise.resolve(() => {});
    },
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") {
        getStatusCalls += 1;
        return getStatusCalls === 1 ? Promise.resolve(readyClaude) : secondLoad.promise;
      }
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        return Promise.resolve({
          target_files: ["~/.claude/settings.json"],
          plan: [{ code: "install_hooks" }],
          hosts: [{ host: "claude", managed_hooks: true, third_party_hooks: false }],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: "tok-during-listener-recovery",
        });
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    // Listener failed; click Re-check which starts listener retry and async get_setup_status (secondLoad).
    findButtons(harness.tree(), "重新检查")[0].props.onClick();
    await flushMicrotasks();
    // User opens a preview dialog while secondLoad is still in flight.
    findButtons(harness.tree(), "修复 Claude Code 连接")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "确认修复").length, 1);

    // secondLoad resolves with a different status: open preview token MUST be invalidated.
    secondLoad.resolve(readyCodex);
    await flushMicrotasks();
    assert.equal(
      findButtons(harness.tree(), "确认修复").length,
      0,
      "listener-recovery loadStatus returning changed status must invalidate open preview token",
    );
  } finally {
    harness.cleanup();
  }
});

test("SetupWindow folds undetected hosts, toggles Layer 2 quota via preview, and manages Launch at Login", async () => {
  const readyHosts = makeStatus({ enabled_hosts: ["claude", "grok-build"] });
  let quotaState = { claude: false, codex: false, antigravity: false };
  let loginItemState = "disabled";
  const calls = [];
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "get_setup_status") return Promise.resolve(readyHosts);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "get_setup_capabilities") {
        return Promise.resolve({
          detected_hosts: ["claude", "codex"],
          quota_enabled: { ...quotaState },
          login_item: loginItemState,
        });
      }
      if (cmd === "preview_connection") {
        const req = args.request;
        return Promise.resolve({
          target_files: ["<support>/runtime.json", "~/.claude/settings.json"],
          plan: [
            {
              code: req.action === "enable_quota" ? "enable_host_quota" : "disable_host_quota",
              host: req.host,
            },
          ],
          hosts: [{ host: req.host, managed_hooks: true, third_party_hooks: false }],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: `tok-${req.action}`,
        });
      }
      if (cmd === "apply_connection") {
        const req = args.request;
        quotaState.claude = req.action === "enable_quota";
        return Promise.resolve({
          status: readyHosts,
          summary: {
            code: req.action === "enable_quota" ? "host_quota_enabled" : "host_quota_disabled",
            host: req.host,
          },
          codex_trust_required: false,
          manual_steps: [],
        });
      }
      if (cmd === "set_login_item_enabled") {
        loginItemState = args.enabled ? "requires_approval" : "disabled";
        return Promise.resolve(loginItemState);
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    // Primary list shows detected (claude, codex) + connected (grok-build); undetected antigravity is folded.
    assert.equal(findButtons(harness.tree(), "其他工具 (1)").length, 1);
    assert.equal(findButtons(harness.tree(), "连接 Antigravity").length, 0);
    findButtons(harness.tree(), "其他工具 (1)")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "连接 Antigravity").length, 1);

    // Connected Claude has quota pill; connected Grok Build does not.
    assert.equal(findButtons(harness.tree(), "开启 Claude Code 用量额度").length, 1);
    assert.equal(findButtons(harness.tree(), "开启 Cursor / Grok Build 用量额度").length, 0);

    // Click quota pill -> preview -> confirm enable_quota.
    findButtons(harness.tree(), "开启 Claude Code 用量额度")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "确认开启").length, 1);
    findButtons(harness.tree(), "确认开启")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "关闭 Claude Code 用量额度").length, 1);

    // Toggle Launch at Login switch -> updates state to requires_approval and shows system settings hint.
    const loginSwitch = findButtons(harness.tree(), "开机自动启动")[0];
    assert.equal(loginSwitch.props["aria-checked"], false);
    loginSwitch.props.onClick();
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "开机自动启动")[0].props["aria-checked"], true);
    assert.match(harness.text(), /系统设置 → 通用 → 登录项/u);
    assert.ok(calls.some((entry) => entry.cmd === "set_login_item_enabled" && entry.args?.enabled === true));
  } finally {
    harness.cleanup();
  }
});

test("SetupWindow surfaces Other AI universal connector dialog and reflects standalone custom connectors", async () => {
  const customOnly = makeStatus({
    state: "ready",
    enabled_hosts: [],
    custom_connectors: [{ id: "opencode", name: "OpenCode" }],
  });
  let recheckCalls = 0;
  const harness = mountTauriSetup({
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status") return Promise.resolve(customOnly);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "get_setup_capabilities") {
        return Promise.resolve({
          detected_hosts: [],
          quota_enabled: { claude: false, codex: false, antigravity: false },
          login_item: "disabled",
          custom_connectors: [{ id: "opencode", name: "OpenCode" }],
          connect_cli_path: "/Applications/Coding Lights.app/Contents/Resources/runtime/connect",
        });
      }
      if (cmd === "recheck_setup_status") {
        recheckCalls += 1;
        return Promise.resolve(customOnly);
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    assert.equal(findButtons(harness.tree(), "其他 AI · 1").length, 1);
    findButtons(harness.tree(), "其他 AI · 1")[0].props.onClick();
    await flushMicrotasks();

    assert.match(harness.text(), /接入其他 AI 工具/u);
    assert.match(harness.text(), /OpenCode/u);
    assert.match(harness.text(), /\/Applications\/Coding Lights\.app\/Contents\/Resources\/runtime\/connect/u);
    assert.equal(findButtons(harness.tree(), "复制提示词，让你的 AI 自动接入").length, 1);

    findButtons(harness.tree(), "已配置，重新检查")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(recheckCalls, 1);
  } finally {
    harness.cleanup();
  }
});

test("diverging sibling host change during Codex apply preserves codex_trust_required and manual_steps when Codex remains enabled", async () => {
  const initial = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  const bothConnected = makeStatus({ state: "ready", enabled_hosts: ["claude", "codex"] });
  const codexOnly = makeStatus({ state: "ready", enabled_hosts: ["codex"] });
  const applyDeferred = deferred();
  let authoritative = initial;

  const harness = mountTauriSetup({
    invokeImpl: (cmd) => {
      if (cmd === "get_setup_status" || cmd === "recheck_setup_status") return Promise.resolve(authoritative);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "preview_connection") {
        return Promise.resolve({
          target_files: ["~/.codex/hooks.json"],
          plan: [{ code: "install_hooks", host: "codex" }],
          hosts: [],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: true,
          confirmation_token: "tok-codex",
        });
      }
      if (cmd === "apply_connection") return applyDeferred.promise;
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    findButtons(harness.tree(), "连接 Codex")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认连接")[0].props.onClick();
    await flushMicrotasks();

    // Another host changes while Codex apply is in flight
    authoritative = bothConnected;
    harness.emit("setup-status-changed", bothConnected);
    await flushMicrotasks();

    applyDeferred.resolve({
      status: codexOnly,
      summary: { code: "hooks_installed", host: "codex" },
      codex_trust_required: true,
      manual_steps: [{ code: "review_host_hooks", host: "codex" }],
    });
    await flushMicrotasks();

    assert.match(harness.text(), /\/hooks/u, "Codex trust reminder must be preserved when Codex remains connected");
    assert.match(harness.text(), /Codex 的连接设置或原始备份记录不匹配/u, "manual steps must be preserved across external divergence");
  } finally {
    harness.cleanup();
  }
});

test("toggling Launch at Login after clean uninstall invalidates stale safe_to_trash banner", async () => {
  const needsSetup = makeStatus({ state: "needs_setup", enabled_hosts: [] });
  let loginItem = "disabled";
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status") return Promise.resolve(needsSetup);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "get_setup_capabilities") {
        return Promise.resolve({
          detected_hosts: [],
          quota_enabled: { claude: false, codex: false, antigravity: false },
          login_item: loginItem,
          custom_connectors: [],
          connect_cli_path: null,
        });
      }
      if (cmd === "preview_connection") {
        return Promise.resolve({
          target_files: ["<support>/connections.json"],
          plan: [{ code: "uninstall_all_hooks" }],
          hosts: [],
          conflicts: [],
          recovery_required: false,
          codex_trust_required: false,
          confirmation_token: "tok-un",
        });
      }
      if (cmd === "prepare_uninstall") {
        return Promise.resolve({
          status: needsSetup,
          cleaned_hosts: [],
          helper_removed: true,
          manual_steps: [],
          safe_to_trash: true,
        });
      }
      if (cmd === "set_login_item_enabled") {
        loginItem = args?.enabled ? "enabled" : "disabled";
        return Promise.resolve(loginItem);
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    findButtons(harness.tree(), "卸载清理")[0].props.onClick();
    await flushMicrotasks();
    findButtons(harness.tree(), "确认清理并停止")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /可以安全移至废纸篓了/u);

    const loginSwitch = findButtons(harness.tree(), "开机自动启动")[0];
    loginSwitch.props.onClick();
    await flushMicrotasks();
    assert.doesNotMatch(harness.text(), /可以安全移至废纸篓了/u, "re-enabling Launch at Login must clear stale safe_to_trash");
  } finally {
    harness.cleanup();
  }
});

test("SetupWindow shows lightweight update notice, opens releases page, and toggles auto-check", async () => {
  const readyStatus = makeStatus({ state: "ready", enabled_hosts: ["codex"] });
  let updateState = {
    current_version: "1.0.0",
    latest_version: null,
    update_available: false,
    auto_check: false,
    checking: false,
    last_error: null,
    checked_at_ms: null,
    releases_url: "https://github.com/xiaoxiao-builds/coding-lights/releases/latest",
  };
  let openedReleases = 0;
  let toggledValues = [];
  const harness = mountTauriSetup({
    invokeImpl: (cmd, args) => {
      if (cmd === "get_setup_status") return Promise.resolve(readyStatus);
      if (cmd === "backend_status") return Promise.resolve("");
      if (cmd === "get_setup_capabilities") {
        return Promise.resolve({
          detected_hosts: ["codex"],
          quota_enabled: { claude: false, codex: false, antigravity: false },
          login_item: "disabled",
          custom_connectors: [],
          connect_cli_path: null,
        });
      }
      if (cmd === "get_update_status") return Promise.resolve(updateState);
      if (cmd === "check_for_updates") {
        updateState = {
          ...updateState,
          latest_version: "v1.1.0",
          update_available: true,
          checked_at_ms: Date.now(),
        };
        return Promise.resolve(updateState);
      }
      if (cmd === "set_auto_update_check") {
        toggledValues.push(args?.enabled);
        updateState = { ...updateState, auto_check: Boolean(args?.enabled) };
        return Promise.resolve(updateState);
      }
      if (cmd === "open_releases_page") {
        openedReleases += 1;
        return Promise.resolve(null);
      }
      return Promise.resolve({});
    },
  });
  try {
    await flushMicrotasks();
    assert.match(harness.text(), /v1\.0\.0/u);
    assert.match(harness.text(), /自动检查: 关/u);

    findButtons(harness.tree(), "检查更新")[0].props.onClick();
    await flushMicrotasks();
    assert.match(harness.text(), /新版本 v1\.1\.0/u);
    assert.match(harness.text(), /下载 DMG/u);
    assert.doesNotMatch(harness.text(), /复制 brew/u);

    findButtons(harness.tree(), "下载 DMG")[0].props.onClick();
    await flushMicrotasks();
    assert.equal(openedReleases, 1);

    findButtons(harness.tree(), "自动检查: 关")[0].props.onClick();
    await flushMicrotasks();
    assert.deepEqual(toggledValues, [true]);
    assert.match(harness.text(), /自动检查: 开/u);
  } finally {
    harness.cleanup();
  }
});

test("connection dialog discloses Codex local account scoping on Connect/rebuild and permission preservation on valid Repair", async () => {
  const { dialogLeadFor } = await import("./components/setup/notices.ts");
  const { applyLanguage } = await import("./language.ts");
  applyLanguage("zh", "zh");
  try {
    const codexConnectZh = dialogLeadFor("connect", "codex", false, true);
    assert.match(codexConnectZh, /~\/\.codex\/auth\.json/u);
    assert.match(codexConnectZh, /本地哈希/u);
    assert.match(codexConnectZh, /不保存或上传凭证/u);

    const repairPreserveZh = dialogLeadFor("repair", "codex", false, false);
    assert.match(repairPreserveZh, /不会重新开启已关闭的权限/u);

    const repairRebuildZh = dialogLeadFor("repair", "codex", false, true);
    assert.match(repairRebuildZh, /重建.*默认本机读取权限/u);
    assert.match(repairRebuildZh, /~\/\.codex\/auth\.json/u);
    assert.doesNotMatch(repairRebuildZh, /不会重新开启已关闭的权限/u);

    const idempotentConnectZh = dialogLeadFor("connect", "codex", false, false);
    assert.match(idempotentConnectZh, /不会重新开启已关闭的权限/u);

    applyLanguage("en", "en");
    const codexConnectEn = dialogLeadFor("connect", "codex", false, true);
    assert.match(codexConnectEn, /~\/\.codex\/auth\.json/u);
    assert.match(codexConnectEn, /locally hash your account ID/u);
    assert.match(codexConnectEn, /Never stores or uploads credentials/u);

    const repairPreserveEn = dialogLeadFor("repair", "codex", false, false);
    assert.match(repairPreserveEn, /never re-enabling disabled permissions/u);

    const repairRebuildEn = dialogLeadFor("repair", "codex", false, true);
    assert.match(repairRebuildEn, /Rebuilds.*default local-read settings/u);
    assert.match(repairRebuildEn, /~\/\.codex\/auth\.json/u);
    assert.doesNotMatch(repairRebuildEn, /never re-enabling disabled permissions/u);
  } finally {
    applyLanguage("system", "zh");
  }
});
