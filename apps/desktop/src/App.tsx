import { useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { PointerEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  DesktopTask,
  MainWindowView,
  MonitoringIssue,
  PanelWindowView,
  PlatformQuota,
  ProjectSnapshot,
  SignalColor,
  SnapshotVersion,
  ToolDescriptor,
  ToolGroupState,
} from "./generated/protocol";
import {
  createEngineViewSubscription,
  deriveMainWindowLightState,
  effectiveMainWindowIssueNotice,
  formatMainRailLabel,
  hasRedMonitoringIssue,
  monitoringIssuesNotice,
  summarizeMainWindowView,
} from "./engine-ipc";
import type { EngineViewSubscription } from "./engine-ipc";
import { openSession } from "./open-session";
import type { OpenSessionResult } from "./open-session";
import {
  nextRedBlinkExpiryMs,
  observedRedIssues,
  redShouldBlink,
} from "./running-status";
import {
  buildAgentGroups,
  selectBackgroundQuotas,
} from "./desktop-projection";
import type { AgentProject } from "./desktop-projection";
import { notifyFrontendReady } from "./break-config";
import { SignalTower } from "./components/SignalTower";
import { BreakTimes } from "./components/BreakTimes";
import { languageSnapshot, subscribeLanguage, t } from "./language";
import { backendNoticeFor, DashboardPanel } from "./components/DashboardPanel";
import { BreakWindow } from "./components/BreakWindow";
import { SetupWindow } from "./components/SetupWindow";
import type { SetupStatus } from "./components/SetupWindow";
import { getUpdateStatus, setupSessionKeyFor } from "./setup-connections";
import type { UpdateStatus } from "./setup-connections";

export {
  waitForBreakFrontendReadyRetry,
  establishBreakFrontendReady,
  currentBreakWindowIdentity,
  normalizeRuntimeFeatureConfig,
} from "./break-config";
export { AgentProjectRow } from "./components/DashboardPanel";

const COMPLETION_PULSE_MS = 2100;
const COMPLETION_NOTICE_MS = 5 * 60_000;
type WindowRole = "browser" | "signal" | "panel" | "break" | "setup";

function roleFromWindowLabel(label: string | undefined): WindowRole | null {
  if (label === "break") return "break";
  if (label === "setup") return "setup";
  if (label === "panel") return "panel";
  if (label === "main") return "signal";
  return null;
}

function roleFromWindowQuery(): WindowRole | null {
  const query = new URLSearchParams(window.location.search);
  const value = query.get("codingLightsWindow") ?? query.get("window");
  if (value === "break") return "break";
  if (value === "setup") return "setup";
  if (value === "panel") return "panel";
  if (value === "main" || value === "signal") return "signal";
  return null;
}

function resolveWindowRole(): WindowRole {
  try {
    const role = roleFromWindowLabel(getCurrentWindow().label);
    if (role) return role;
  } catch {
    // Fall through to the explicit URL marker used by Tauri windows.
  }

  const role = roleFromWindowLabel(document.documentElement.dataset.window) ?? roleFromWindowQuery();
  return role ?? "browser";
}

function updatePanelVisibility(expanded: boolean) {
  return invoke("set_panel_expanded", { expanded });
}

function requestIslandDrag() {
  return invoke("start_island_drag").catch(() => {});
}

function useDesktopSetupAndService() {
  const [setupSessionKey, setSetupSessionKey] = useState<string | null>(() => (isTauri() ? null : "browser"));
  const [serviceNotice, setServiceNotice] = useState<string | null>(null);
  const [backendReadyBump, setBackendReadyBump] = useState(0);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let sequence = 0;
    const syncSetup = async () => {
      const request = ++sequence;
      try {
        const status = await invoke<SetupStatus>("get_setup_status");
        if (active && sequence === request) setSetupSessionKey(setupSessionKeyFor(status));
      } catch {
        if (active && sequence === request) setSetupSessionKey(null);
      }
    };
    const subscription = listen<SetupStatus>("setup-status-changed", (event) => {
      if (active && event.payload) {
        sequence += 1;
        setSetupSessionKey(setupSessionKeyFor(event.payload));
      }
    });
    void subscription
      .then(() => {
        if (active) void syncSetup();
      })
      .catch(() => {
        if (active) setSetupSessionKey(null);
      });
    return () => {
      active = false;
      void subscription.then((stop) => stop()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      try {
        const status = await invoke<string>("backend_status");
        if (active && sequence === request) setServiceNotice(status);
      } catch {
        if (active && sequence === request) setServiceNotice("unreadable");
      }
    };
    const subscription = listen("backend-status-changed", () => {
      void refresh();
      if (active) setBackendReadyBump((count) => count + 1);
    });
    void refresh();
    void subscription.then(() => { if (active) void refresh(); }).catch(() => {});
    return () => { active = false; void subscription.then((stop) => stop()).catch(() => {}); };
  }, []);

  const setupReady = setupSessionKey !== null && serviceNotice !== "port-occupied";
  return { setupSessionKey, serviceNotice, setupReady, backendReadyBump };
}

export function App() {
  const { language } = useSyncExternalStore(subscribeLanguage, languageSnapshot);
  const windowRole = useMemo(resolveWindowRole, []);
  if (windowRole === "break") {
    return <BreakWindow />;
  }
  if (windowRole === "setup") {
    return <SetupWindow />;
  }
  if (windowRole === "signal") {
    return <SignalWindowApp language={language} />;
  }
  return <PanelDesktopApp windowRole={windowRole} language={language} />;
}

/**
 * Least-privilege `main` traffic-light window:
 * Pulls ONLY `MainWindowView` over Tauri IPC — never receives project paths, titles, or session IDs.
 */
function SignalWindowApp({
  language,
}: {
  language: ReturnType<typeof languageSnapshot>["language"];
}) {
  const { setupSessionKey, serviceNotice, setupReady, backendReadyBump } = useDesktopSetupAndService();
  const [view, setView] = useState<MainWindowView | null>(null);
  const [revalidating, setRevalidating] = useState(false);
  const [lastRedIssues, setLastRedIssues] = useState<readonly MonitoringIssue[] | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const [completionRecent, setCompletionRecent] = useState(false);
  const [completionPulse, setCompletionPulse] = useState(false);
  const [redFirstSeen, setRedFirstSeen] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [redClockNow, setRedClockNow] = useState(() => Date.now());
  const subRef = useRef<EngineViewSubscription | null>(null);
  const completionPulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completionNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void notifyFrontendReady().catch(() => {});
  }, []);

  // Payloadless completion pulse — `main` window NEVER receives project names or IDs!
  const triggerCompletionPulse = useCallback(() => {
    setCompletionPulse(true);
    setCompletionRecent(true);
    if (completionNoticeTimer.current) clearTimeout(completionNoticeTimer.current);
    completionNoticeTimer.current = setTimeout(() => {
      setCompletionRecent(false);
      completionNoticeTimer.current = null;
    }, COMPLETION_NOTICE_MS);
    if (completionPulseTimer.current) clearTimeout(completionPulseTimer.current);
    completionPulseTimer.current = setTimeout(() => {
      setCompletionPulse(false);
      completionPulseTimer.current = null;
    }, COMPLETION_PULSE_MS);
  }, []);

  useEffect(() => {
    subRef.current?.dispose();
    subRef.current = null;
    if (!setupReady || !setupSessionKey) {
      setView(null);
      setRevalidating(false);
      setLastRedIssues(null);
      setCompletionRecent(false);
      setCompletionPulse(false);
      return;
    }

    let active = true;
    let stopCompleted: (() => void) | undefined;
    void listen("task-completed", () => {
      if (active) {
        triggerCompletionPulse();
      }
    })
      .then((stop) => {
        if (active) stopCompleted = stop;
        else stop();
      })
      .catch(() => {});

    const sub = createEngineViewSubscription<MainWindowView>({
      listenVersion: (handler) =>
        listen<SnapshotVersion>("engine-snapshot-version", (event) => {
          if (event.payload) handler(event.payload);
        }),
      pull: () => invoke<MainWindowView | null>("get_main_view"),
      onView: (next) => {
        if (!active) return;
        setView(next);
        setRevalidating(false);
        setLastRedIssues(
          hasRedMonitoringIssue(next.monitoring_issues) ? next.monitoring_issues : null,
        );
      },
      onInvalidate: () => {
        if (!active) return;
        // Preserve sticky `lastRedIssues` while revalidating so an active core monitoring
        // failure never vanishes into neutral "Syncing…" until the fresh snapshot proves recovery.
        setView(null);
        setRevalidating(true);
      },
      onOffline: () => {
        if (!active) return;
        setView(null);
        setRevalidating(false);
        setLastRedIssues(null);
      },
    });
    subRef.current = sub;

    return () => {
      active = false;
      sub.dispose();
      if (subRef.current === sub) subRef.current = null;
      stopCompleted?.();
      if (completionPulseTimer.current) {
        clearTimeout(completionPulseTimer.current);
        completionPulseTimer.current = null;
      }
      if (completionNoticeTimer.current) {
        clearTimeout(completionNoticeTimer.current);
        completionNoticeTimer.current = null;
      }
    };
  }, [setupReady, setupSessionKey, triggerCompletionPulse]);

  useEffect(() => {
    if (setupReady && backendReadyBump > 0) {
      subRef.current?.refresh();
    }
  }, [backendReadyBump, setupReady]);

  const toggleExpand = useCallback(async () => {
    const next = !isExpanded;
    try {
      await updatePanelVisibility(next);
      setIsExpanded(next);
    } catch {
      // Native window rollback already restores consistent state.
    }
  }, [isExpanded]);

  const startDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.type === "pointerdown" && event.button !== 0) return;
    if (event.type !== "pointerdown" && (event.buttons & 1) !== 1) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      !target.closest(".traffic-drag-handle") &&
      target.closest("button, a, input, textarea, select")
    ) {
      return;
    }
    requestIslandDrag();
  }, []);

  const exitApp = useCallback(() => {
    void invoke("exit_app").catch(() => {});
  }, []);

  const issueNotice = effectiveMainWindowIssueNotice(view, revalidating, lastRedIssues);
  const backendNotice = backendNoticeFor(serviceNotice) ?? issueNotice;

  const activeCompletionNotice = completionRecent && (view?.completed_count ?? 0) > 0
    ? t("有新回复待查看", "New reply ready to review")
    : null;

  const collapsedSummary = useMemo(
    () => summarizeMainWindowView(view, backendNotice, activeCompletionNotice, revalidating),
    [view, backendNotice, activeCompletionNotice, revalidating, language],
  );

  const {
    connected,
    serviceHealthy,
    activeColors,
    currentRedIssueKeys,
    activeColor,
    shouldBlinkSignal,
  } = useMemo(
    () => deriveMainWindowLightState(view, backendNotice, revalidating),
    [view, backendNotice, revalidating],
  );

  useEffect(() => {
    const nowMs = Date.now();
    setRedFirstSeen((previous) => observedRedIssues(previous, currentRedIssueKeys, nowMs));
    setRedClockNow(nowMs);
  }, [currentRedIssueKeys]);

  useEffect(() => {
    const delayMs = nextRedBlinkExpiryMs(redFirstSeen, currentRedIssueKeys, redClockNow);
    if (delayMs === null) return;
    const timer = window.setTimeout(() => setRedClockNow(Date.now()), delayMs);
    return () => window.clearTimeout(timer);
  }, [redFirstSeen, currentRedIssueKeys, redClockNow]);

  const redBlinkActive = redShouldBlink(redFirstSeen, currentRedIssueKeys, redClockNow);
  const animationClass = activeColor === "green" || !shouldBlinkSignal
    ? "signal-steady"
    : activeColor === "yellow"
      ? "signal-blink"
      : redBlinkActive
        ? "signal-blink-fast"
        : "signal-steady";

  const compactAgents = formatMainRailLabel(view, collapsedSummary.label, serviceHealthy);

  useEffect(() => {
    if (!completionRecent) return;
    if (!connected || (view?.completed_count ?? 0) === 0) {
      setCompletionRecent(false);
    }
  }, [completionRecent, connected, view]);

  return (
    <main className={`signal-window-shell ${animationClass}`}>
      <SignalTower
        activeColors={activeColors}
        redBlinkActive={redBlinkActive}
        completionPulse={completionPulse}
        collapsedSummary={collapsedSummary}
        railRecoveredBlue={Boolean(serviceHealthy && view?.rail_recovered_blue)}
        compactAgents={compactAgents}
        compactStatusTitle={collapsedSummary.title}
        compactAttentionCount={serviceHealthy ? (view?.attention_project_count ?? 0) : 0}
        compact
        panelExpanded={isExpanded}
        onTogglePanel={toggleExpand}
        onExitApp={exitApp}
        onStartDrag={startDrag}
      />
    </main>
  );
}

interface PanelState {
  projects: ProjectSnapshot[];
  quotas: PlatformQuota[];
  toolStates: ToolGroupState[];
  tools: ToolDescriptor[];
  globalColor: SignalColor;
  monitoringIssues: MonitoringIssue[];
}

const EMPTY_PANEL: PanelState = {
  projects: [],
  quotas: [],
  toolStates: [],
  tools: [],
  globalColor: "green",
  monitoringIssues: [],
};

function fromPanelView(view: PanelWindowView): PanelState {
  return {
    tools: view.tools,
    projects: view.projects,
    quotas: view.quotas,
    toolStates: view.tool_states ?? [],
    globalColor: view.global_color,
    monitoringIssues: view.monitoring_issues ?? [],
  };
}

/**
 * Expanded `panel` (and browser dev preview) window:
 * Pulls `PanelWindowView` over Tauri IPC, dispatches single-intent `open_session(opaque_jump_handle)`
 * and `agent_group_action` directly to Rust — zero daemon HTTP/WebSocket or token exposure!
 */
function PanelDesktopApp({
  windowRole,
  language,
}: {
  windowRole: "panel" | "browser";
  language: ReturnType<typeof languageSnapshot>["language"];
}) {
  const { setupSessionKey, serviceNotice, setupReady, backendReadyBump } = useDesktopSetupAndService();
  const [panel, setPanel] = useState<PanelState>(EMPTY_PANEL);
  const { projects, quotas, toolStates, tools, globalColor, monitoringIssues } = panel;
  const [engineConnected, setEngineConnected] = useState(false);
  const [revalidating, setRevalidating] = useState(false);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [isExpanded, setIsExpanded] = useState(() => windowRole === "browser");
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  const [collapsedAgents, setCollapsedAgents] = useState<Set<string>>(new Set());
  const subRef = useRef<EngineViewSubscription | null>(null);
  const sessionGenerationRef = useRef(0);
  const jumpInFlightRef = useRef(false);

  useEffect(() => {
    setJumpNotice(null);
  }, [language]);

  useEffect(() => {
    if (windowRole !== "browser") {
      void notifyFrontendReady().catch(() => {});
    }
  }, [windowRole]);

  useEffect(() => {
    subRef.current?.dispose();
    subRef.current = null;
    sessionGenerationRef.current += 1;

    if (!isTauri() || !setupReady || !setupSessionKey) {
      setPanel(EMPTY_PANEL);
      setEngineConnected(false);
      setRevalidating(false);
      setJumpNotice(null);
      setCollapsedAgents(new Set());
      return;
    }

    let active = true;
    const sub = createEngineViewSubscription<PanelWindowView>({
      listenVersion: (handler) =>
        listen<SnapshotVersion>("engine-snapshot-version", (event) => {
          if (event.payload) handler(event.payload);
        }),
      pull: () => invoke<PanelWindowView | null>("get_panel_view"),
      onView: (view) => {
        if (!active) return;
        setPanel(fromPanelView(view));
        setRevalidating(false);
        setEngineConnected(true);
      },
      onInvalidate: () => {
        if (!active) return;
        setPanel(EMPTY_PANEL);
        setRevalidating(true);
      },
      onOffline: () => {
        if (!active) return;
        setPanel(EMPTY_PANEL);
        setRevalidating(false);
        setEngineConnected(false);
      },
    });
    subRef.current = sub;

    return () => {
      active = false;
      sub.dispose();
      if (subRef.current === sub) subRef.current = null;
    };
  }, [setupReady, setupSessionKey]);

  useEffect(() => {
    if (setupReady && backendReadyBump > 0) {
      subRef.current?.refresh();
    }
  }, [backendReadyBump, setupReady]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let stopUpdate: (() => void) | undefined;
    const apply = (status: unknown) => {
      if (!active || !status || typeof status !== "object") return;
      const candidate = status as Partial<UpdateStatus>;
      setUpdateVersion(
        candidate.update_available === true && typeof candidate.latest_version === "string"
          ? candidate.latest_version
          : null,
      );
    };
    void getUpdateStatus(invoke).then(apply).catch(() => {});
    void listen<UpdateStatus>("update-status-changed", (event) => {
      if (event.payload) apply(event.payload);
    })
      .then((stop) => {
        if (active) stopUpdate = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      active = false;
      stopUpdate?.();
    };
  }, []);

  const refreshView = useCallback(() => {
    subRef.current?.refresh();
  }, []);

  const toggleExpand = useCallback(async () => {
    const next = !isExpanded;
    if (windowRole === "browser") {
      setIsExpanded(next);
      return;
    }
    try {
      await updatePanelVisibility(next);
      setIsExpanded(next);
    } catch {
      setJumpNotice(next ? t("详情面板暂时无法打开", "Couldn’t open the panel") : t("详情面板暂时无法收起", "Couldn’t close the panel"));
    }
  }, [isExpanded, windowRole]);

  const toggleAgent = useCallback((agent: string) => {
    setCollapsedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(agent)) next.delete(agent);
      else next.add(agent);
      return next;
    });
  }, []);

  const openProjectSession = useCallback((project: AgentProject, selectedTask?: DesktopTask) => {
    const generation = sessionGenerationRef.current;
    return openSession(project, selectedTask, {
      windowRole,
      jumpInFlightRef,
      setJumpNotice,
      invoke: (command, args) => invoke<OpenSessionResult>(command, args),
      pullPanelView: windowRole === "panel" ? () => invoke<PanelWindowView | null>("get_panel_view") : undefined,
      refreshView,
      isSessionCurrent: () => sessionGenerationRef.current === generation,
    });
  }, [refreshView, windowRole]);

  const exitApp = useCallback(() => {
    if (windowRole === "browser") {
      setJumpNotice(t("浏览器预览不控制桌面进程", "Preview can’t control desktop apps"));
      return;
    }
    void invoke("exit_app").catch(() => {
      setJumpNotice(t("退出命令不可用", "Couldn’t quit the app"));
    });
  }, [windowRole]);

  const postAgentGroupAction = useCallback(async (agent: string, action: "dismiss" | "ack_recovery") => {
    if (windowRole === "browser") {
      setPanel((prev) => {
        const next = prev.toolStates.filter((entry) => entry.agent !== agent);
        if (action === "dismiss") next.push({ agent, dismissed: true });
        return { ...prev, toolStates: next };
      });
      return;
    }
    const generation = sessionGenerationRef.current;
    try {
      await invoke<boolean>("agent_group_action", { agent, action });
      if (sessionGenerationRef.current === generation) {
        refreshView();
      }
    } catch {
      if (sessionGenerationRef.current !== generation) return;
      setJumpNotice(
        action === "dismiss"
          ? t("暂时无法隐藏该工具组", "Couldn’t hide this group")
          : t("暂时无法更新恢复提醒", "Couldn’t update the quota alert"),
      );
    }
  }, [refreshView, windowRole]);

  const dismissAgentGroup = useCallback((agent: string) => {
    void postAgentGroupAction(agent, "dismiss");
  }, [postAgentGroupAction]);

  const ackAgentGroupRecovery = useCallback((agent: string) => {
    void postAgentGroupAction(agent, "ack_recovery");
  }, [postAgentGroupAction]);

  useEffect(() => {
    if (!jumpNotice || jumpInFlightRef.current) return;
    const timer = setTimeout(() => setJumpNotice(null), 2400);
    return () => clearTimeout(timer);
  }, [jumpNotice]);

  const backendNotice = backendNoticeFor(serviceNotice)
    ?? (hasRedMonitoringIssue(monitoringIssues) ? monitoringIssuesNotice(monitoringIssues, tools) : null);

  const visibleAgentGroups = useMemo(
    () => buildAgentGroups(projects, quotas, toolStates, tools),
    [projects, quotas, toolStates, tools, language],
  );
  const backgroundQuotas = useMemo(() => selectBackgroundQuotas(quotas, visibleAgentGroups), [quotas, visibleAgentGroups]);
  const activeColor: SignalColor = backendNotice || !engineConnected ? "red" : globalColor;

  const openSetupWindow = () => {
    if (!isTauri()) return;
    void invoke("open_setup_window").catch(() => {});
  };

  if (windowRole === "panel") {
    return (
      <main className="panel-window-shell">
        <DashboardPanel
          breakControls={<BreakTimes />}
          tools={tools}
          activeColor={activeColor}
          daemonConnected={engineConnected}
          syncing={revalidating}
          visibleAgentGroups={visibleAgentGroups}
          backgroundQuotas={backgroundQuotas}
          toolStates={toolStates}
          collapsedAgents={collapsedAgents}
          transportNotice={null}
          backendNotice={backendNotice}
          jumpNotice={jumpNotice}
          updateVersion={updateVersion}
          onOpenSetup={openSetupWindow}
          onFetchProjects={refreshView}
          onExitApp={exitApp}
          onToggleAgent={toggleAgent}
          onDismissAgent={dismissAgentGroup}
          onAckRecovery={ackAgentGroupRecovery}
          onOpenProject={openProjectSession}
        />
      </main>
    );
  }

  const previewSummary = backendNotice
    ? { color: "red" as const, label: t("监测异常", "Offline"), title: backendNotice }
    : {
        color: "red" as const,
        label: t("未连接", "Offline"),
        title: t("浏览器预览未连接桌面引擎，运行 ./run demo 可体验交互演示", "Browser preview is offline. Run ./run demo for the interactive simulation."),
      };

  return (
    <main className={`app-shell signal-steady${isExpanded ? "" : " app-shell-compact"}`}>
      <SignalTower
        activeColors={new Set<SignalColor>(["red"])}
        redBlinkActive={false}
        completionPulse={false}
        collapsedSummary={previewSummary}
        railRecoveredBlue={false}
        compactAgents={previewSummary.label}
        compactStatusTitle={previewSummary.title}
        compactAttentionCount={0}
        compact={!isExpanded}
        panelExpanded={isExpanded}
        onTogglePanel={toggleExpand}
        onExitApp={exitApp}
      />

      {isExpanded && (
        <DashboardPanel
          breakControls={<BreakTimes />}
          tools={tools}
          activeColor={activeColor}
          daemonConnected={engineConnected}
          syncing={revalidating}
          visibleAgentGroups={visibleAgentGroups}
          backgroundQuotas={backgroundQuotas}
          toolStates={toolStates}
          collapsedAgents={collapsedAgents}
          transportNotice={null}
          backendNotice={backendNotice}
          jumpNotice={jumpNotice}
          updateVersion={updateVersion}
          onOpenSetup={openSetupWindow}
          onFetchProjects={refreshView}
          onExitApp={exitApp}
          onToggleAgent={toggleAgent}
          onDismissAgent={dismissAgentGroup}
          onAckRecovery={ackAgentGroupRecovery}
          onOpenProject={openProjectSession}
        />
      )}
    </main>
  );
}
