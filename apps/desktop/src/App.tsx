import { useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { PointerEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  DesktopProjectsResponse,
  MonitoringReason,
  ToolDescriptor,
  PostEventPayload,
  Project,
  PlatformQuota,
  SignalColor,
  Task,
  ToolGroupAgent,
  ToolGroupState,
} from "@coding-lights/shared";
import { hasForegroundCandidate, projectSignals, visibleBulbColors, viewedReply } from "@coding-lights/shared";
import {
  readDesktopProjects,
  classifyWebSocketHealthMessage,
  createDaemonTransportAuthority,
  monitoringIncompleteNotice,
} from "./daemon-health";
import type { DaemonTransportAuthority, ProjectsHealthResult } from "./daemon-health";
import {
  compactAgentSummary,
  compactAttentionProjectCount,
  compactRailLabel,
  isProviderPresenceOnlyProject,
} from "./agent-group-visibility";
import { buildViewedTaskAcknowledgement } from "./jump-acknowledgement";
import { openSession } from "./open-session";
import {
  redIssueKeys,
  observedRedIssues,
  redShouldBlink,
  nextRedBlinkExpiryMs,
} from "./running-status";
import {
  bindDaemonWebSocket,
  createCoalescedRequestCoordinator,
  createWebSocketReconnectBackoff,
  createSnapshotRecovery,
  daemonFetch,
  openDaemonWebSocket,
  recoverDaemonTransport,
  resetDaemonAccessToken,
} from "./daemon-client";
import type { CoalescedRequestCoordinator, WebSocketReconnectBackoff } from "./daemon-client";
import {
  createForegroundViewPoller,
} from "./foreground-view";
import {
  buildAgentGroups,
  projectDisplayName,
  buildCollapsedSignalSummary,
  compactGroupStatusSummary,
  projectHasCompletedTask,
  selectBackgroundQuotas,
  sortProjects,
  summarizeProjectColors,
} from "./desktop-projection";
import type { AgentProject } from "./desktop-projection";
import { notifyFrontendReady } from "./break-config";
import { SignalTower } from "./components/SignalTower";
import { BreakTimes } from "./components/BreakTimes";
import { languageSnapshot, subscribeLanguage, t } from "./language";
import { backendNoticeFor, DashboardPanel } from "./components/DashboardPanel";
import { BreakWindow } from "./components/BreakWindow";

export {
  waitForBreakFrontendReadyRetry,
  establishBreakFrontendReady,
  currentBreakWindowIdentity,
  normalizeRuntimeFeatureConfig,
} from "./break-config";
export { AgentProjectRow } from "./components/DashboardPanel";

const COMPLETION_PULSE_MS = 2100;
const COMPLETION_NOTICE_MS = 5 * 60_000;
const PROJECTS_FALLBACK_REFRESH_MS = 30_000;
const PROJECTS_REQUEST_TIMEOUT_MS = 10_000;
const WEBSOCKET_STABLE_CONNECTION_MS = 30_000;
const FOREGROUND_VIEW_PROBE_MS = 5_000;
const FOREGROUND_VIEW_PROBE_MAX_BACKOFF_MS = 60_000;
type WindowRole = "browser" | "signal" | "panel" | "break";

function roleFromWindowLabel(label: string | undefined): WindowRole | null {
  if (label === "break") return "break";
  if (label === "panel") return "panel";
  if (label === "main") return "signal";
  return null;
}

function roleFromWindowQuery(): WindowRole | null {
  const query = new URLSearchParams(window.location.search);
  const value = query.get("codingLightsWindow") ?? query.get("window");
  if (value === "break") return "break";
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

async function acknowledgeViewedTask(
  project: Pick<Project, "project_id" | "project_name" | "repo_path">,
  task: Task,
  signal?: AbortSignal,
) {
  await postViewedTaskAcknowledgement(buildViewedTaskAcknowledgement(
    project,
    task,
    "Seen",
  ), signal);
}

async function postViewedTaskAcknowledgement(event: PostEventPayload, signal?: AbortSignal) {
  const response = await daemonFetch("/event", {
    signal,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
  if (!response.ok) {
    let code: string | undefined;
    try {
      const body = await response.json() as { code?: unknown };
      if (typeof body?.code === "string") code = body.code;
    } catch {
      // Non-JSON error body still propagates status.
    }
    const error = new Error(`Acknowledgement rejected with HTTP ${response.status}`) as Error & {
      status?: number;
      code?: string;
    };
    error.status = response.status;
    if (code) error.code = code;
    throw error;
  }
}

interface DesktopState {
  projects: Project[];
  quotas: PlatformQuota[];
  toolStates: ToolGroupState[];
  globalColor: SignalColor;
  incomplete?: boolean;
  monitoringReasons?: MonitoringReason[];
  tools: ToolDescriptor[];
}

const EMPTY_DESKTOP: DesktopState = { projects: [], quotas: [], toolStates: [], tools: [], globalColor: "green" };

function desktopState(snapshot: DesktopProjectsResponse): DesktopState {
  return {
    tools: snapshot.tools,
    projects: snapshot.data,
    quotas: snapshot.quotas,
    toolStates: snapshot.tool_states ?? [],
    globalColor: snapshot.global_color,
    incomplete: snapshot.monitoring_incomplete,
    monitoringReasons: snapshot.monitoring_reasons,
  };
}

export function App() {
  const { language } = useSyncExternalStore(subscribeLanguage, languageSnapshot);
  const windowRole = useMemo(resolveWindowRole, []);
  if (windowRole === "break") {
    return <BreakWindow />;
  }
  return <SignalDesktopApp windowRole={windowRole} language={language} />;
}

function SignalDesktopApp({
  windowRole,
  language,
}: {
  windowRole: Exclude<WindowRole, "break">;
  language: ReturnType<typeof languageSnapshot>["language"];
}) {
  const [desktop, setDesktop] = useState<DesktopState>(EMPTY_DESKTOP);
  const { projects, quotas, toolStates, tools, globalColor } = desktop;
  const [daemonConnected, setDaemonConnected] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [isExpanded, setIsExpanded] = useState(() => windowRole === "browser");
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  useEffect(() => { setJumpNotice(null); }, [language]);
  const [transportIssue, setTransportNotice] = useState<"invalid" | "retry" | null>(null);
  const transportNotice = transportIssue === "invalid"
    ? t("状态连接数据异常，正在重新连接", "Invalid status update. Reconnecting…")
    : transportIssue ? t("项目状态暂未同步，正在重试", "Sync delayed. Retrying…") : null;
  const [serviceNotice, setBackendNotice] = useState<string | null>(null);
  const backendNotice = backendNoticeFor(serviceNotice) ?? (desktop.incomplete
    ? monitoringIncompleteNotice(desktop.monitoringReasons, tools)
    : daemonConnected ? transportNotice : null);
  const [completionNotice, setCompletionNotice] = useState<string | null>(null);
  const [completionPulse, setCompletionPulse] = useState(false);
  const [redFirstSeen, setRedFirstSeen] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [redClockNow, setRedClockNow] = useState(() => Date.now());
  const [collapsedAgents, setCollapsedAgents] = useState<Set<string>>(new Set());
  const wsRef = useRef<WebSocket | null>(null);
  const appActiveRef = useRef(false);
  const connectionGenerationRef = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectStableTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectBackoffRef = useRef<WebSocketReconnectBackoff | null>(null);
  const projectsRefreshRef = useRef<CoalescedRequestCoordinator<ProjectsHealthResult> | null>(null);
  const transportAuthorityRef = useRef<DaemonTransportAuthority | null>(null);
  const jumpInFlightRef = useRef(false);
  const foregroundViewProjectsRef = useRef<Project[]>([]);
  const completionPulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completionNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  if (!reconnectBackoffRef.current) {
    reconnectBackoffRef.current = createWebSocketReconnectBackoff();
  }
  if (!projectsRefreshRef.current) {
    projectsRefreshRef.current = createCoalescedRequestCoordinator(PROJECTS_REQUEST_TIMEOUT_MS);
  }
  if (!transportAuthorityRef.current) {
    transportAuthorityRef.current = createDaemonTransportAuthority();
  }

  const snapshotRecovery = useMemo(() => createSnapshotRecovery(
    signal => readDesktopProjects(daemonFetch, signal),
    snapshot => { setDesktop(desktopState(snapshot)); setTransportNotice(null); },
    () => setTransportNotice("retry"),
  ), []);

  const fetchProjects = useCallback(async (): Promise<boolean> => {
    if (!appActiveRef.current) return false;
    const connectionGeneration = connectionGenerationRef.current;
    const transportGeneration = transportAuthorityRef.current!.beginRest();
    if (!transportAuthorityRef.current!.shouldApplyRest(transportGeneration)) return snapshotRecovery.refresh();
    try {
      const result = await projectsRefreshRef.current!.run(signal => readDesktopProjects(daemonFetch, signal));
      if (
        !appActiveRef.current
        || connectionGeneration !== connectionGenerationRef.current
        || !transportAuthorityRef.current!.shouldApplyRest(transportGeneration)
      ) return false;
      if (result.connected) {
        setDesktop(desktopState(result.snapshot));
        setDaemonConnected(true);
        setTransportNotice(null);
        return true;
      } else {
        setDaemonConnected(false);
        return false;
      }
    } catch {
      if (
        !appActiveRef.current
        || connectionGeneration !== connectionGenerationRef.current
        || !transportAuthorityRef.current!.shouldApplyRest(transportGeneration)
      ) return false;
      setDaemonConnected(false);
      return false;
    }
  }, [snapshotRecovery]);

  const triggerCompletionPulse = useCallback((projectName?: string) => {
    setCompletionPulse(true);
    if (projectName) {
      setCompletionNotice(projectName);
      if (completionNoticeTimer.current) clearTimeout(completionNoticeTimer.current);
      completionNoticeTimer.current = setTimeout(() => {
        setCompletionNotice(null);
        completionNoticeTimer.current = null;
      }, COMPLETION_NOTICE_MS);
    }
    if (completionPulseTimer.current) clearTimeout(completionPulseTimer.current);
    completionPulseTimer.current = setTimeout(() => {
      setCompletionPulse(false);
      completionPulseTimer.current = null;
    }, COMPLETION_PULSE_MS);
  }, []);

  const connectWs = useCallback(async () => {
    if (!appActiveRef.current) return;
    if (
      wsRef.current?.readyState === WebSocket.CONNECTING
      || wsRef.current?.readyState === WebSocket.OPEN
    ) return;
    const connectionGeneration = connectionGenerationRef.current;
    const recoverConnection = () => recoverDaemonTransport({
      markDisconnected: () => { setWsConnected(false); setDaemonConnected(false); },
      authority: transportAuthorityRef.current!,
      requests: projectsRefreshRef.current!,
      resetAccessToken: resetDaemonAccessToken,
      refresh: fetchProjects,
      reconnect: () => void connectWs(),
      reconnectTimer,
      backoff: reconnectBackoffRef.current!,
    });
    try {
      const ws = await openDaemonWebSocket();
      if (
        !appActiveRef.current
        || connectionGeneration !== connectionGenerationRef.current
        || wsRef.current?.readyState === WebSocket.CONNECTING
        || wsRef.current?.readyState === WebSocket.OPEN
      ) {
        ws.close();
        return;
      }
      wsRef.current = ws;
      bindDaemonWebSocket(ws, {
        isCurrent: () => appActiveRef.current
          && connectionGeneration === connectionGenerationRef.current && wsRef.current === ws,
        onOpen: () => {
          transportAuthorityRef.current!.webSocketOpened();
          projectsRefreshRef.current?.abort();
          setWsConnected(true);
          if (reconnectStableTimer.current) clearTimeout(reconnectStableTimer.current);
          reconnectStableTimer.current = setTimeout(() => {
            reconnectStableTimer.current = null;
            if (
              appActiveRef.current
              && connectionGeneration === connectionGenerationRef.current
              && wsRef.current === ws
              && ws.readyState === WebSocket.OPEN
            ) {
              reconnectBackoffRef.current?.markStable();
            }
          }, WEBSOCKET_STABLE_CONNECTION_MS);
        },
        onMessage: (msg) => {
          const connectionHealth = classifyWebSocketHealthMessage(msg);
          if (connectionHealth !== undefined) {
            transportAuthorityRef.current!.webSocketHealthUpdated();
            projectsRefreshRef.current?.abort();
            setDaemonConnected(connectionHealth);
          }
          if (msg.type === "snapshot_stale") {
            snapshotRecovery.stale(msg);
          }
          if (msg.type === "projects_snapshot") {
            if (!snapshotRecovery.acceptFull(msg.daemon_epoch, msg.revision)) return;
            setTransportNotice(null);
            setDesktop({
              tools: msg.tools,
              projects: msg.projects,
              quotas: msg.quotas ?? [],
              toolStates: msg.tool_states ?? [],
              globalColor: msg.global_color,
              incomplete: msg.monitoring_incomplete,
              monitoringReasons: msg.monitoring_reasons,
            });
          }
          if (msg.type === "project_status_updated" && msg.project.completed) {
            triggerCompletionPulse(projectDisplayName(msg.project));
          }
        },
        onInvalid: () => {
          setTransportNotice("invalid");
          setDaemonConnected(false);
          setWsConnected(false);
        },
        onClose: () => {
          snapshotRecovery.reset();
          wsRef.current = null;
          if (reconnectStableTimer.current) {
            clearTimeout(reconnectStableTimer.current);
            reconnectStableTimer.current = null;
          }
          if (!appActiveRef.current) return;
          recoverConnection();
        },
      });
    } catch {
      if (
        !appActiveRef.current
        || connectionGeneration !== connectionGenerationRef.current
        || wsRef.current?.readyState === WebSocket.CONNECTING
        || wsRef.current?.readyState === WebSocket.OPEN
      ) return;
      recoverConnection();
    }
  }, [fetchProjects, triggerCompletionPulse, snapshotRecovery]);

  useEffect(() => {
    // BreakWindow returns before this effect. The remaining native signal and
    // panel windows use the ordinary one-shot readiness notification.
    if (windowRole !== "browser") {
      void notifyFrontendReady().catch(() => {});
    }
  }, [windowRole]);

  useEffect(() => {
    const deactivateTransport = () => {
      appActiveRef.current = false;
      connectionGenerationRef.current += 1;
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      if (reconnectStableTimer.current) {
        clearTimeout(reconnectStableTimer.current);
        reconnectStableTimer.current = null;
      }
      reconnectBackoffRef.current?.reset();
      transportAuthorityRef.current?.reset();
      snapshotRecovery.reset();
      projectsRefreshRef.current?.abort();
      resetDaemonAccessToken();
      if (completionPulseTimer.current) {
        clearTimeout(completionPulseTimer.current);
        completionPulseTimer.current = null;
      }
      if (completionNoticeTimer.current) {
        clearTimeout(completionNoticeTimer.current);
        completionNoticeTimer.current = null;
      }
      setDesktop(EMPTY_DESKTOP);
      setDaemonConnected(false);
      setWsConnected(false);
      setJumpNotice(null);
      setTransportNotice(null);
      setCompletionNotice(null);
      setCompletionPulse(false);
      setCollapsedAgents(new Set());
    };

    appActiveRef.current = true;
    connectionGenerationRef.current += 1;
    void fetchProjects();
    void connectWs();
    return deactivateTransport;
  }, [fetchProjects, connectWs, snapshotRecovery]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let sequence = 0;
    const refresh = async () => {
      const request = ++sequence;
      try {
        const status = await invoke<string>("backend_status");
        if (active && sequence === request) setBackendNotice(status);
      } catch {
        if (active && sequence === request) setBackendNotice("unreadable");
      }
    };
    const subscription = listen("backend-status-changed", refresh);
    void refresh();
    void subscription.then(() => { if (active) void refresh(); }).catch(() => {});
    return () => { active = false; void subscription.then((stop) => stop()).catch(() => {}); };
  }, []);

  useEffect(() => {
    if (wsConnected) return;
    let stopped = false;
    let fallbackTimer: number | undefined;
    const scheduleNextRefresh = () => {
      fallbackTimer = window.setTimeout(async () => {
        await fetchProjects();
        if (!stopped) scheduleNextRefresh();
      }, PROJECTS_FALLBACK_REFRESH_MS);
    };
    scheduleNextRefresh();
    return () => {
      stopped = true;
      if (fallbackTimer !== undefined) window.clearTimeout(fallbackTimer);
    };
  }, [fetchProjects, wsConnected]);

  const foregroundViewCandidatePresent = useMemo(
    () => hasForegroundCandidate(projects),
    [projects],
  );
  useEffect(() => {
    foregroundViewProjectsRef.current = projects;
  }, [projects]);

  const foregroundViewPoller = useMemo(() => createForegroundViewPoller({
    projects: () => foregroundViewProjectsRef.current,
    invoke,
    acknowledge: ({ project, task }, signal) => postViewedTaskAcknowledgement({
      project_id: project.project_id,
      task_id: task.task_id,
      agent: task.agent,
      platform: "macos",
      ...viewedReply(task.generation, task.completion_id),
    }, signal),
    refresh: fetchProjects,
    schedule: (callback, delay) => setTimeout(callback, delay),
    cancel: (timer) => clearTimeout(timer),
    intervalMs: FOREGROUND_VIEW_PROBE_MS,
    maxBackoffMs: FOREGROUND_VIEW_PROBE_MAX_BACKOFF_MS,
  }), [fetchProjects]);

  useEffect(() => {
    if (
      windowRole !== "signal"
      || !isTauri()
      || !daemonConnected
      || !foregroundViewCandidatePresent
    ) return;

    foregroundViewPoller.setEnabled(true);
    let active = true;
    let unlistenNudge: (() => void) | undefined;
    void listen<string | null>("foreground-view-nudge", (event) => {
      if (!active) return;
      const targetThreadId = typeof event.payload === "string" && event.payload ? event.payload : undefined;
      foregroundViewPoller.nudge(400, targetThreadId);
    })
      .then((stop) => {
        if (active) unlistenNudge = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlistenNudge?.();
      foregroundViewPoller.setEnabled(false);
    };
  }, [daemonConnected, foregroundViewPoller, foregroundViewCandidatePresent, windowRole]);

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

  const startDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    if (windowRole !== "signal") return;
    if (event.type === "pointerdown" && event.button !== 0) return;
    if (event.type !== "pointerdown" && (event.buttons & 1) !== 1) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("button, a, input, textarea, select")) return;
    requestIslandDrag();
  }, [windowRole]);

  const toggleAgent = useCallback((agent: string) => {
    setCollapsedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(agent)) {
        next.delete(agent);
      } else {
        next.add(agent);
      }
      return next;
    });
  }, []);

  const openProjectSession = useCallback((project: AgentProject, selectedTask?: Task) =>
    openSession(project, selectedTask, {
      projects: () => foregroundViewProjectsRef.current,
      windowRole, jumpInFlightRef, setJumpNotice, daemonFetch, readDesktopProjects, invoke, acknowledgeViewedTask,
      fetchProjects: async () => { await fetchProjects(); },
    }), [fetchProjects, windowRole]);

  const exitApp = useCallback(() => {
    if (windowRole === "browser") {
      setJumpNotice(t("浏览器预览不控制桌面进程", "Preview can’t control desktop apps"));
      return;
    }

    invoke("exit_app").catch(() => {
      setJumpNotice(t("退出命令不可用", "Couldn’t quit the app"));
    });
  }, [windowRole]);

  const postAgentGroupAction = useCallback(async (agent: ToolGroupAgent, action: "dismiss" | "ack_recovery") => {
    if (windowRole === "browser") {
      setDesktop((prev) => {
        const next = prev.toolStates.filter((entry) => entry.agent !== agent);
        if (action === "dismiss") next.push({ agent, dismissed: true });
        return { ...prev, toolStates: next };
      });
      return;
    }
    try {
      const response = await daemonFetch("/agent-group-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent, action }),
      });
      if (!response.ok) {
        await fetchProjects();
      }
    } catch {
      setJumpNotice(action === "dismiss" ? t("暂时无法退出该工具组", "Couldn’t dismiss this group") : t("暂时无法更新恢复提醒", "Couldn’t update the quota alert"));
    }
  }, [fetchProjects, windowRole]);

  const dismissAgentGroup = useCallback((agent: ToolGroupAgent) => {
    void postAgentGroupAction(agent, "dismiss");
  }, [postAgentGroupAction]);

  const ackAgentGroupRecovery = useCallback((agent: ToolGroupAgent) => {
    void postAgentGroupAction(agent, "ack_recovery");
  }, [postAgentGroupAction]);

  useEffect(() => {
    if (!jumpNotice || jumpInFlightRef.current) return;
    const timer = setTimeout(() => setJumpNotice(null), 2400);
    return () => clearTimeout(timer);
  }, [jumpNotice]);

  const visibleProjects = useMemo(
    () => sortProjects(projects.filter((project) => !isProviderPresenceOnlyProject(
      project,
      task => task.row_kind === "host_presence",
    ))),
    [projects],
  );
  const signal = useMemo(() => projectSignals(visibleProjects, quotas, toolStates), [visibleProjects, quotas, toolStates]);
  const unmutedVisibleProjects = signal.signalProjects;
  const hasWaitingConfirmation = useMemo(
    () => visibleProjects.some((project) => projectHasCompletedTask(project)),
    [visibleProjects],
  );
  const activeCompletionNotice = completionNotice && hasWaitingConfirmation
    ? t("有回复，待查看：" + completionNotice, "New reply in " + completionNotice) : null;
  const visibleAgentGroups = useMemo(
    () => buildAgentGroups(projects, quotas, toolStates, tools),
    [projects, quotas, toolStates, tools, language],
  );
  const backgroundQuotas = useMemo(() => selectBackgroundQuotas(quotas, visibleAgentGroups), [quotas, visibleAgentGroups]);
  const compactProjects = useMemo(() => compactAgentSummary(visibleAgentGroups, tools), [visibleAgentGroups, tools]);
  const compactStatusTitle = useMemo(
    () => compactGroupStatusSummary(visibleAgentGroups, quotas, compactProjects, tools),
    [visibleAgentGroups, quotas, compactProjects, tools],
  );
  const compactAttentionCount = useMemo(
    () => compactAttentionProjectCount(visibleAgentGroups, tools),
    [visibleAgentGroups, tools],
  );
  const colorSummary = useMemo(() => summarizeProjectColors(unmutedVisibleProjects), [unmutedVisibleProjects]);
  const collapsedSummary = useMemo(
    () => backendNotice
      ? { color: "red" as const, label: t("监测异常", "Offline"), title: backendNotice }
      : buildCollapsedSignalSummary(
          unmutedVisibleProjects,
          colorSummary,
          daemonConnected,
          activeCompletionNotice,
          quotas,
          toolStates,
          tools,
        ),
    [language, activeCompletionNotice, colorSummary, daemonConnected, unmutedVisibleProjects, backendNotice, quotas, toolStates, tools],
  );
  const serviceHealthy = daemonConnected && !backendNotice;
  const compactAgents = compactRailLabel(visibleAgentGroups, quotas, collapsedSummary.label, serviceHealthy, toolStates, tools);
  const hasActiveAttention = signal.hasAttention;
  const hasRecoveredQuota = useMemo(
    () => toolStates.some((entry) => entry.quota_phase === "quota_recovered" && !entry.dismissed),
    [toolStates],
  );
  const railRecoveredBlue = serviceHealthy && !hasActiveAttention && hasRecoveredQuota;
  const activeColor = backendNotice || !daemonConnected ? "red" : globalColor;
  const activeColors = useMemo(
    () => visibleBulbColors(
      signal.colors,
      globalColor,
      Boolean(backendNotice),
      daemonConnected,
    ),
    [signal, globalColor, backendNotice, daemonConnected],
  );
  const currentRedIssueKeys = useMemo(
    () => redIssueKeys(
      visibleProjects,
      daemonConnected,
      backendNotice,
      quotas,
      toolStates,
    ),
    [visibleProjects, daemonConnected, backendNotice, quotas, toolStates],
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
  const shouldBlinkSignal = Boolean(backendNotice) || !daemonConnected || hasActiveAttention;
  const animationClass = activeColor === "green"
    ? "signal-steady"
    : !shouldBlinkSignal
      ? "signal-steady"
      : activeColor === "yellow"
        ? "signal-blink"
        : redBlinkActive ? "signal-blink-fast" : "signal-steady";

  useEffect(() => {
    if (!completionNotice) return;
    if (!daemonConnected || visibleProjects.length === 0 || hasWaitingConfirmation) return;
    setCompletionNotice(null);
  }, [completionNotice, daemonConnected, hasWaitingConfirmation, visibleProjects.length]);

  if (windowRole === "signal") {
    return (
      <main className={`signal-window-shell ${animationClass}`}>
        <SignalTower
          activeColors={activeColors}
          redBlinkActive={redBlinkActive}
          completionPulse={completionPulse}
          collapsedSummary={collapsedSummary}
          railRecoveredBlue={railRecoveredBlue}
          compactAgents={compactAgents}
          compactStatusTitle={compactStatusTitle}
          compactAttentionCount={serviceHealthy ? compactAttentionCount : 0}
          compact
          panelExpanded={isExpanded}
          onTogglePanel={toggleExpand}
          onExitApp={exitApp}
          onStartDrag={startDrag}
        />
      </main>
    );
  }

  if (windowRole === "panel") {
    return (
      <main className="panel-window-shell">
        <DashboardPanel
          breakControls={<BreakTimes />}
          tools={tools}
          activeColor={activeColor}
          daemonConnected={daemonConnected}
          visibleAgentGroups={visibleAgentGroups}
          backgroundQuotas={backgroundQuotas}
          toolStates={toolStates}
          collapsedAgents={collapsedAgents}
          transportNotice={transportNotice}
          backendNotice={backendNotice}
          jumpNotice={jumpNotice}
          onFetchProjects={fetchProjects}
          onExitApp={exitApp}
          onToggleAgent={toggleAgent}
          onDismissAgent={dismissAgentGroup}
          onAckRecovery={ackAgentGroupRecovery}
          onOpenProject={openProjectSession}
        />
      </main>
    );
  }

  return (
    <main className={`app-shell ${animationClass}${isExpanded ? "" : " app-shell-compact"}`}>
      <SignalTower
        activeColors={activeColors}
        redBlinkActive={redBlinkActive}
        completionPulse={completionPulse}
        collapsedSummary={collapsedSummary}
        railRecoveredBlue={railRecoveredBlue}
        compactAgents={compactAgents}
        compactStatusTitle={compactStatusTitle}
        compactAttentionCount={serviceHealthy ? compactAttentionCount : 0}
        compact={!isExpanded}
        panelExpanded={isExpanded}
        onTogglePanel={toggleExpand}
        onExitApp={exitApp}
        onStartDrag={startDrag}
      />

      {isExpanded && (
        <DashboardPanel
          breakControls={<BreakTimes />}
          tools={tools}
          activeColor={activeColor}
          daemonConnected={daemonConnected}
          visibleAgentGroups={visibleAgentGroups}
          backgroundQuotas={backgroundQuotas}
          toolStates={toolStates}
          collapsedAgents={collapsedAgents}
          transportNotice={transportNotice}
          backendNotice={backendNotice}
          jumpNotice={jumpNotice}
          onFetchProjects={fetchProjects}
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
