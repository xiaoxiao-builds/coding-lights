import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  DesktopTask,
  PlatformQuota,
  ProjectSnapshot,
  SignalColor,
  ToolGroupState,
} from "./generated/protocol";
import { projectSignals, visibleBulbColors } from "./signals";
import { aggregateColors } from "./status";
import { listToolDescriptors } from "./tool-descriptor";
import {
  compactAgentSummary,
  compactAttentionProjectCount,
  compactRailLabel,
  isProviderPresenceOnlyProject,
} from "./agent-group-visibility";
import {
  buildAgentGroups,
  buildCollapsedSignalSummary,
  compactGroupStatusSummary,
  projectHasCompletedTask,
  selectBackgroundQuotas,
  sortProjects,
  summarizeProjectColors,
} from "./desktop-projection";
import type { AgentProject } from "./desktop-projection";
import { DashboardPanel } from "./components/DashboardPanel";
import { SignalTower } from "./components/SignalTower";
import { BreakTimes } from "./components/BreakTimes";
import { DemoBreakOverlay, type DemoBreakMode } from "./components/DemoBreakOverlay";
import { applyLanguage, languageSnapshot, subscribeLanguage, t } from "./language";

type ScenarioId = "flow" | "attention" | "new_reply" | "degraded" | "recovered";

interface ScenarioState {
  projects: ProjectSnapshot[];
  quotas: PlatformQuota[];
  toolStates: ToolGroupState[];
  incomplete: boolean;
  daemonConnected: boolean;
}

const DEMO_TOOLS = listToolDescriptors();
const NOW = "2026-12-17T09:00:00.000Z";
const HANDLE = "a".repeat(64);

function makeTask(
  projectId: string,
  agent: string,
  taskId: string,
  status: string,
  color: SignalColor,
  generation: string,
  extra: Partial<DesktopTask> = {},
): DesktopTask {
  return {
    task_id: taskId,
    project_id: projectId,
    agent,
    source: "desktop",
    platform: "macos",
    current_status: status,
    current_color: color,
    last_message: "",
    row_kind: "session",
    opaque_jump_handle: HANDLE,
    generation,
    updated_at: NOW,
    ...extra,
  };
}

function makeProject(
  id: string,
  name: string,
  tasks: DesktopTask[],
): ProjectSnapshot {
  const color = aggregateColors(tasks.map((task) => task.current_color));
  const representative = tasks.find((task) => task.current_color === color) ?? tasks[0];
  return {
    project_id: id,
    project_name: name,
    repo_path: `/Users/example/work/${name}`,
    current_status: representative?.current_status ?? "idle",
    current_color: color,
    last_message: representative?.last_message ?? "",
    updated_at: NOW,
    tasks,
  };
}

const BASE_QUOTAS: PlatformQuota[] = [
  {
    platform: "claude-code",
    status: "normal",
    windows: [
      { key: "five_hour", remaining_percent: 82 },
      { key: "seven_day", remaining_percent: 68 },
    ],
  },
  {
    platform: "codex-desktop",
    status: "normal",
    windows: [{ key: "seven_day", remaining_percent: 54 }],
  },
];

function createScenario(id: ScenarioId): ScenarioState {
  switch (id) {
    case "flow":
      return {
        projects: [
          makeProject("proj-api", "api-gateway", [
            makeTask("proj-api", "claude-code", "t-api-1", "running", "green", "1".repeat(32), {
              client_surface: "terminal",
              terminal_tty: "ttys004",
              delegated_agents: ["codex-desktop"],
              delegated_models: [{ agent: "codex-desktop", model: "codex-worker" }],
            }),
          ]),
          makeProject("proj-web", "studio-web", [
            makeTask("proj-web", "codex-desktop", "t-web-1", "running", "green", "2".repeat(32), {
              client_surface: "desktop",
              conversation: { id: "conv-web-1", title: "Refactor theme tokens" },
            }),
          ]),
          makeProject("proj-cli", "signal-cli", [
            makeTask("proj-cli", "grok-build", "t-cli-1", "running", "green", "3".repeat(32), {
              client_surface: "desktop",
              conversation: { id: "conv-cli-1", title: "Stream parser tests" },
            }),
          ]),
        ],
        quotas: BASE_QUOTAS,
        toolStates: [],
        incomplete: false,
        daemonConnected: true,
      };

    case "attention":
      return {
        projects: [
          makeProject("proj-api", "api-gateway", [
            makeTask("proj-api", "claude-code", "t-api-1", "waiting_approval", "yellow", "4".repeat(32), {
              client_surface: "terminal",
              terminal_tty: "ttys004",
            }),
          ]),
          makeProject("proj-web", "studio-web", [
            makeTask("proj-web", "codex-desktop", "t-web-1", "waiting_confirm", "yellow", "5".repeat(32), {
              client_surface: "desktop",
              completion_id: "b".repeat(64),
              conversation: { id: "conv-web-1", title: "Refactor theme tokens" },
            }),
          ]),
          makeProject("proj-cli", "signal-cli", [
            makeTask("proj-cli", "antigravity", "t-cli-1", "running", "green", "6".repeat(32), {
              client_surface: "desktop",
              conversation: { id: "conv-cli-1", title: "Hardware pipe preview" },
            }),
          ]),
        ],
        quotas: BASE_QUOTAS,
        toolStates: [],
        incomplete: false,
        daemonConnected: true,
      };

    case "new_reply":
      return {
        projects: [
          makeProject("proj-billing", "billing-core", [
            makeTask("proj-billing", "codex-desktop", "t-bill-1", "waiting_confirm", "yellow", "a".repeat(32), {
              client_surface: "desktop",
              completion_id: "c".repeat(64),
              conversation: { id: "conv-bill-1", title: "Invoice ledger migration" },
            }),
          ]),
          makeProject("proj-api", "api-gateway", [
            makeTask("proj-api", "claude-code", "t-api-2", "waiting_input", "yellow", "7".repeat(32), {
              client_surface: "terminal",
              terminal_tty: "ttys004",
            }),
          ]),
        ],
        quotas: BASE_QUOTAS,
        toolStates: [],
        incomplete: false,
        daemonConnected: true,
      };

    case "degraded":
      return {
        projects: [
          makeProject("proj-api", "api-gateway", [
            makeTask("proj-api", "claude-code", "t-api-1", "running", "green", "8".repeat(32), {
              client_surface: "terminal",
              terminal_tty: "ttys004",
            }),
          ]),
        ],
        quotas: BASE_QUOTAS,
        toolStates: [],
        incomplete: true,
        daemonConnected: true,
      };

    case "recovered":
      return {
        projects: [
          makeProject("proj-web", "studio-web", [
            makeTask("proj-web", "codex-desktop", "t-web-1", "idle", "green", "9".repeat(32), {
              client_surface: "desktop",
              conversation: { id: "conv-web-1", title: "Refactor theme tokens" },
            }),
          ]),
        ],
        quotas: BASE_QUOTAS,
        toolStates: [{ agent: "codex-desktop", quota_phase: "quota_recovered" }],
        incomplete: false,
        daemonConnected: true,
      };
  }
}

type FeedbackEvent =
  | { kind: "initial" }
  | { kind: "scenario"; scenario: ScenarioId }
  | { kind: "newer_reply_arrived"; projectName: string }
  | { kind: "approval_stays"; projectName: string }
  | { kind: "question_stays"; projectName: string }
  | { kind: "reply_read"; projectName: string }
  | { kind: "focused_running"; projectName: string }
  | { kind: "focused_idle"; projectName: string }
  | { kind: "dismissed"; agent: string }
  | { kind: "demo_exit" }
  | { kind: "quota_acked"; agent: string }
  | { kind: "break_opened"; mode: DemoBreakMode }
  | { kind: "break_media_unavailable" };

function formatFeedback(event: FeedbackEvent): string {
  switch (event.kind) {
    case "initial":
      return t(
        "有两个 AI 在等你：点 studio-web 模拟看完新回复后黄灯自动转绿；点 api-gateway 可以看到需要授权的对话不会因为看一眼就误消灯。",
        "Two agents need you: click studio-web to read its reply and turn it green; click api-gateway to see approvals stay yellow until you answer.",
      );
    case "scenario": {
      const messages: Record<ScenarioId, [string, string]> = {
        flow: [
          "三个项目都在安静推进，后台子智能体自动归并在主对话下。灯是绿的，专心做手头的事就好。",
          "Three projects are moving quietly in parallel with background sub-agents tucked under the main session. Green means stay in your flow.",
        ],
        attention: [
          "api-gateway 等你授权，studio-web 发来一条新回复。点 studio-web 体验看完消息后自动消灯。",
          "api-gateway is waiting for your approval, and studio-web has a new reply. Click studio-web to see it clear once read.",
        ],
        new_reply: [
          "点击 billing-core 试试：假设就在你打开对话的那一瞬间，AI 又补发了一条新消息。",
          "Click billing-core to try a tricky moment: right as you open the chat, the AI sends one more reply.",
        ],
        degraded: [
          "核心监测出现了异常。Coding Lights 会立刻亮红提醒，绝不用过期的绿灯假装一切正常。",
          "Something interrupted core monitoring. Coding Lights turns red right away instead of hiding blind spots behind a stale green light.",
        ],
        recovered: [
          "额度已经恢复可用。信号灯用安静的蓝色提醒你，点一下确认即可回到日常绿灯。",
          "Your usage quota is back. A quiet blue cue lets you know—click once to acknowledge and return to green.",
        ],
      };
      const [zh, en] = messages[event.scenario];
      return t(zh, en);
    }
    case "newer_reply_arrived":
      return t(
        `就在你打开 ${event.projectName} 对话时，AI 又发来了一条新回复。黄灯会继续亮着，直到你看完最新消息。再点一次模拟看完最新回复。`,
        `Right as you opened ${event.projectName}, the AI sent another reply. The yellow light stays on until you see the latest message. Click again to mark the latest reply read.`,
      );
    case "approval_stays":
      return t(
        `已切到 ${event.projectName}：这个对话正在等你授权，必须回到原工具确认，看一眼不会把黄灯消掉。`,
        `Switched to ${event.projectName}. Approvals stay yellow until you approve in the original tool.`,
      );
    case "question_stays":
      return t(
        `已切到 ${event.projectName}：AI 正在等你回答问题，必须回到原工具回复，看一眼不会把黄灯消掉。`,
        `Switched to ${event.projectName}. Questions stay yellow until you answer in the original tool.`,
      );
    case "reply_read":
      return t(
        `已确认你看到 ${event.projectName} 的最新回复，黄灯转为绿灯。`,
        `Confirmed you read the latest reply in ${event.projectName} — light cleared to green.`,
      );
    case "focused_running":
      return t(
        `已定位到 ${event.projectName}（当前正在推进中）。`,
        `Focused ${event.projectName} (currently running).`,
      );
    case "focused_idle":
      return t(
        `已定位到 ${event.projectName}（当前无待处理提醒）。`,
        `Focused ${event.projectName} (all caught up).`,
      );
    case "dismissed":
      return t(
        `已清除 ${event.agent} 当前卡片与提醒（原 AI 工具仍在后台运行，有新动态时会重新出现；点上方场景可重置演示）。`,
        `Cleared ${event.agent} cards and alerts from this panel (the app keeps running and reappears on new activity; click any scenario tab to reset).`,
      );
    case "demo_exit":
      return t(
        "当前为浏览器演示模式，不会退出应用；可点击上方场景切换体验，或点刷新重置当前场景。",
        "This is a browser preview—closing doesn’t exit an app. Switch scenario tabs above or click Refresh to reset.",
      );
    case "quota_acked":
      return t(`已确认 ${event.agent} 额度恢复，恢复常驻绿灯。`, `Acknowledged ${event.agent} quota recovery.`);
    case "break_opened":
      return event.mode === "dance"
        ? t("小鸟「空格」已飞出邀请你起来活动：点小鸟即可在舞台上跟跳 1 分钟，或按 Esc 收起。", "Spaces flew out for a movement break. Click the bird to dance on stage, or press Esc to close.")
        : t("小鸟「空格」已飞出替你值班：点小鸟跟着节拍做眼保健操，或在面板底部自定义提醒时间。", "Spaces is keeping watch. Click the bird for guided eye exercises, or customize times in Breaks.");
    case "break_media_unavailable":
      return t("当前预览不含内置领操视频包（定时提醒与本地自选视频可直接使用）；可在在线试玩页体验小鸟「空格」。", "This preview omits the optional break-video pack (built-in timers and your own local video still work). Try the hosted live demo to see Spaces.");
  }
}

export function DemoApp() {
  const { language } = useSyncExternalStore(subscribeLanguage, languageSnapshot);
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = language === "zh"
        ? "Coding Lights · 在线交互演示"
        : "Coding Lights · Live Interactive Demo";
    }
  }, [language]);
  const [scenario, setScenario] = useState<ScenarioId>("attention");
  const [state, setState] = useState<ScenarioState>(() => createScenario("attention"));
  const [panelExpanded, setPanelExpanded] = useState(true);
  const [collapsedAgents, setCollapsedAgents] = useState<Set<string>>(() => new Set());
  const [feedback, setFeedback] = useState<FeedbackEvent>({ kind: "initial" });
  const [raceTriggered, setRaceTriggered] = useState(false);
  const [activeBreak, setActiveBreak] = useState<DemoBreakMode | null>(null);
  const hasBirdMedia = __CODING_LIGHTS_MEDIA__;

  const openBreak = useCallback((mode: DemoBreakMode) => {
    if (!hasBirdMedia) {
      setFeedback({ kind: "break_media_unavailable" });
      return;
    }
    setActiveBreak(mode);
    setFeedback({ kind: "break_opened", mode });
  }, [hasBirdMedia]);

  const closeBreak = useCallback(() => {
    setActiveBreak(null);
  }, []);

  const selectScenario = useCallback((next: ScenarioId) => {
    setScenario(next);
    setState(createScenario(next));
    setPanelExpanded(true);
    setCollapsedAgents(new Set());
    setRaceTriggered(false);
    setFeedback({ kind: "scenario", scenario: next });
  }, []);

  const openProjectSession = useCallback((project: AgentProject, selectedTask?: DesktopTask) => {
    const task = selectedTask ?? project.tasks[0];
    if (!task) return;

    if (scenario === "new_reply" && task.project_id === "proj-billing" && !raceTriggered) {
      const newerGeneration = "f".repeat(32);
      setRaceTriggered(true);
      setState((prev) => ({
        ...prev,
        projects: prev.projects.map((p) => {
          if (p.project_id !== "proj-billing") return p;
          const updated = p.tasks.map((item) =>
            item.task_id === task.task_id
              ? { ...item, generation: newerGeneration, completion_id: "d".repeat(64) }
              : item,
          );
          return makeProject(p.project_id, p.project_name, updated);
        }),
      }));
      setFeedback({
        kind: "newer_reply_arrived",
        projectName: project.project_name,
      });
      return;
    }

    if (task.current_status === "waiting_approval") {
      setFeedback({ kind: "approval_stays", projectName: project.project_name });
      return;
    }

    if (task.current_status === "waiting_input") {
      setFeedback({ kind: "question_stays", projectName: project.project_name });
      return;
    }

    if (task.current_status === "waiting_confirm") {
      setState((prev) => ({
        ...prev,
        projects: prev.projects.map((p) => {
          if (p.project_id !== project.project_id) return p;
          const updated = p.tasks.map((item) =>
            item.task_id === task.task_id
              ? { ...item, current_status: "confirmed", current_color: "green" as const }
              : item,
          );
          return makeProject(p.project_id, p.project_name, updated);
        }),
      }));
      setFeedback({
        kind: "reply_read",
        projectName: project.project_name,
      });
      return;
    }

    if (task.current_status === "running") {
      setFeedback({ kind: "focused_running", projectName: project.project_name });
      return;
    }

    setFeedback({ kind: "focused_idle", projectName: project.project_name });
  }, [raceTriggered, scenario]);

  const dismissAgentGroup = useCallback((agent: string) => {
    setState((prev) => ({
      ...prev,
      projects: prev.projects.filter((p) => !p.tasks.every((task) => task.agent === agent)),
      toolStates: prev.toolStates.map((entry) => (entry.agent === agent ? { ...entry, dismissed: true } : entry)),
    }));
    setFeedback({ kind: "dismissed", agent });
  }, []);

  const ackAgentGroupRecovery = useCallback((agent: string) => {
    setState((prev) => ({
      ...prev,
      toolStates: prev.toolStates.filter((entry) => entry.agent !== agent),
    }));
    setFeedback({ kind: "quota_acked", agent });
  }, []);

  const toggleAgent = useCallback((agent: string) => {
    setCollapsedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(agent)) next.delete(agent);
      else next.add(agent);
      return next;
    });
  }, []);

  const visibleProjects = useMemo(
    () => sortProjects(state.projects.filter((project) => !isProviderPresenceOnlyProject(
      project,
      (task) => task.row_kind === "host_presence",
    ))),
    [state.projects],
  );
  const signal = useMemo(
    () => projectSignals(visibleProjects, state.quotas, state.toolStates),
    [visibleProjects, state.quotas, state.toolStates],
  );
  const globalColor: SignalColor = state.incomplete
    ? "red"
    : aggregateColors(visibleProjects.map((project) => project.current_color));
  const backendNotice = state.incomplete
    ? t(
      "部分监测暂时中断，请直接检查原工具，稍后会自动恢复同步。",
      "Monitoring is incomplete. Check your original tools while syncing recovers.",
    )
    : null;
  const visibleAgentGroups = useMemo(
    () => buildAgentGroups(state.projects, state.quotas, state.toolStates, DEMO_TOOLS),
    [state.projects, state.quotas, state.toolStates, language],
  );
  const backgroundQuotas = useMemo(
    () => selectBackgroundQuotas(state.quotas, visibleAgentGroups),
    [state.quotas, visibleAgentGroups],
  );
  const compactProjects = useMemo(
    () => compactAgentSummary(visibleAgentGroups, DEMO_TOOLS),
    [visibleAgentGroups],
  );
  const compactStatusTitle = useMemo(
    () => compactGroupStatusSummary(visibleAgentGroups, state.quotas, compactProjects, DEMO_TOOLS),
    [visibleAgentGroups, state.quotas, compactProjects],
  );
  const compactAttentionCount = useMemo(
    () => compactAttentionProjectCount(visibleAgentGroups, DEMO_TOOLS),
    [visibleAgentGroups],
  );
  const colorSummary = useMemo(
    () => summarizeProjectColors(signal.signalProjects),
    [signal.signalProjects],
  );
  const hasWaitingConfirmation = useMemo(
    () => visibleProjects.some((project) => projectHasCompletedTask(project)),
    [visibleProjects],
  );
  const collapsedSummary = useMemo(
    () => backendNotice
      ? { color: "red" as const, label: t("监测异常", "Offline"), title: backendNotice }
      : buildCollapsedSignalSummary(
          signal.signalProjects,
          colorSummary,
          state.daemonConnected,
          hasWaitingConfirmation ? t("有回复待查看", "New reply waiting") : null,
          state.quotas,
          state.toolStates,
          DEMO_TOOLS,
        ),
    [language, backendNotice, signal.signalProjects, colorSummary, state.daemonConnected, hasWaitingConfirmation, state.quotas, state.toolStates],
  );
  const serviceHealthy = state.daemonConnected && !backendNotice;
  const compactAgents = compactRailLabel(
    visibleAgentGroups,
    state.quotas,
    collapsedSummary.label,
    serviceHealthy,
    state.toolStates,
    DEMO_TOOLS,
  );
  const railRecoveredBlue = serviceHealthy && !signal.hasAttention
    && state.toolStates.some((entry) => entry.quota_phase === "quota_recovered" && !entry.dismissed);
  const activeColor = backendNotice || !state.daemonConnected ? "red" : globalColor;
  const activeColors = useMemo(
    () => visibleBulbColors(signal.colors, globalColor, Boolean(backendNotice), state.daemonConnected),
    [signal.colors, globalColor, backendNotice, state.daemonConnected],
  );
  const animationClass = activeColor === "green"
    ? "signal-steady"
    : activeColor === "yellow"
      ? "signal-blink"
      : "signal-blink-fast";

  const scenarios: ReadonlyArray<{ id: ScenarioId; zh: string; en: string; dot: string }> = [
    { id: "flow", zh: "AI 正在工作", en: "All working", dot: "green" },
    { id: "attention", zh: "有 AI 在等你", en: "Needs you", dot: "yellow" },
    { id: "new_reply", zh: "又有新回复", en: "Another reply", dot: "yellow" },
    { id: "degraded", zh: "监测出现异常", en: "Monitoring issue", dot: "red" },
    { id: "recovered", zh: "额度已恢复", en: "Quota restored", dot: "blue" },
  ];

  const repoUrl = "https://github.com/xiaoxiao-builds/coding-lights";
  const downloadUrl = "https://github.com/xiaoxiao-builds/coding-lights/releases/latest";
  const filmUrl = language === "zh"
    ? "https://xiaoxiao-builds.github.io/coding-lights/?lang=zh"
    : "https://xiaoxiao-builds.github.io/coding-lights/?lang=en";
  const feedbackUrl = "https://github.com/xiaoxiao-builds/coding-lights/issues/new/choose";

  return (
    <div className="demo-page">
      <header className="demo-header">
        <div className="demo-header-row">
          <div className="demo-brand">
            <span className="demo-brand-dot" data-color={activeColor} aria-hidden="true" />
            <h1>Coding Lights</h1>
          </div>
          <div className="demo-header-controls">
            <a
              className="demo-header-link"
              href={repoUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub <span aria-hidden="true">↗</span>
            </a>
            <div className="demo-lang-switch" role="group" aria-label={t("切换语言", "Language")}>
              <button
                type="button"
                className={language === "zh" ? "active" : ""}
                aria-pressed={language === "zh"}
                onClick={() => applyLanguage("zh", navigator.language || "en")}
              >
                中文
              </button>
              <button
                type="button"
                className={language === "en" ? "active" : ""}
                aria-pressed={language === "en"}
                onClick={() => applyLanguage("en", navigator.language || "en")}
              >
                EN
              </button>
            </div>
          </div>
        </div>
        <p className="demo-tagline">
          {t(
            "AI 有上下文，人也有。在浏览器里直接试玩真实 1:1 桌面信号灯与小鸟休息提醒，感受彻底忘记 AI 的平静。",
            "AI has context. So do you. Try the real 1:1 desktop signal light and break bird right in your browser.",
          )}
        </p>
      </header>

      <main className="demo-workbench">
        <fieldset className="demo-scenarios">
          <legend className="visually-hidden">{t("切换模拟场景", "Choose a scenario")}</legend>
          {scenarios.map((item) => (
            <label key={item.id} className="demo-scenario-option">
              <input
                type="radio"
                name="demo-scenario"
                value={item.id}
                checked={scenario === item.id}
                onChange={() => selectScenario(item.id)}
              />
              <span className="demo-scenario-dot" data-color={item.dot} aria-hidden="true" />
              <span>{t(item.zh, item.en)}</span>
            </label>
          ))}
        </fieldset>

        <section className="demo-stage" aria-label={t("桌面信号灯实机模拟", "Live desktop signal simulation")}>
          <div className={`app-shell demo-app-frame ${animationClass}${panelExpanded ? "" : " app-shell-compact"}`}>
            <SignalTower
              activeColors={activeColors}
              redBlinkActive={activeColor === "red"}
              completionPulse={false}
              collapsedSummary={collapsedSummary}
              railRecoveredBlue={railRecoveredBlue}
              compactAgents={compactAgents}
              compactStatusTitle={compactStatusTitle}
              compactAttentionCount={serviceHealthy ? compactAttentionCount : 0}
              compact={!panelExpanded}
              panelExpanded={panelExpanded}
              onTogglePanel={() => setPanelExpanded((open) => !open)}
              onExitApp={() => setFeedback({ kind: "demo_exit" })}
              onStartDrag={() => {}}
            />
            {panelExpanded && (
              <DashboardPanel
                tools={DEMO_TOOLS}
                activeColor={activeColor}
                daemonConnected={state.daemonConnected}
                visibleAgentGroups={visibleAgentGroups}
                backgroundQuotas={backgroundQuotas}
                toolStates={state.toolStates}
                collapsedAgents={collapsedAgents}
                transportNotice={null}
                backendNotice={backendNotice}
                jumpNotice={null}
                onFetchProjects={() => selectScenario(scenario)}
                onExitApp={() => setFeedback({ kind: "demo_exit" })}
                onToggleAgent={toggleAgent}
                onDismissAgent={dismissAgentGroup}
                onAckRecovery={ackAgentGroupRecovery}
                onOpenProject={openProjectSession}
                breakControls={
                  <BreakTimes
                    hasBirdMedia={hasBirdMedia}
                    onPreview={(dance) => openBreak(dance ? "dance" : "relax")}
                  />
                }
              />
            )}
          </div>
          {hasBirdMedia && (
            <div className="demo-break-bar" role="group" aria-label={t("试玩休息提醒", "Try break reminders")}>
              <button type="button" className="demo-break-pill" onClick={() => openBreak("relax")}>
                <span aria-hidden="true">▶</span>
                <span>{t("唤出小鸟 · 眼保健操", "Summon Spaces · Eye exercises")}</span>
              </button>
              <button type="button" className="demo-break-pill" onClick={() => openBreak("dance")}>
                <span aria-hidden="true">▶</span>
                <span>{t("唤出小鸟 · 运动跳舞", "Summon Spaces · Dance break")}</span>
              </button>
            </div>
          )}
          {activeBreak && (
            <DemoBreakOverlay
              key={activeBreak}
              mode={activeBreak}
              onClose={closeBreak}
            />
          )}
        </section>

        <p className="demo-feedback" role="status" aria-live="polite">
          {formatFeedback(feedback)}
        </p>
      </main>

      <footer className="demo-footer">
        <div className="demo-footer-copy">
          <p className="demo-footer-title">
            {t("想把这盏灯放到你的 Mac 桌面上？", "Want this light on your Mac desktop?")}
          </p>
          <p className="demo-footer-meta">
            {t(
              "Apple Silicon macOS · Apache-2.0 · 纯本地零正文隐私",
              "Apple Silicon macOS · Apache-2.0 · Local, zero-content privacy",
            )}
          </p>
        </div>
        <nav className="demo-footer-actions" aria-label={t("项目入口", "Project links")}>
          <a
            className="demo-cta demo-cta-primary"
            href={downloadUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("下载 macOS 安装包", "Download for macOS")}{" "}
            <span aria-hidden="true">↗</span>
          </a>
          <a
            className="demo-cta"
            href={repoUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("GitHub 源码", "View on GitHub")} <span aria-hidden="true">↗</span>
          </a>
          <a
            className="demo-cta"
            href={filmUrl}
          >
            {t("看 60 秒宣传片", "Watch 60s film")}
          </a>
          <a
            className="demo-cta demo-cta-subtle"
            href={feedbackUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("反馈试用体验", "Share feedback")} <span aria-hidden="true">↗</span>
          </a>
        </nav>
      </footer>
    </div>
  );
}
