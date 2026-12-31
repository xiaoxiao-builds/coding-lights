import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import React from "react";
import { applyLanguage } from "./language.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";
import { buildCollapsedSignalSummary as summarize, projectDisplayName } from "./desktop-projection.ts";
import { statusSummaryText } from "./running-status.ts";
import { arrangeConversations } from "./conversation-tree.ts";
import {
  currentBreakWindowIdentity,
  establishBreakFrontendReady,
  normalizeRuntimeFeatureConfig,
  readRuntimeFeatureConfig,
  waitForBreakFrontendReadyRetry,
} from "./break-config.ts";

const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const projectionSource = readFileSync(new URL("./desktop-projection.ts", import.meta.url), "utf8");
const breakConfigSource = readFileSync(new URL("./break-config.ts", import.meta.url), "utf8");
const signalTowerSource = readFileSync(new URL("./components/SignalTower.tsx", import.meta.url), "utf8");
const dashboardPanelSource = readFileSync(new URL("./components/DashboardPanel.tsx", import.meta.url), "utf8");
const breakWindowSource = readFileSync(new URL("./components/BreakWindow.tsx", import.meta.url), "utf8");
const breakBirdSource = readFileSync(new URL("./components/BreakBird.tsx", import.meta.url), "utf8");
const birdFallbackSource = readFileSync(new URL("./bird-fallback.ts", import.meta.url), "utf8");
const breakSettingsSource = readFileSync(new URL("./components/BreakSettingsPopover.tsx", import.meta.url), "utf8");
const setupWindowSource = readFileSync(new URL("./components/SetupWindow.tsx", import.meta.url), "utf8");
const setupSubmoduleSources = [
  "./components/setup/browser-preview.ts",
  "./components/setup/preview-mock.ts",
  "./components/setup/notices.ts",
  "./components/setup/HostDeck.tsx",
  "./components/setup/SetupBody.tsx",
  "./components/setup/SetupFooter.tsx",
  "./components/setup/ConnectionDialog.tsx",
  "./components/setup/CustomConnectorsModal.tsx",
].map((rel) => readFileSync(new URL(rel, import.meta.url), "utf8"));
const setupUiSource = [setupWindowSource, ...setupSubmoduleSources].join("\n");
const setupConnectionsSource = readFileSync(new URL("./setup-connections.ts", import.meta.url), "utf8");
const allDesktopUiSource = [
  appSource,
  projectionSource,
  breakConfigSource,
  signalTowerSource,
  dashboardPanelSource,
  breakWindowSource,
  breakBirdSource,
  birdFallbackSource,
  breakSettingsSource,
  setupWindowSource,
  ...setupSubmoduleSources,
  setupConnectionsSource,
].join("\n");

const rustSource = [
  "lib",
  "island_window",
  "macos_observers",
  "breaks/mod",
  "breaks/window",
  "breaks/delivery",
].map(name => readFileSync(new URL(`../src-tauri/src/${name}.rs`, import.meta.url), "utf8")).join("\n");
const tauriConfig = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
const officialTauriConfig = JSON.parse(
  readFileSync(new URL("../src-tauri/tauri.official.conf.json", import.meta.url), "utf8"),
);

test("native event capability grants only listen/unlisten to the local windows", () => {
  const directory = new URL("../src-tauri/capabilities/", import.meta.url);
  assert.deepEqual(readdirSync(directory).sort(), ["local-window-events.json"]);
  const capability = JSON.parse(readFileSync(new URL("local-window-events.json", directory), "utf8"));
  assert.equal(capability.identifier, "local-window-events");
  assert.equal(capability.local, true);
  assert.deepEqual(capability.windows, ["main", "panel", "break", "setup"]);
  assert.deepEqual(capability.permissions, ["core:event:allow-listen", "core:event:allow-unlisten"]);
  assert.equal(capability.remote, undefined);
  assert.equal(capability.webviews, undefined);
  assert.deepEqual(tauriConfig.app.security.capabilities, [capability.identifier]);
  assert.equal(officialTauriConfig.app.security.capabilities, undefined, "official build inherits the same narrow capability");
  const generatedPath = new URL("../src-tauri/gen/schemas/capabilities.json", import.meta.url);
  const { $schema: schema, ...nativeCapability } = capability;
  assert.equal(typeof schema, "string");
  if (existsSync(generatedPath)) {
    const generated = JSON.parse(readFileSync(generatedPath, "utf8"));
    assert.deepEqual(generated, { [capability.identifier]: nativeCapability }, "native build must resolve the same exact capability");
  }
});

// Compile the entire component once. Only the shallow interaction cases need
// controllable hook state. All projection and formatting functions are real.
const requirePanel = createRequire(new URL("./components/DashboardPanel.tsx", import.meta.url));
const panelModule = new Function("exports", "require", ts.transpileModule(dashboardPanelSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText);

function componentModule(source, hooks = React) {
  const exports = {};
  const load = new Function("exports", "require", ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText);
  load(exports, name => name === "react" ? hooks
    : name === "./DashboardPanel" ? panelComponents()
    : requirePanel(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name));
  return exports;
}

function panelComponents(hooks = React) {
  const components = {};
  panelModule(components, name => {
    if (name === "react") return hooks;
    if (name === "./LanguagePicker") {
      return componentModule(readFileSync(new URL("./components/LanguagePicker.tsx", import.meta.url), "utf8"));
    }
    return requirePanel(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name);
  });
  return components;
}

const { DashboardPanel: Panel, AgentProjectRow, AgentGroupCard, backendNoticeFor } = panelComponents();
test("the lamp and panel count projects in both languages and keep project names intact", () => {
  const { SignalTower } = componentModule(signalTowerSource);
  const group = {
    agent: "codex-desktop", label: "Codex", current_color: "yellow", current_status: "waiting_input",
    projects: [{project_id: "one", project_name: "试验 Atlas", current_status: "waiting_input",
      current_color: "yellow", tasks: []}],
  };
  try {
    for (const lang of ["zh", "en"]) {
      applyLanguage(lang, "en");
      const panel = renderToStaticMarkup(React.createElement(Panel, {
        activeColor: "yellow", daemonConnected: true, visibleAgentGroups: [group],
        backgroundQuotas: [], collapsedAgents: new Set(),
      }));
      assert.match(panel, /试验 Atlas/u);
      assert.match(panel, lang === "zh" ? />1 个项目</u : />1 project</u);
      assert.match(panel, lang === "zh" ? /等待你回答/u : /Needs input/);
      assert.match(panel, lang === "zh" ? /跟随系统/u : /System default/);
      const signal = renderToStaticMarkup(React.createElement(SignalTower, {
        activeColors: new Set(["yellow"]), compact: true, compactAttentionCount: 2,
        compactAgents: "Codex 2", collapsedSummary: { color: "yellow", title: "Codex" },
      }));
      assert.match(signal, lang === "zh" ? /<b>共2<\/b>/u : /<b>Σ 2<\/b>/u);
    }
  } finally { applyLanguage("system", "zh-CN"); }
});

test("signal lamp uses a native button with inset focus ring and verified click/drag/keyboard behavior", () => {
  const gestureRef = { current: null };
  const { SignalTower } = componentModule(signalTowerSource, {
    useRef: initial => {
      gestureRef.current = initial;
      return gestureRef;
    },
    useCallback: fn => fn,
  });

  const renderLamp = (overrides = {}) => {
    const aside = SignalTower({
      activeColors: new Set(["green"]),
      redBlinkActive: false,
      completionPulse: false,
      collapsedSummary: { color: "green", label: "Codex", title: "Codex" },
      compactAgents: "Codex",
      compactStatusTitle: "Codex",
      compactAttentionCount: 0,
      compact: true,
      panelExpanded: false,
      onTogglePanel: () => {},
      onExitApp: () => {},
      ...overrides,
    });
    const row = aside.props.children;
    const button = row.props.children[0];
    return button;
  };

  // Draggable desktop mode: pointer click toggles once, >=6px drag starts window drag without toggling,
  // fast pointerup jumps and second-finger noise cannot misfire, and keyboard activation works without repeat.
  let toggles = 0;
  let drags = 0;
  let captured = [];
  let released = [];
  const target = {
    setPointerCapture: id => captured.push(id),
    releasePointerCapture: id => released.push(id),
  };
  const desktopButton = renderLamp({
    panelExpanded: true,
    onTogglePanel: () => { toggles += 1; },
    onStartDrag: () => { drags += 1; },
  });
  assert.equal(desktopButton.type, "button");
  assert.equal(desktopButton.props.type, "button");
  assert.equal(desktopButton.props["aria-expanded"], true);
  assert.match(desktopButton.props.title, /拖动|Drag/u);
  assert.ok(desktopButton.props.children.every(bulb => bulb.type === "span"));

  let prevented = 0;
  desktopButton.props.onMouseDown({ button: 0, preventDefault: () => { prevented += 1; } });
  desktopButton.props.onMouseDown({ button: 2, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1, "left mousedown suppresses persistent mouse focus without blocking context button");

  // Single click (< 6px) followed by browser click(detail=1) toggles exactly once.
  desktopButton.props.onPointerDown({ button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onPointerMove({ pointerId: 1, buttons: 1, clientX: 12, clientY: 11, currentTarget: target, preventDefault: () => {} });
  desktopButton.props.onPointerUp({ pointerId: 1, clientX: 12, clientY: 11, currentTarget: target });
  desktopButton.props.onClick({ detail: 1 });
  assert.equal(toggles, 1);
  assert.equal(drags, 0);

  // Drag >= 6px triggers onStartDrag once, releases capture, clears gesture immediately (so
  // native window drag swallowing pointerup can never lock out future clicks), and does not toggle.
  let dragPrevented = 0;
  desktopButton.props.onPointerDown({ button: 0, pointerId: 2, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onPointerMove({ pointerId: 2, buttons: 1, clientX: 18, clientY: 10, currentTarget: target, preventDefault: () => { dragPrevented += 1; } });
  // Simulate native drag consuming pointerup outside the button: a new click with pointerId 20 works immediately!
  desktopButton.props.onPointerDown({ button: 0, pointerId: 20, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onPointerUp({ pointerId: 20, clientX: 10, clientY: 10, currentTarget: target });
  // A late pointerup/click from the dragged pointer must still not toggle.
  desktopButton.props.onPointerUp({ pointerId: 2, clientX: 18, clientY: 10, currentTarget: target });
  desktopButton.props.onClick({ detail: 1 });
  assert.equal(drags, 1);
  assert.equal(dragPrevented, 1);
  assert.deepEqual(captured, [1, 2, 20]);
  assert.deepEqual(released, [2]);
  assert.equal(toggles, 2);

  // Lost pointer capture before threshold also clears the active gesture without locking future clicks.
  desktopButton.props.onPointerDown({ button: 0, pointerId: 21, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onLostPointerCapture({ pointerId: 21 });
  desktopButton.props.onPointerUp({ pointerId: 21, clientX: 10, clientY: 10, currentTarget: target });
  assert.equal(toggles, 2);

  // Fast pointerup jumping past threshold after sub-threshold move must not toggle.
  desktopButton.props.onPointerDown({ button: 0, pointerId: 3, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onPointerMove({ pointerId: 3, buttons: 1, clientX: 12, clientY: 10, currentTarget: target, preventDefault: () => {} });
  desktopButton.props.onPointerUp({ pointerId: 3, clientX: 20, clientY: 10, currentTarget: target });
  assert.equal(toggles, 2);

  // Second concurrent finger and its pointercancel must not overwrite or cancel the primary pointer gesture.
  desktopButton.props.onPointerDown({ button: 0, pointerId: 4, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onPointerDown({ button: 0, pointerId: 5, clientX: 50, clientY: 50, currentTarget: target });
  desktopButton.props.onPointerCancel({ pointerId: 5 });
  desktopButton.props.onPointerUp({ pointerId: 4, clientX: 11, clientY: 10, currentTarget: target });
  assert.equal(toggles, 3);

  // Cancelling the primary pointer clears the gesture without toggling on subsequent pointerup.
  desktopButton.props.onPointerDown({ button: 0, pointerId: 6, clientX: 10, clientY: 10, currentTarget: target });
  desktopButton.props.onPointerCancel({ pointerId: 6 });
  desktopButton.props.onPointerUp({ pointerId: 6, clientX: 10, clientY: 10, currentTarget: target });
  assert.equal(toggles, 3);

  // Keyboard / AT click(detail=0) toggles once; held-key repeat is prevented.
  desktopButton.props.onClick({ detail: 0 });
  assert.equal(toggles, 4);
  let keyPrevented = 0;
  desktopButton.props.onKeyDown({ key: "Enter", repeat: true, preventDefault: () => { keyPrevented += 1; } });
  desktopButton.props.onKeyDown({ key: " ", repeat: true, preventDefault: () => { keyPrevented += 1; } });
  desktopButton.props.onKeyDown({ key: "Enter", repeat: false, preventDefault: () => { keyPrevented += 1; } });
  assert.equal(keyPrevented, 2);

  // Non-draggable browser demo mode omits the drag claim and lets normal clicks toggle directly.
  let demoToggles = 0;
  const demoButton = renderLamp({
    panelExpanded: false,
    onTogglePanel: () => { demoToggles += 1; },
    onStartDrag: undefined,
  });
  assert.equal(demoButton.props["aria-expanded"], false);
  assert.doesNotMatch(demoButton.props.title, /拖动|Drag/u);
  demoButton.props.onPointerDown({ button: 0, pointerId: 9, clientX: 0, clientY: 0, currentTarget: target });
  demoButton.props.onPointerMove({ pointerId: 9, buttons: 1, clientX: 12, clientY: 0, currentTarget: target, preventDefault: () => {} });
  demoButton.props.onPointerUp({ pointerId: 9, clientX: 12, clientY: 0, currentTarget: target });
  demoButton.props.onClick({ detail: 1 });
  assert.equal(demoToggles, 1);

  // CSS keeps a single inset cyan focus-visible ring in signal-tower.css (never duplicated in panel.css).
  const signalTowerCss = readFileSync(new URL("./styles/signal-tower.css", import.meta.url), "utf8");
  const panelCss = readFileSync(new URL("./styles/panel.css", import.meta.url), "utf8");
  const focusRules = [...`${signalTowerCss}\n${panelCss}`.matchAll(/\.traffic-drag-handle:focus-visible\s*\{([^}]*)\}/gu)];
  assert.equal(focusRules.length, 1);
  assert.match(focusRules[0][1], /outline:\s*2px\s+solid\s+rgba\(129,\s*242,\s*255,\s*0\.82\)/u);
  assert.match(focusRules[0][1], /outline-offset:\s*-2px/u);
  assert.doesNotMatch(panelCss, /\.traffic-drag-handle:focus-visible/u);
  assert.match(appSource, /!target\.closest\("\.traffic-drag-handle"\)/u);
});

test("thread labels follow the UI language without translating real project names", t => {
  t.after(() => applyLanguage("system", "zh"));
  for (const [agent, zh, en] of [
    ["claude-code", "会话", "session"], ["codex-desktop", "线程", "thread"],
    ["grok-build", "对话", "chat"], ["antigravity", "对话", "chat"],
  ]) {
    const project = { project_id: "fixture", project_name: "Unlinked project", current_color: "green",
      current_status: "running", tasks: ["a", "b"].map(task_id => ({
        agent, task_id, current_color: "green", current_status: "running", row_kind: "session",
      })) };
    const render = () => renderToStaticMarkup(React.createElement(AgentProjectRow, { project }));
    applyLanguage("zh", "en");
    assert.ok(render().includes("2 个" + zh));
    assert.equal(projectDisplayName(project), "Unlinked project");
    assert.equal(projectDisplayName({...project, project_id: "codex-desktop-unlinked"}), "未关联项目");
    applyLanguage("en", "zh");
    assert.ok(render().includes("2 " + en + "s"));
  }
});

test("single unlinked standalone conversation displays its real conversation title directly on the row", () => {
  const unlinkedProject = {
    project_id: "codex-desktop-unlinked",
    project_name: "未关联项目",
    display_name: "未关联项目",
    current_color: "yellow",
    current_status: "waiting_confirm",
    tasks: [{
      agent: "codex-desktop",
      task_id: "00000001-0000-4000-8000-000000000001",
      current_color: "yellow",
      current_status: "waiting_confirm",
      row_kind: "session",
      conversation: { id: "00000001-0000-4000-8000-000000000001", title: "Standalone draft" },
    }],
  };
  const linkedProject = {
    ...unlinkedProject,
    project_id: "project-fixture",
    project_name: "fixture-repo",
    display_name: "fixture-repo",
  };
  const customSuffixProject = {
    ...unlinkedProject,
    project_id: "fixture-unlinked",
    project_name: "fixture-unlinked",
    display_name: "fixture-unlinked",
  };
  const unlinkedHtml = renderToStaticMarkup(React.createElement(AgentProjectRow, { project: unlinkedProject }));
  assert.match(unlinkedHtml, /<span class="agent-project-name">Standalone draft<\/span>/);
  assert.match(unlinkedHtml, /title="未关联项目 · Standalone draft"/);
  const linkedHtml = renderToStaticMarkup(React.createElement(AgentProjectRow, { project: linkedProject }));
  assert.match(linkedHtml, /<span class="agent-project-name">fixture-repo<\/span>/);
  const customSuffixHtml = renderToStaticMarkup(React.createElement(AgentProjectRow, { project: customSuffixProject }));
  assert.match(customSuffixHtml, /<span class="agent-project-name">fixture-unlinked<\/span>/);
});

test("English diagnostic cards use the status code and leave the source message unchanged", () => {
  const group = {
    agent: "codex-desktop", label: "Codex", current_color: "red", current_status: "adapter_failed",
    last_message: "监测状态异常",
    projects: [{project_id: "one", project_name: "Atlas", current_status: "adapter_failed",
      current_color: "red", tasks: []}],
  };
  const render = () => renderToStaticMarkup(React.createElement(AgentGroupCard, { group, expanded: true }));
  try {
    applyLanguage("en", "zh");
    assert.match(render(), /Check local permissions/);
    assert.doesNotMatch(render(), /监测状态异常/);
    applyLanguage("zh", "en");
    assert.match(render(), /监测状态异常/);
  } finally { applyLanguage("system", "zh"); }
});

function shallow(expanded = false) {
  return panelComponents({
    useState: initial => [expanded || initial, () => {}],
    useMemo: compute => compute(),
  });
}

test("collapsed wording separates monitoring errors, task actions and completion without changing counts", () => {
  const project = current_status => ({ current_status, tasks: [] });
  const colors = (red = 0, yellow = 0, green = 0) => ({ red, yellow, green });
  assert.deepEqual(summarize([], colors(), false, null), {
    color: "red", label: "未连接", title: "监测服务未连接，任务状态暂不可用",
  });
  for (const status of ["adapter_failed", "failed"]) {
    const summary = summarize([project(status)], colors(1), true, null);
    assert.equal(summary.label, "异常");
    assert.equal(summary.count, 1);
    assert.doesNotMatch(summary.title, /执行失败/u, "aggregate must not relabel monitoring failure as execution failure");
  }
  for (const status of ["waiting_input", "waiting_approval"]) {
    assert.equal(summarize([project(status)], colors(0, 1), true, null).label, "待处理");
  }
  assert.equal(summarize([project("waiting_confirm")], colors(0, 1), true, null).label, "待查看");
  assert.equal(summarize([project("running")], colors(0, 0, 1), true, null).label, "运行中");
  assert.equal(summarize([project("confirmed")], colors(0, 0, 1), true, null).label, "已查看");
  const mixed = summarize([project("adapter_failed"), project("waiting_confirm")], colors(1, 1), true, null);
  assert.equal(mixed.color, "red");
  assert.equal(mixed.count, 2);
  assert.match(mixed.title, /1 个异常.*1 个有回复，待查看/u);
});

test("collapsed green summary does not call an open project window idle", () => {
  const watcher = { row_kind: "project_presence", agent: "grok-build", source: "grok_build_macos_watcher", platform: "macos",
    task_id: `grok-build-macos-process-5200-${"a".repeat(32)}`, cwd: "/tmp/project",
    current_status: "idle", current_color: "green" };
  const opened = { current_status: "idle", current_color: "green", tasks: [watcher] };
  assert.deepEqual(summarize([opened], { red: 0, yellow: 0, green: 1 }, true, null), {
    color: "green", label: "已打开", count: 1, title: "1 个项目已打开，尚未收到任务状态",
  });
  const idle = { current_status: "idle", current_color: "green",
    tasks: [{ agent: "grok-build", source: "grok_build_hook_stop", task_id: "grok-build-hook-session", current_status: "idle", current_color: "green" }] };
  assert.deepEqual(summarize([opened, idle], { red: 0, yellow: 0, green: 2 }, true, null), {
    color: "green", label: "空闲", count: 1, title: "1 个项目空闲，另有 1 个项目已打开",
  });
  for (const status of ["recent", "future_status"]) {
    const unproven = { current_status: status, current_color: "green", tasks: [] };
    assert.deepEqual(summarize([unproven], { red: 0, yellow: 0, green: 1 }, true, null), {
      color: "green", label: "状态未确认", count: 1, title: "1 个项目状态未确认",
    });
    assert.deepEqual(summarize([opened, unproven], { red: 0, yellow: 0, green: 2 }, true, null), {
      color: "green", label: "状态未确认", count: 1, title: "1 个项目状态未确认，1 个项目已打开",
    });
    assert.deepEqual(summarize([idle, unproven], { red: 0, yellow: 0, green: 2 }, true, null), {
      color: "green", label: "状态未确认", count: 1, title: "1 个项目状态未确认，1 个项目空闲",
    });
    assert.deepEqual(summarize([opened, idle, unproven], { red: 0, yellow: 0, green: 3 }, true, null), {
      color: "green", label: "状态未确认", count: 1, title: "1 个项目状态未确认，1 个项目空闲，1 个项目已打开",
    });
  }
});

test("all presence-only tool groups are non-navigating aggregate headers", () => {
  const { AgentGroupCard: Card } = shallow();
  const sideEffects = [];
  for (const agent of ["claude-code", "grok-build", "codex-desktop", "unknown"]) {
    const group = { agent, label: agent, projects: [], current_color: "green", current_status: "idle" };
    const card = Card({
      group, expanded: true, onToggle: () => sideEffects.push("toggle"),
      onOpenProject: () => sideEffects.push("jump"),
    });
    const button = card.props.children[0].props.children[0];
    assert.equal(button.props["aria-disabled"], true);
    assert.equal(button.props["aria-expanded"], undefined);
    assert.equal(button.props.onClick, undefined);
    const html = renderToStaticMarkup(card);
    assert.doesNotMatch(html, /打开.*App/u);
    assert.doesNotMatch(html, />空闲</u, "process presence must not imply task idleness");
    assert.match(html, />已打开</u);
    assert.doesNotMatch(html, /暂无任务信号|任务状态未确认/u);
    assert.match(button.props.title, /不代表空闲/u);
  }
  assert.deepEqual(sideEffects, []);
});

test("opened-only card keeps its passive dot and omits the empty quota badge", () => {
  const group = {agent: "codex-desktop", label: "Codex", projects: [], current_color: "green", current_status: "idle",
    quota: {platform: "codex-desktop", status: "unknown", windows: []}};
  const html = renderToStaticMarkup(React.createElement(AgentGroupCard, {group, expanded: false}));
  assert.match(html, /project-dot status-green status-passive/u);
  assert.match(html, />已打开</u);
  assert.doesNotMatch(html, /agent-quota-badge|with-quota|后台已调/u);
});

test("presence wording does not replace an observed task state", () => {
  const { AgentGroupCard: Card } = shallow();
  for (const [current_color, current_status, label] of [
    ["green", "idle", "空闲"],
    ["green", "running", "运行中"],
    ["yellow", "waiting_confirm", statusSummaryText("yellow", "waiting_confirm")],
    ["red", "adapter_failed", statusSummaryText("red", "adapter_failed")],
  ]) {
    const card = Card({
      group: {
        agent: "grok-build", label: "Grok Build", current_color, current_status,
        projects: [{ display_id: "fixture", tasks: [] }],
      },
      expanded: false, onToggle: () => {}, onOpenProject: () => {},
    });
    const html = renderToStaticMarkup(card);
    assert.ok(html.includes(`>${label}<`), current_status);
    assert.doesNotMatch(html, /暂无任务信号/u);
  }
});

test("project-window presence has the same opened wording as app-only presence", () => {
  const { AgentGroupCard: Card } = shallow();
  const Row = AgentProjectRow;
  for (const [agent, source, platform, task_id, cwd, extra] of [
    ["grok-build", "watcher", "macos", `grok-build-macos-process-5200-${"a".repeat(32)}`, "/tmp/project", {}],
    ["codex-desktop", "watcher", "macos", "codex-cli-tty-ttys007-f810f5e15dc200c9", "/tmp/project", { terminal_tty: "ttys007" }],
    ["claude-code", "watcher", "windows", "claude-windows-process-5200-202607020000000000000", "C:\\project", {}],
    ["codex-desktop", "watcher", "windows", "codex-windows-process-5200-202607020000000000000", "C:\\project", {}],
  ]) {
    const observation = { row_kind: "project_presence", agent, source, platform, task_id, cwd, current_status: "idle", current_color: "green", ...extra };
    const project = {
      project_id: "fixture", project_name: "Fixture", display_name: "Fixture", display_id: "fixture",
      current_color: "green", current_status: "idle", tasks: [observation],
    };
    const group = { agent, label: agent, current_color: "green", current_status: "idle", projects: [project] };
    const card = Card({ group, expanded: true, onToggle() {}, onOpenProject() {} });
    const html = renderToStaticMarkup(card);
    assert.equal((html.match(/>已打开</gu) || []).length, 2, `${agent}/${source}`);
    assert.doesNotMatch(html, />空闲</u, `${agent}/${source}`);
    assert.match(card.props.children[0].props.children[0].props.title, /不代表空闲/u);
    assert.match(renderToStaticMarkup(React.createElement(Row, { project, onOpen() {} })), />已打开</u);
  }

  const watcher = { row_kind: "project_presence", agent: "grok-build", source: "grok_build_macos_watcher", platform: "macos",
    task_id: `grok-build-macos-process-5200-${"a".repeat(32)}`, cwd: "/tmp/project",
    current_status: "idle", current_color: "green" };
  for (const [status, color, expected] of [
    ["running", "green", "运行中"], ["waiting_input", "yellow", "等待你回答"],
    ["adapter_failed", "red", "状态获取失败"],
  ]) {
    const project = { display_id: "fixture", display_name: "Fixture", project_name: "Fixture",
      current_status: status, current_color: color,
      tasks: [watcher, { agent: "grok-build", source: "grok_build_hook_activity", task_id: "grok-build-hook-current",
        current_status: status, current_color: color }] };
    const card = Card({ group: { agent: "grok-build", label: "Grok Build", current_color: color,
      current_status: status, projects: [project] }, expanded: true, onToggle() {}, onOpenProject() {} });
    assert.match(renderToStaticMarkup(card), new RegExp(`>${expected}<`, "u"));
  }

  const delegatedProject = {
    display_id: "fixture-delegated", display_name: "Fixture", project_name: "Fixture",
    current_status: "running", current_color: "green",
    tasks: [{
      row_kind: "session", agent: "claude-code", source: "claude_code_user_prompt_submit_hook", task_id: "claude-main", client_surface: "desktop",
      current_status: "running", current_color: "green", delegated_agents: ["codex-desktop", "grok-build"],
    }],
  };
  assert.match(
    renderToStaticMarkup(React.createElement(Row, { project: delegatedProject, onOpen() {} })),
    />运行中 · 调 Codex \/ Grok Build</u,
  );
  delegatedProject.tasks.push({ ...delegatedProject.tasks[0], task_id: "claude-other", delegated_agents: undefined });
  const collapsed = renderToStaticMarkup(React.createElement(Row, { project: delegatedProject, onOpen() {} }));
  assert.doesNotMatch(collapsed, /调 Codex/u);
  const expanded = renderToStaticMarkup(shallow(true).AgentProjectRow({ project: delegatedProject, onOpen() {} }));
  assert.equal(expanded.match(/调 Codex/gu)?.length, 1);
  assert.match(expanded, /agent-thread-status[^>]*>运行中 · 调 Codex/u);
  for (const [parent, child] of [["codex-desktop", "antigravity"], ["antigravity", "codex-desktop"]]) {
    const task = {...delegatedProject.tasks[0], agent: parent, delegated_agents: [child],
      delegated_models: [{agent: child, model: "new-vendor/dynamic-v2"}, {agent: child, model: "other-preview"}]};
    const project = {...delegatedProject, tasks: [task]};
    const single = renderToStaticMarkup(React.createElement(Row, {project, onOpen() {}}));
    assert.match(single, />运行中 · 调 new-vendor\/dynamic-v2 \/ other-preview</u);
    project.tasks.push({...task, task_id: "another", delegated_agents: undefined, delegated_models: undefined});
    const multiple = renderToStaticMarkup(shallow(true).AgentProjectRow({project, onOpen() {}}));
    assert.equal(multiple.split("new-vendor/dynamic-v2").length, 2);
  }
});

test("tool group headers with projects only toggle expansion, never navigation", () => {
  const { AgentGroupCard: Card } = shallow();
  const toggles = [], jumps = [];
  for (const agent of ["claude-code", "grok-build", "codex-desktop"]) {
    const card = Card({
      group: { agent, label: agent, projects: [{ display_id: "fixture", tasks: [] }], current_color: "green", current_status: "idle" },
      expanded: false, onToggle: value => toggles.push(value), onOpenProject: () => jumps.push(agent),
    });
    const button = card.props.children[0].props.children[0];
    assert.equal(button.props["aria-disabled"], false);
    assert.equal(button.props["aria-expanded"], false);
    button.props.onClick();
  }
  assert.deepEqual(toggles, ["claude-code", "grok-build", "codex-desktop"]);
  assert.deepEqual(jumps, []);
});

test("renders the actual Claude desktop project row as an expandable session group", () => {
  const tasks = [
    { row_kind: "session", agent: "claude-code", client_surface: "desktop", task_id: "session-b", current_color: "green", current_status: "running" },
    { row_kind: "session", agent: "claude-code", client_surface: "desktop", task_id: "session-a", current_color: "yellow", current_status: "waiting_approval" },
  ];
  const project = {
    project_id: "fixture-project", project_name: "Fixture", display_name: "Fixture",
    current_color: "yellow", current_status: "waiting_approval", tasks,
  };
  const opens = [];
  const html = renderToStaticMarkup(React.createElement(AgentProjectRow, {
    project, onOpen: (...args) => opens.push(args),
  }));
  assert.match(html, /aria-expanded="false"/u);
  assert.match(html, /2 个会话，点击展开/u);
  assert.match(html, /等待你授权/u);
  assert.doesNotMatch(html, /agent-thread-item/u);
  assert.deepEqual(opens, []);
  assert.deepEqual(project.tasks, tasks);
});

test("preserves Codex thread and single-terminal project row rendering", () => {
  const Row = AgentProjectRow;
  const project = {
    project_id: "fixture-project", project_name: "Fixture", display_name: "Fixture",
    current_color: "green", current_status: "working",
    tasks: [
      { row_kind: "session", agent: "codex-desktop", task_id: "thread-b" },
      { row_kind: "session", agent: "codex-desktop", task_id: "thread-a" },
    ],
  };
  assert.match(renderToStaticMarkup(React.createElement(Row, { project, onOpen() {} })), /2 个线程，点击展开/u);
  const terminalProject = {
    ...project, tasks: [{ agent: "claude-code", task_id: "session", terminal_tty: "ttys007" }],
  };
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(Row, { project: terminalProject, onOpen() {} })), /aria-expanded/u);
});

test("a project row selects its sole completion while multiple Grok Build hooks expand to exact tasks", () => {
  const Row = shallow().AgentProjectRow;
  const completion = { row_kind: "session", agent: "grok-build", source: "grok_build_hook_stop", task_id: "grok-build-hook-one",
    current_color: "yellow", current_status: "waiting_confirm" };
  const watcher = { row_kind: "project_presence", agent: "grok-build", source: "watcher", task_id: `grok-build-macos-process-5200-${"a".repeat(32)}`,
    current_color: "green", current_status: "idle" };
  const project = { project_id: "fixture", project_name: "Fixture", current_color: "yellow",
    current_status: "waiting_confirm", tasks: [watcher, completion] };
  const opens = [];
  const row = Row({project, onOpen: (...args) => opens.push(args)});
  const button = row.props.children[0];
  button.props.onClick();
  assert.deepEqual(opens, [[project, completion]]);
  const another = {...completion, task_id: "grok-build-hook-two"};
  const multi = {...project, tasks: [watcher, completion, another]};
  const multiRow = Row({project: multi, onOpen: (...args) => opens.push(args)});
  const toggle = multiRow.props.children[0];
  assert.equal(toggle.props["aria-expanded"], false);
  assert.match(toggle.props.title, /2 个对话/u);
  toggle.props.onClick();
  assert.equal(opens.length, 1, "project aggregation cannot confirm either completion");
});

test("a viewed sibling stays selectable when another desktop conversation is running or needs attention", () => {
  const Row = shallow(true).AgentProjectRow;
  for (const agent of ["antigravity", "claude-code", "codex-desktop", "grok-build", "fixture-tool"]) {
    for (const status of ["running", "waiting_confirm", "waiting_input"]) {
      const tasks = ["confirmed", status].map((current_status, index) => ({
        row_kind: "session", agent, project_id: "fixture", platform: "macos", client_surface: "desktop",
        task_id: "session-" + index, opaque_jump_handle: String(index).repeat(64), current_status,
        current_color: current_status.startsWith("waiting") ? "yellow" : "green",
        conversation: {id: "session-" + index, title: "Same"},
      }));
      const [project] = arrangeConversations([{ project_id: "fixture", project_name: "Fixture",
        current_status: status, current_color: tasks[1].current_color, tasks }]);
      const opened = [];
      const row = Row({ project, onOpen: (_project, task) => opened.push(task.opaque_jump_handle) });
      const [toggle, list] = row.props.children;
      assert.equal(toggle.props["aria-expanded"], true, agent + " " + status);
      for (const item of list.props.children) item.props.children[0].props.onClick();
      assert.deepEqual(opened, tasks.map(task => task.opaque_jump_handle));
    }
  }
});

test("multiple confirmed Grok Build conversations expand and open each exact task", () => {
  const ids = ["00000006-0000-4000-8000-000000000006", "00000015-0000-4000-8000-000000000015"];
  const tasks = ids.map(id => ({ row_kind: "session", agent: "grok-build", platform: "macos", source: "ui_user_ack",
    task_id: `grok-build-hook-${id}`, current_status: "confirmed", current_color: "green", conversation: { id } }));
  const watcher = { row_kind: "project_presence", agent: "grok-build", source: "watcher", task_id: `grok-build-macos-process-5200-${"a".repeat(32)}`,
    current_status: "idle", current_color: "green" };
  const [project] = arrangeConversations([{ project_id: "fixture", project_name: "Fixture",
    current_status: "confirmed", current_color: "green", tasks: [...tasks, watcher] }]);
  const Row = shallow(true).AgentProjectRow;
  const opened = [];
  const row = Row({ project, onOpen: (_project, task) => opened.push(task) });
  const [toggle, list] = row.props.children;
  assert.equal(toggle.props["aria-expanded"], true);
  assert.match(toggle.props.title, /2 个对话/u);
  for (const item of list.props.children) item.props.children[0].props.onClick();
  assert.deepEqual(opened, tasks);
});

test("on-demand desktop windows start lazily and run with non-persistent incognito data stores", () => {
  const windowsByLabel = new Map(tauriConfig.app.windows.map(win => [win.label, win]));
  assert.equal(windowsByLabel.get("panel")?.create, false);
  assert.equal(windowsByLabel.get("panel")?.acceptFirstMouse, true);
  assert.equal(windowsByLabel.get("break")?.create, false);
  assert.equal(windowsByLabel.get("setup")?.create, false);
  assert.deepEqual(
    tauriConfig.app.windows.map(({ label, incognito }) => ({ label, incognito })),
    [
      { label: "main", incognito: true },
      { label: "panel", incognito: true },
      { label: "break", incognito: true },
      { label: "setup", incognito: true },
    ],
  );
  assert.notEqual(tauriConfig.identifier, officialTauriConfig.identifier);
});

test("transport recovery notice renders inside the visible daemon alert, and the panel never renders a bottom footer", () => {
  const props = {
    activeColor: "red", daemonConnected: false, visibleAgentGroups: [], backgroundQuotas: [], collapsedAgents: new Set(),
    transportNotice: "状态连接数据异常，正在重新连接",
    backendNotice: null,
    onFetchProjects() {}, onExitApp() {}, onToggleAgent() {}, onOpenProject() {},
  };
  const markup = renderToStaticMarkup(React.createElement(Panel, props));
  assert.match(markup, /class="daemon-alert" role="alert">[\s\S]*?<small>状态连接数据异常，正在重新连接<\/small>/);
  assert.doesNotMatch(markup, /dashboard-footer|last-update|background-quota-strip/);
  const withQuota = renderToStaticMarkup(React.createElement(Panel, { ...props, backgroundQuotas: [
    { platform: "codex-desktop", status: "normal", windows: [{ key: "seven_day", remaining_percent: 39 }] },
    { platform: "antigravity", status: "normal", windows: [{ key: "gemini-5h", remaining_percent: 97 }, { key: "gemini-weekly", remaining_percent: 49 }] },
  ] }));
  assert.ok(withQuota.indexOf("project-list") < withQuota.indexOf("background-quota-strip"));
  assert.match(withQuota, /aria-label="后台工具剩余额度"/);
  assert.doesNotMatch(withQuota, /后台额度|background-quota-heading/u);
  assert.match(withQuota, /Codex 周 39%/);
  assert.match(withQuota, /Antigravity 5h 97% · 周 49%/);
  assert.doesNotMatch(withQuota, /Antigravity Gemini/u);
  const recovered = renderToStaticMarkup(React.createElement(Panel, { ...props, daemonConnected: true, transportNotice: null }));
  assert.doesNotMatch(recovered, /class="daemon-alert"|状态连接数据异常|dashboard-footer|last-update/);
  const degraded = renderToStaticMarkup(React.createElement(Panel, {
    ...props, daemonConnected: true, backendNotice: "本地端口由其他进程占用，正在等待释放",
  }));
  assert.match(degraded, /后台监测异常.*等待释放/);
  assert.doesNotMatch(degraded, /dashboard-footer|last-update/);
  assert.equal(backendNoticeFor("wake-unavailable"), null);
  assert.equal(backendNoticeFor("publisher-unavailable"), null);
  assert.equal(backendNoticeFor("port-occupied") !== null, true);
});

test("runtime feature projection fails closed for media and retries capabilities independently", async t => {
  const calls = [];
  let mode = "unavailable";
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  t.after(() => {
    for (const key of ["window", "isTauri"]) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else delete globalThis[key];
    }
  });
  globalThis.isTauri = true;
  globalThis.window = { __TAURI_INTERNALS__: { invoke } };
  async function invoke(command, args) {
    calls.push({ command, args });
    if (mode === "throw") throw new Error("private failure must not escape");
    return {
      configState: "ready", breakVideoConfigured: true, breakVideoPath: "/synthetic-managed-media/video.mp4", danceEnabled: false,
      customMediaCapability: mode === "ready" ? "available" : "custom_media_unavailable",
      unexpectedRaw: "must not escape",
    };
  }
  const failed = await readRuntimeFeatureConfig();
  assert.equal(failed.customMediaCapability, "custom_media_unavailable");
  assert.equal(failed.breakVideoPath, null);
  assert.equal(failed.breakVideoConfigured, true);
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-managed-media|must not escape/);
  mode = "ready";
  const repaired = await readRuntimeFeatureConfig(true);
  assert.equal(repaired.customMediaCapability, "available");
  assert.equal(repaired.breakVideoPath, "/synthetic-managed-media/video.mp4");
  assert.deepEqual(calls.at(-1), { command: "runtime_feature_config", args: { retryCustomMedia: true } });
  mode = "throw";
  const unknown = await readRuntimeFeatureConfig();
  assert.equal(unknown.customMediaCapability, "custom_media_unavailable");
  assert.equal(unknown.breakVideoPath, null);
  assert.equal(normalizeRuntimeFeatureConfig({ ...repaired, customMediaCapability: "unexpected" }).breakVideoPath, null);
});

test("desktop UI upholds privacy, non-persistence, and quiet-indicator invariants", () => {
  // No browser persistence or OS notification writes.
  assert.doesNotMatch(allDesktopUiSource, /localStorage\.(?:getItem|setItem|removeItem)|sessionStorage|indexedDB/);
  assert.doesNotMatch(allDesktopUiSource, /\bNotification\b|requestPermission\(\)|new\s+Notification\(/);
  assert.doesNotMatch(breakWindowSource, /setInterval/);
  // Break delivery state stays metadata-only (no paths, prompts, or serialized history).
  const deliveryStruct = rustSource.match(/struct ActiveBreakDelivery\s*\{[\s\S]*?\}/u)?.[0] ?? "";
  assert.ok(deliveryStruct.length > 0, "ActiveBreakDelivery struct must exist");
  assert.doesNotMatch(deliveryStruct, /String|Path|serde_json|prompt|content|history/i);
  // Terminal foreground probe stays read-only (no persistence, transcript, or DB reads).
  const jumpRust = readFileSync(new URL("../src-tauri/src/jump.rs", import.meta.url), "utf8");
  assert.doesNotMatch(jumpRust, /database|transcript|sqlite/i);
});

test("accepts only a complete safe-integer break WebView identity", async () => {
  const previousWindow = globalThis.window;
  try {
    globalThis.window = {
      __CODING_LIGHTS_BREAK_IDENTITY__: {
        expectedGeneration: 7,
        windowIncarnation: 11,
      },
    };
    assert.deepEqual(currentBreakWindowIdentity(), {
      expectedGeneration: 7,
      windowIncarnation: 11,
    });

    for (const invalid of [
      null,
      {},
      { expectedGeneration: 0, windowIncarnation: 11 },
      { expectedGeneration: 7.5, windowIncarnation: 11 },
      { expectedGeneration: 7, windowIncarnation: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      globalThis.window = { __CODING_LIGHTS_BREAK_IDENTITY__: invalid };
      assert.equal(currentBreakWindowIdentity(), null);
    }
  } finally {
    if (previousWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = previousWindow;
    }
  }
});

test("readiness requires the listener and config and releases cancelled listeners", async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const listener = Promise.withResolvers();
    const config = Promise.withResolvers();
    const events = [];
    const ready = establishBreakFrontendReady({
      listenForStart: () => listener.promise,
      readRuntimeConfig: () => { events.push("read"); return config.promise; },
      applyRuntimeConfig: value => events.push(value),
      notify: async () => events.push("notify"),
      wait: async () => {},
      signal: controller.signal,
    });
    await Promise.resolve();
    assert.deepEqual(events, []);
    listener.resolve(() => events.push("cleanup"));
    await Promise.resolve();
    assert.deepEqual(events, ["read"]);
    if (cancel) {
      controller.abort();
      assert.deepEqual(events, ["read", "cleanup"]);
    }
    config.resolve("configured");
    const stop = await ready;
    if (cancel) {
      assert.equal(stop, null);
      assert.deepEqual(events, ["read", "cleanup"]);
    } else {
      stop();
      stop();
      assert.deepEqual(events, ["read", "configured", "notify", "cleanup"]);
    }
  }
});

test("readiness retries every five seconds until success or the attempt limit", async () => {
  for (const successAt of [3, Infinity]) {
    let attempts = 0;
    let cleanups = 0;
    const waits = [];
    const ready = establishBreakFrontendReady({
      listenForStart: async () => () => { cleanups++; },
      readRuntimeConfig: async () => ({}),
      applyRuntimeConfig() {},
      notify: async () => {
        if (++attempts < successAt) throw new Error("frontend IPC unavailable");
      },
      wait: async ms => waits.push(ms),
      signal: new AbortController().signal,
    });
    if (successAt === Infinity) {
      await assert.rejects(ready, /frontend IPC unavailable/);
    } else {
      const stop = await ready;
      stop();
      stop();
    }
    assert.equal(attempts, Math.min(successAt, 24));
    assert.deepEqual(waits, Array(attempts - 1).fill(5_000));
    assert.equal(cleanups, 1);
  }
});

test("disposing frontend readiness cancels its pending timer and prevents another call", async () => {
  const controller = new AbortController();
  let notifyCalls = 0;
  let cleanupCalls = 0;
  let timerCallback;
  let clearedTimer = null;
  let waitStarted;
  const waiting = new Promise((resolve) => {
    waitStarted = resolve;
  });

  const handshake = establishBreakFrontendReady({
    listenForStart: async () => {
      return () => {
        cleanupCalls += 1;
      };
    },
    readRuntimeConfig: async () => ({ configState: "ready" }),
    applyRuntimeConfig: () => {},
    notify: async () => {
      notifyCalls += 1;
      throw new Error("frontend IPC unavailable");
    },
    wait: (delayMs, signal) => {
      const pending = waitForBreakFrontendReadyRetry(delayMs, signal, {
        setTimeoutImpl(callback, observedDelayMs) {
          assert.equal(observedDelayMs, 5_000);
          timerCallback = callback;
          waitStarted();
          return 41;
        },
        clearTimeoutImpl(timer) {
          clearedTimer = timer;
        },
      });
      return pending;
    },
    signal: controller.signal,
    maxAttempts: 24,
    retryDelayMs: 5_000,
  });

  await waiting;
  assert.equal(notifyCalls, 1);
  controller.abort();
  assert.equal(await handshake, null);
  assert.equal(clearedTimer, 41);
  assert.equal(cleanupCalls, 1);
  timerCallback();
  await Promise.resolve();
  assert.equal(notifyCalls, 1);
  assert.equal(cleanupCalls, 1);
});



test("Claude branch titles render as text and a missing parent has no fake jump button", () => {
  const task = { row_kind: "session", task_id: "branch", project_id: "copy", agent: "claude-code", platform: "macos", client_surface: "desktop", current_status: "running", current_color: "green" };
  const project = { project_id: "copy", project_name: "Fixture", tasks: [task], current_status: "running", current_color: "green",
    conversation_roots: [{key:"parent",title:"Parent <script>",children:[{key:"child",title:"Branch <img>",task,children:[]}]}] };
  const Row=shallow(true).AgentProjectRow;
  const html=renderToStaticMarkup(React.createElement(Row,{project,onOpen(){}}));
  assert.match(html,/Parent &lt;script&gt;/u);assert.match(html,/Branch &lt;img&gt;/u);
  assert.match(html,/未在监测中/u);assert.equal((html.match(/<button/gu)||[]).length,2);
});

test("a single Antigravity Desktop conversation opens directly with a validated hover title", () => {
  const Row = shallow(true).AgentProjectRow;
  for (const [current_status, current_color] of [["waiting_confirm", "yellow"], ["confirmed", "green"]]) {
    const task = { row_kind: "session", task_id: "example-conversation", project_id: "fixture", agent: "antigravity",
      platform: "macos", client_surface: "desktop", current_status, current_color,
      conversation: { id: "example-conversation", title: "Fixture <title>" } };
    const project = { project_id: "fixture", project_name: "Fixture", tasks: [task], current_status, current_color };
    const [withTree] = arrangeConversations([project]);
    for (const rowProject of [project, withTree]) {
      const opens = [];
      const row = Row({ project: rowProject, onOpen: (...args) => opens.push(args) });
      row.props.children[0].props.onClick();
      assert.deepEqual(opens, [[rowProject, task]]);
      const html = renderToStaticMarkup(row);
      assert.match(html, /title="Fixture · Fixture &lt;title&gt;"/u);
      assert.match(html, /class="agent-project-name">Fixture</u);
      assert.doesNotMatch(html, /aria-expanded|agent-thread-item/u);
    }
    const invalid = { ...project, tasks: [{ ...task, conversation: { title: "Unbound title" } }] };
    const html = renderToStaticMarkup(Row({ project: invalid, onOpen() {} }));
    assert.match(html, /title="Fixture"/u);
    assert.doesNotMatch(html, /Unbound title/u);
  }
});

test("the global light uses the embedded Rust engine snapshot via pure Tauri IPC", () => {
  assert.match(appSource, /invoke<MainWindowView \| null>\("get_main_view"\)/u);
  assert.match(appSource, /invoke<PanelWindowView \| null>\("get_panel_view"\)/u);
  assert.match(appSource, /globalColor: view\.global_color/u);
  assert.doesNotMatch(appSource, /daemonFetch|openDaemonWebSocket|daemon_access_token/u);
  assert.doesNotMatch(appSource, /projectsSignalColor|globalColor \?\?/u);
});

test("an expanded tool group has one dismiss button even with multiple conversation rows", () => {
  const tasks = ["one", "two"].map(task_id => ({
    task_id, row_kind: "session", agent: "codex-desktop", current_status: "running", current_color: "green",
  }));
  const group = {
    agent: "codex-desktop", label: "Codex", current_status: "running", current_color: "green",
    projects: [{ display_id: "fixture", display_name: "Fixture", tasks }],
  };
  const Card = shallow(true).AgentGroupCard;
  const render = extra => renderToStaticMarkup(React.createElement(Card, { group: { ...group, ...extra }, expanded: true }));
  const html = render({});
  assert.equal(html.match(/agent-thread-status/g)?.length, 2);
  assert.equal(html.match(/agent-dismiss-button/g)?.length, 1);
  assert.match(html, /aria-label="忽略 Codex 当前状态"/);
  assert.match(render({ quota_muted: true }), /agent-card-quota-muted/);
  assert.match(render({ quota_phase: "quota_recovered" }), /agent-card-quota-recovered/);
});



test("dual-pool quota badge keeps primary quota visible and appends 3p inline on hover without native tooltip", () => {
  const group = {
    agent: "antigravity",
    label: "Antigravity",
    projects: [],
    current_color: "green",
    current_status: "idle",
    quota: {
      platform: "antigravity",
      status: "normal",
      windows: [
        { key: "3p-weekly", remaining_percent: 0 },
        { key: "gemini-5h", remaining_percent: 98 },
        { key: "gemini-weekly", remaining_percent: 77 },
      ],
    },
  };
  const idleHtml = renderToStaticMarkup(React.createElement(AgentGroupCard, { group, expanded: false }));
  assert.match(idleHtml, /<span class="quota-remaining">5h 98% · 周 77%<\/span>/u);
  assert.match(idleHtml, /class="quota-secondary-dot exhausted" aria-label="第三方模型额度已用尽"/u);
  assert.doesNotMatch(idleHtml, /quota-secondary-inline/u);
  assert.doesNotMatch(idleHtml, /agent-quota-badge[^"]*?" title=/u);

  const hoverHtml = renderToStaticMarkup(
    React.createElement(shallow(true).AgentGroupCard, { group, expanded: false }),
  );
  assert.match(hoverHtml, /<span class="quota-remaining">5h 98% · 周 77%<\/span>/u);
  assert.match(hoverHtml, /class="quota-secondary-dot exhausted"/u);
  assert.match(hoverHtml, /<span class="quota-secondary-inline exhausted">3p 周 0%<\/span>/u);
  assert.doesNotMatch(hoverHtml, /agent-quota-badge[^"]*?" title=/u);
});

test("setup status failure fails closed without connecting daemon and setup window separates config readiness from service health", t => {
  t.after(() => applyLanguage("system", "zh"));
  // App.tsx must fail closed when get_setup_status or setup-status-changed listener fails,
  // and must key transport lifecycle on enabled host policy (not only a ready boolean).
  const setupEffectMatch = appSource.match(/invoke<SetupStatus>\("get_setup_status"\)[\s\S]*?setup-status-changed[\s\S]*?\}, \[\]\);/u);
  assert.ok(setupEffectMatch, "setup status sync effect must exist in App.tsx");
  assert.doesNotMatch(setupEffectMatch[0], /setSetupSessionKey\(".*"\)/u);
  assert.match(setupEffectMatch[0], /setSetupSessionKey\(null\)/u, "IPC failure must keep daemon disconnected");
  assert.match(appSource, /import\s*\{[^}]*\bsetupSessionKeyFor\b[^}]*\}\s*from\s*"\.\/setup-connections"/u);
  assert.doesNotMatch(appSource, /function setupSessionKeyFor\b/u, "App.tsx must reuse shared setupSessionKeyFor");
  assert.match(breakWindowSource, /import\s*\{[^}]*\bsetupSessionKeyFor\b[^}]*\}\s*from\s*"\.\.\/setup-connections"/u);
  assert.doesNotMatch(breakWindowSource, /const toContextKey\b/u, "BreakWindow.tsx must reuse shared setupSessionKeyFor");

  // BreakWindow must subscribe to setup/backend status (re-querying backend_status on unit event),
  // use pure least-privilege `get_break_view` IPC (ZERO daemon tokens / HTTP / project lists),
  // and fail closed when setup is blocked or port is occupied.
  assert.match(breakWindowSource, /setup-status-changed[\s\S]*?listen\("backend-status-changed",\s*\(\)\s*=>[\s\S]*?syncBackendStatus\(\)/u);
  assert.match(breakWindowSource, /invoke<string>\("backend_status"\)/u);
  assert.match(breakWindowSource, /setupContextKey === "blocked" \|\| portOccupied[\s\S]*?invoke<BreakWindowView \| null>\("get_break_view"\)/u);
  assert.doesNotMatch(breakWindowSource, /daemonFetch|daemon_access_token|resetDaemonAccessToken|readDesktopProjects/u);

  // Rust must enforce pure Tauri IPC window isolation, fail closed on setup_is_ready,
  // remove daemon_access_token from WebView IPC, observe NSWorkspaceDidWakeNotification,
  // hide setup on tray Hide, and strip localhost daemon URLs from desktop CSP.
  // Extract exact function bodies so a guard deleted from one function can never match a later one.
  const rustFnBody = (source, name) => {
    const match = new RegExp(`\\bfn\\s+${name}\\b[^{]*\\{`, "u").exec(source);
    assert.ok(match, `expected Rust function ${name}`);
    let depth = 1;
    let index = match.index + match[0].length;
    while (index < source.length && depth > 0) {
      const ch = source[index];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      index += 1;
    }
    assert.equal(depth, 0, `unbalanced braces while extracting Rust function ${name}`);
    return source.slice(match.index, index);
  };
  assert.doesNotMatch(rustSource, /daemon_access_token/u, "WebViews must never be able to request daemon_access_token");
  assert.match(rustFnBody(rustSource, "get_main_view"), /window\.label\(\) != SIGNAL_LABEL/u);
  assert.match(rustFnBody(rustSource, "get_panel_view"), /window\.label\(\) != PANEL_LABEL/u);
  assert.match(rustFnBody(rustSource, "get_setup_view"), /window\.label\(\) != SETUP_LABEL/u);
  assert.match(rustFnBody(rustSource, "get_break_view"), /window\.label\(\) != BREAK_LABEL/u);
  assert.match(rustFnBody(rustSource, "get_redacted_diagnostics"), /window\.label\(\) != SETUP_LABEL/u);
  assert.match(rustFnBody(rustSource, "sync_system_wake_observer"), /NSWorkspaceDidWakeNotification/u);
  assert.match(rustFnBody(rustSource, "sync_system_wake_observer"), /removeObserver/u);
  assert.match(rustFnBody(rustSource, "setup_is_ready"), /\.unwrap_or\(false\)/u);
  assert.match(rustSource, /"hide"\s*=>[\s\S]*?hide_setup_window_for_app\(&app\)/u);
  assert.match(rustFnBody(rustSource, "start_island_visibility_fallback"), /if !setup_is_ready\(&app\)/u);
  assert.match(rustFnBody(rustSource, "sync_monitored_app_lifecycle_observer"), /removeObserver/u);

  for (const confName of ["../src-tauri/tauri.conf.json", "../src-tauri/tauri.official.conf.json"]) {
    const conf = JSON.parse(readFileSync(new URL(confName, import.meta.url), "utf8"));
    const csp = conf.app?.security?.csp ?? "";
    assert.doesNotMatch(csp, /127\.0\.0\.1:(8765|18765)|localhost:(8765|18765)/u, `${confName} CSP must not allow loopback daemon HTTP/WS`);
  }

  // SetupWindow must show a real error alert & re-check when config is ready but backend errored,
  // hide troubleshooting copy when healthy, surface it on faults, and never blame healthy hosts when one host degrades.
  const setupModule = {};
  const loadSetup = new Function("exports", "require", ts.transpileModule(setupWindowSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText);
  const requireFromSetupSubdir = createRequire(new URL("./components/setup/HostDeck.tsx", import.meta.url));
  const loadSetupSubmodule = (subPath) => {
    const tsxUrl = new URL(`./components/${subPath.slice(2)}.tsx`, import.meta.url);
    if (existsSync(tsxUrl)) {
      const mod = {};
      const fn = new Function("exports", "require", ts.transpileModule(readFileSync(tsxUrl, "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
      }).outputText);
      fn(mod, (dep) => {
        if (dep === "react") return React;
        return requireFromSetupSubdir(dep.startsWith(".") && !dep.endsWith(".ts") ? `${dep}.ts` : dep);
      });
      return mod;
    }
    return requirePanel(subPath.endsWith(".ts") ? subPath : `${subPath}.ts`);
  };

  loadSetup(setupModule, name => {
    if (name === "react") return React;
    if (name === "@tauri-apps/api/core") return { invoke: async () => {}, isTauri: () => false };
    if (name === "@tauri-apps/api/event") return { listen: async () => () => {} };
    if (name === "./DashboardPanel") return panelComponents();
    if (name === "./LanguagePicker") {
      return componentModule(readFileSync(new URL("./components/LanguagePicker.tsx", import.meta.url), "utf8"));
    }
    if (name.startsWith("./setup/")) return loadSetupSubmodule(name);
    return requirePanel(name.startsWith(".") && !name.endsWith(".ts") ? name + ".ts" : name);
  });

  const { SetupWindow } = setupModule;
  const readyStatus = {
    state: "ready",
    enabled_hosts: ["codex"],
    bundled_app: true,
    detail: null,
  };

  try {
    applyLanguage("zh", "zh-CN");
    const degradedHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: readyStatus,
      initialBackendStatus: "runtime-unavailable",
    }));
    assert.match(degradedHtml, /后台服务异常/u);
    assert.match(degradedHtml, /setup-bulb-red is-on/u);
    assert.match(degradedHtml, /role="alert"/u);
    assert.match(degradedHtml, /重新检查/u);

    const healthyHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: readyStatus,
      initialBackendStatus: "",
    }));
    assert.match(healthyHtml, />已连接</u);
    assert.doesNotMatch(healthyHtml, /setup-bulb-green is-on/u, "config readiness alone must never light green");
    assert.doesNotMatch(healthyHtml, /所有已授权监测链路正常工作中/u);
    assert.match(healthyHtml, /重新检查/u);

    // Verified live engine signal MAY light green honestly and show per-host active counts.
    const liveGreenHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: { ...readyStatus, enabled_hosts: ["claude", "codex"] },
      initialBackendStatus: "",
      initialLiveSignal: {
        connected: true,
        monitoringIncomplete: false,
        monitoringReady: true,
        monitoringIssues: [],
        globalColor: "green",
        hosts: {
          claude: { observed: true, activeCount: 1, attentionCount: 0, color: "green", degraded: false },
          codex: { observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
        },
      },
    }));
    assert.match(liveGreenHtml, /setup-bulb-green is-on/u);
    assert.match(liveGreenHtml, /1 个对话进行中/u);
    assert.match(liveGreenHtml, /已连接 · 等待对话/u);
    assert.match(liveGreenHtml, /复制排查信息/u);

    // Degraded live engine signal flips badge red, surfaces an alert, and ONLY marks the degraded host
    // ("codex") as sync issue while healthy "claude" stays honest green (no cross-host false blame)!
    const liveIncompleteHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: { ...readyStatus, enabled_hosts: ["claude", "codex"] },
      initialBackendStatus: "",
      initialLiveSignal: {
        connected: true,
        monitoringIncomplete: true,
        monitoringReady: false,
        monitoringIssues: [
          { code: "collector_error", source: { kind: "host_poll", lane: "codex" }, failure: { stage: "process", cause: "failed" } },
        ],
        globalColor: "red",
        hosts: {
          claude: { observed: true, activeCount: 0, attentionCount: 0, color: "green", degraded: false },
          codex: { observed: true, activeCount: 0, attentionCount: 0, color: "red", degraded: true },
        },
      },
    }));
    assert.match(liveIncompleteHtml, /setup-bulb-red is-on/u);
    assert.match(liveIncompleteHtml, /role="alert"/u);
    assert.match(liveIncompleteHtml, /在线空闲/u, "healthy claude host must not be false-blamed when codex degrades");
    assert.match(liveIncompleteHtml, /同步异常/u, "degraded codex host must show sync issue");
    assert.match(liveIncompleteHtml, /复制排查信息/u, "degraded state must surface troubleshooting info copy button");
    assert.doesNotMatch(liveIncompleteHtml, /setup-bulb-green is-on/u);

    // needs_setup exposes Connect actions for Claude Code & Codex and uninstall cleanup.
    const needsSetupHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: {
        ...readyStatus,
        state: "needs_setup",
        enabled_hosts: [],
      },
      initialBackendStatus: "",
    }));
    assert.match(needsSetupHtml, /连接 Claude Code/u);
    assert.match(needsSetupHtml, /连接 Codex/u);
    assert.match(needsSetupHtml, /卸载清理/u);

    // running_from_dmg must stay strictly read-only with no connection or cleanup controls.
    const dmgHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: {
        ...readyStatus,
        state: "running_from_dmg",
        enabled_hosts: [],
      },
      initialBackendStatus: "",
    }));
    assert.match(dmgHtml, /拖入「应用程序」文件夹/u);
    assert.doesNotMatch(dmgHtml, /连接 Claude Code|连接 Codex|卸载清理/u);

    // corrupt_config surfaces localized reason without false extra notices.
    const corruptHtml = renderToStaticMarkup(React.createElement(SetupWindow, {
      initialStatus: {
        ...readyStatus,
        state: "corrupt_config",
        enabled_hosts: [],
        detail: "bundled application runtime is missing",
      },
      initialBackendStatus: "config-corrupt",
    }));
    assert.doesNotMatch(corruptHtml, /检测到之前的连接记录/u);
    assert.match(corruptHtml, /连接设置需要修复/u);
    assert.match(corruptHtml, /应用内置运行组件不完整/u);
  } finally {
    applyLanguage("system", "zh-CN");
  }

  // SetupWindow must use the preview -> confirm IPC contract, bind backendStatus to the
  // active setup session before probing the daemon, clear single-use tokens on failure,
  // and avoid background polling across the entire setup UI (including split submodules).
  assert.match(setupWindowSource, /previewConnection\(/u);
  assert.match(setupWindowSource, /applyConnection\(/u);
  assert.match(setupWindowSource, /prepareUninstall\(/u);
  assert.doesNotMatch(setupUiSource, /chooseProjectRoots\(/u);
  assert.match(setupWindowSource, /activeBackendStatus === null/u);
  assert.match(setupWindowSource, /confirmation_token: null/u);
  assert.doesNotMatch(setupUiSource, /setInterval\(/u);
});
