import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  aggregateColors,
  listToolDescriptors,
  projectSignals,
  viewedReply,
  visibleBulbColors,
} from "@coding-lights/shared";
import type {
  PlatformQuota,
  Project,
  SignalColor,
  Task,
  ToolGroupAgent,
  ToolGroupState,
} from "@coding-lights/shared";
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

type ScenarioId = "flow" | "attention" | "cas_race" | "degraded" | "recovered";

interface ScenarioState {
  projects: Project[];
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
  extra: Partial<Task> = {},
): Task {
  return {
    task_id: taskId,
    project_id: projectId,
    agent,
    source: "demo",
    platform: "macos",
    current_status: status,
    current_color: color,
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
  tasks: Task[],
): Project {
  const color = aggregateColors(tasks.map((task) => task.current_color));
  const representative = tasks.find((task) => task.current_color === color) ?? tasks[0];
  return {
    project_id: id,
    project_name: name,
    repo_path: `/Users/example/work/${name}`,
    current_status: representative?.current_status ?? "idle",
    current_color: color,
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

    case "cas_race":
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
            makeTask("proj-api", "claude-code", "t-api-2", "running", "green", "7".repeat(32), {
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
  | { kind: "cas_rejected"; stale: string; latest: string }
  | { kind: "approval_stays"; projectName: string }
  | { kind: "receipt_cleared"; generation: string; projectName: string }
  | { kind: "focused_running"; projectName: string }
  | { kind: "dismissed"; agent: ToolGroupAgent }
  | { kind: "quota_acked"; agent: ToolGroupAgent }
  | { kind: "break_opened"; mode: DemoBreakMode }
  | { kind: "break_media_unavailable" };

function formatFeedback(event: FeedbackEvent): string {
  switch (event.kind) {
    case "initial":
      return t(
        "当前两盏黄灯并存：点 studio-web 验证已读回执消灯，点 api-gateway 可见审批提醒不会因查看而误消。",
        "Two yellow items are active: click studio-web for a verified read receipt, and click api-gateway to see approvals stay yellow until answered.",
      );
    case "scenario": {
      const messages: Record<ScenarioId, [string, string]> = {
        flow: [
          "三个项目后台并发运行中，子代理委托自动折叠在主会话下。保持心流即可。",
          "Three agents running in parallel with delegated sub-agent work folded under the parent. Stay in your flow.",
        ],
        attention: [
          "api-gateway 等待授权，studio-web 有新回复。点击 studio-web 体验证据消灯。",
          "api-gateway needs approval and studio-web has a new reply. Click studio-web to clear it with a verified read receipt.",
        ],
        cas_race: [
          "点击 billing-core 模拟打开对话：到达瞬间新回复抵达，旧代际回执会被 CAS 拦截，绝不误清未读。",
          "Click billing-core to simulate opening the chat as a newer reply lands: the stale receipt is rejected by generation CAS.",
        ],
        degraded: [
          "核心采集链路中断。系统立刻显红告警，绝不拿过期绿灯报平安。",
          "A core collector degraded. Coding Lights shows red immediately instead of hiding blind spots behind a stale green light.",
        ],
        recovered: [
          "额度恢复重置，灯轨以安静的蓝色提示可用，点击确认即可恢复常规态。",
          "Usage quota reset cleanly. Acknowledge recovery in the panel to clear the blue cue.",
        ],
      };
      const [zh, en] = messages[event.scenario];
      return t(zh, en);
    }
    case "cas_rejected":
      return t(
        `回执代际 ${event.stale} 已过期（最新回复代际 ${event.latest}）：409 拒绝误消灯，保持黄灯提醒。再次点击即可确认最新回复。`,
        `Receipt for generation ${event.stale} rejected (HTTP 409) because newer reply ${event.latest} arrived. Light stays yellow; click again to acknowledge the latest reply.`,
      );
    case "approval_stays":
      return t(
        `已定位到 ${event.projectName}：该会话正在等待你授权或回答，必须回到原工具操作，查看本身不会消灯。`,
        `Focused ${event.projectName}. Approvals and input prompts stay yellow until answered in the original tool.`,
      );
    case "receipt_cleared":
      return t(
        `已核对到达证据（generation ${event.generation}），${event.projectName} 转为绿灯。`,
        `Verified arrival receipt (generation ${event.generation}). ${event.projectName} cleared to green.`,
      );
    case "focused_running":
      return t(
        `已定位到 ${event.projectName}（当前运行正常）。`,
        `Focused ${event.projectName} (running normally).`,
      );
    case "dismissed":
      return t(`已静默收起 ${event.agent} 分组。`, `Dismissed ${event.agent} group in this simulation.`);
    case "quota_acked":
      return t(`已确认 ${event.agent} 额度恢复，恢复常驻绿灯。`, `Acknowledged ${event.agent} quota recovery.`);
    case "break_opened":
      return event.mode === "dance"
        ? t("小鸟「空格」已飞出邀请你起来活动：点小鸟即可在舞台上跟跳 1 分钟，或按 Esc 收起。", "Spaces flew out for a movement break. Click the bird to dance on stage, or press Esc to close.")
        : t("小鸟「空格」已飞出替你值班：点小鸟跟着节拍做眼保健操，或在面板底部自定义提醒时间。", "Spaces is keeping watch. Click the bird for guided eye exercises, or customize times in Breaks.");
    case "break_media_unavailable":
      return t("源码构建不含离线小鸟媒体包（定时提醒与本地自选视频可直接使用）；可在在线试玩页体验小鸟「空格」。", "Source-only builds omit the optional bird media pack (built-in timers and your own local video still work). Try the hosted live demo to see Spaces.");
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

  const openProjectSession = useCallback((project: AgentProject, selectedTask?: Task) => {
    const task = selectedTask ?? project.tasks[0];
    if (!task) return;

    if (scenario === "cas_race" && task.project_id === "proj-billing" && !raceTriggered) {
      const receipt = viewedReply(task.generation, task.completion_id);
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
        kind: "cas_rejected",
        stale: receipt.expected_generation.slice(0, 8),
        latest: newerGeneration.slice(0, 8),
      });
      return;
    }

    if (task.current_status === "waiting_approval" || task.current_status === "waiting_input") {
      setFeedback({ kind: "approval_stays", projectName: project.project_name });
      return;
    }

    if (task.current_status === "waiting_confirm") {
      const receipt = viewedReply(task.generation, task.completion_id);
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
        kind: "receipt_cleared",
        generation: receipt.expected_generation.slice(0, 8),
        projectName: project.project_name,
      });
      return;
    }

    setFeedback({ kind: "focused_running", projectName: project.project_name });
  }, [raceTriggered, scenario]);

  const dismissAgentGroup = useCallback((agent: ToolGroupAgent) => {
    setState((prev) => ({
      ...prev,
      projects: prev.projects.filter((p) => !p.tasks.every((task) => task.agent === agent)),
      toolStates: prev.toolStates.map((entry) => (entry.agent === agent ? { ...entry, dismissed: true } : entry)),
    }));
    setFeedback({ kind: "dismissed", agent });
  }, []);

  const ackAgentGroupRecovery = useCallback((agent: ToolGroupAgent) => {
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
      "部分监测暂不可用或采集器失联，请直接检查原工具或等待恢复同步。",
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
    { id: "flow", zh: "全部运行中", en: "All running", dot: "green" },
    { id: "attention", zh: "等待审批与查看", en: "Approval & reply", dot: "yellow" },
    { id: "cas_race", zh: "新回复防误消灯", en: "Stale receipt guard", dot: "yellow" },
    { id: "degraded", zh: "采集断连显红", en: "Collector offline", dot: "red" },
    { id: "recovered", zh: "额度恢复提示", en: "Quota reset", dot: "blue" },
  ];

  const repoUrl = "https://github.com/xiaoxiao-builds/coding-lights";
  const installUrl = language === "zh"
    ? "https://github.com/xiaoxiao-builds/coding-lights/blob/main/README.zh-CN.md#%E5%9C%A8-macos-%E4%BB%8E%E6%BA%90%E7%A0%81%E8%BF%90%E8%A1%8C"
    : "https://github.com/xiaoxiao-builds/coding-lights#run-from-source-on-macos";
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
            "AI 有上下文，人也有。在浏览器里直接试玩真实 1:1 桌面信号灯、状态规则与小鸟休息提醒。",
            "AI has context. So do you. Try the real 1:1 desktop signal light, state rules, and break bird right in your browser.",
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
              onExitApp={() => selectScenario("flow")}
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
                onExitApp={() => selectScenario("flow")}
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
              "Apple Silicon macOS 源码预览版 · Apache-2.0 · 纯本地零正文隐私",
              "Apple Silicon macOS source preview · Apache-2.0 · Local zero-content privacy",
            )}
          </p>
        </div>
        <nav className="demo-footer-actions" aria-label={t("项目入口", "Project links")}>
          <a
            className="demo-cta demo-cta-primary"
            href={installUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("装到我的 Mac（源码预览）", "Install on Mac (source preview)")}{" "}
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
