import { t } from "../language.ts";
import { LanguagePicker } from "./LanguagePicker";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import type {
  DesktopTask,
  PlatformQuota,
  SignalColor,
  ToolDescriptor,
  ToolGroupState,
} from "../generated/protocol";
import { isUnlinkedProjectId } from "../constants";
import { isToolGroupAgent } from "../platform-quota";
import { mutedQuotaAgents } from "../signals";
import { findToolDescriptor, listToolDescriptors } from "../tool-descriptor";
import { conversationTitle } from "../conversation-tree";
import type { ConversationNode } from "../conversation-tree";
import {
  desktopThreadKind,
  isProjectPresenceOnly,
  projectClickCompletionTask,
  projectConversationTasks,
  sortTasksForDisplayNumber,
} from "../agent-group-visibility";
import { issueDetailText, quotaBadge, statusDisplayText, statusSummaryText } from "../running-status";
import {
  groupShowsOpened,
  projectStatusText,
  statusToneClass,
  taskStatusText,
  threadDisplayName,
  threadDisplayNumbers,
} from "../desktop-projection";
import type { AgentGroup, AgentProject } from "../desktop-projection";

const threadLabels = {
  session: ["会话", "Session"],
  thread: ["线程", "Thread"],
  conversation: ["对话", "Chat"],
} as const;

export function ChevronIcon({ open = false }: { open?: boolean }) {
  return (
    <svg className={open ? "chevron chevron-open" : "chevron"} viewBox="0 0 18 18" aria-hidden="true">
      <path d="m6.75 3.75 5.25 5.25-5.25 5.25" />
    </svg>
  );
}

export function RefreshIcon() {
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true">
      <path d="M14.5 9a5.5 5.5 0 1 1-1.45-3.72" />
      <path d="M14.75 3.25v2.6h-2.6" />
    </svg>
  );
}

export function AlertIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 7.25v6.25M12 17.25h.01" />
    </svg>
  );
}

export function PowerIcon() {
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true">
      <path d="M9 2.75v5.5" />
      <path d="M5.35 5.35a5.25 5.25 0 1 0 7.3 0" />
    </svg>
  );
}

export function SettingsIcon() {
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true">
      <circle cx="9" cy="9" r="2.25" />
      <path d="M9 2.5v1.6M9 13.9v1.6M3.9 4.9l1.3.9M12.8 12.2l1.3.9M2.5 9h1.6M13.9 9h1.6M3.9 13.1l1.3-.9M12.8 5.8l1.3-.9" />
    </svg>
  );
}

export function DismissIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
    </svg>
  );
}

export function AgentProjectRow({
  tools = listToolDescriptors(),
  project,
  onOpen,
}: {
  tools?: readonly ToolDescriptor[];
  project: AgentProject;
  onOpen: (project: AgentProject, task?: DesktopTask) => void;
}) {
  const title = project.display_name || project.project_name;
  const rowTasks = useMemo(() => projectConversationTasks(project.tasks), [project.tasks]);
  const conversationRoots = project.conversation_roots?.filter(node => !node.task || rowTasks.includes(node.task));
  const hasBranches = conversationRoots?.some(node => !node.task || node.children.length > 0);
  // A sibling remains a navigation target even after its signal turns green.
  const singleTask = rowTasks.length === 1 ? rowTasks[0] : undefined;
  const hasThreadChildren = Boolean(hasBranches) || rowTasks.length > 1;
  const kind = desktopThreadKind(rowTasks, tools) ?? "session";
  const [zh, en] = threadLabels[kind];
  const threadKind = t(zh, en);
  const directTask = hasThreadChildren ? undefined : singleTask ?? projectClickCompletionTask(project);
  const statusTask = directTask ?? (project.tasks.length === 1 ? project.tasks[0] : undefined);
  const directTitle = directTask && (
    conversationRoots?.find(node => node.task === directTask)?.title ?? conversationTitle(directTask)
  );
  const directLabel = !project.is_standalone && isUnlinkedProjectId(project.project_id) && directTitle
    ? directTitle : title;
  const [threadsExpanded, setThreadsExpanded] = useState(false);
  const displayNumbers = useMemo(() => threadDisplayNumbers(rowTasks), [rowTasks]);
  const displayedThreads = useMemo(() => sortTasksForDisplayNumber(rowTasks), [rowTasks]);
  const threadToggleAction = threadsExpanded ? t("折叠", "Collapse") : t("展开", "Expand");
  const renderConversationNodes = (nodes: ConversationNode[], branch = false): ReactNode => (
    <ul className="agent-thread-list">
      {nodes.map((node, index) => {
        const name = node.title || (!node.task ? t("父对话（名称不可用）", "Unnamed parent")
          : project.is_standalone && !branch
            ? title
            : `${branch ? t("分支对话", "Branch") : threadKind} ${String(index + 1).padStart(2, "0")}`);
        const task = node.task;
        const taskTone = task ? statusToneClass(task.current_color, task.current_status) : "";
        return <li key={node.key} className="agent-thread-item">
          {task ? <button className="agent-thread-row" type="button" onClick={() => onOpen(project, task)} title={name}>
            <span className={`project-dot ${taskTone}`} />
            <span className="agent-thread-name">{name}</span>
            <span className={`agent-thread-status ${taskTone}`} data-models={task.delegated_models?.length}>{taskStatusText(task, tools)}</span>
          </button> : <div className="agent-thread-row agent-thread-parent" title={t("父对话当前未在监测中，以下分支仍独立监测", "Only the branches below are monitored")}>
            <span aria-hidden="true" /><span className="agent-thread-name">{name}</span><span className="agent-thread-status">{t("未在监测中", "Untracked")}</span>
          </div>}
          {node.children.length > 0 && renderConversationNodes(node.children, true)}
        </li>;
      })}
    </ul>
  );
  const projectTone = statusToneClass(project.current_color, project.current_status, isProjectPresenceOnly(project));

  return (
    <li className="agent-project-item">
      {hasThreadChildren ? (
        <button
          className={threadsExpanded ? "agent-project-row agent-project-row-expandable agent-project-row-open" : "agent-project-row agent-project-row-expandable"}
          type="button"
          onClick={() => setThreadsExpanded((expanded) => !expanded)}
          aria-expanded={threadsExpanded}
          title={t(`${title}，${rowTasks.length} 个${threadKind}，点击${threadToggleAction}`, `${title} · ${rowTasks.length} ${rowTasks.length === 1 ? threadKind.toLowerCase() : `${threadKind.toLowerCase()}s`} · ${threadToggleAction}`)}
        >
          <span className={`project-dot ${projectTone}`} />
          <span className="agent-project-name">{title}</span>
          <span className={`agent-project-status ${projectTone}`}>{projectStatusText(project, undefined, tools)}</span>
          <span className="agent-project-expand-hint" aria-hidden="true">
            <span className="agent-project-count">{rowTasks.length}</span>
            <ChevronIcon open={threadsExpanded} />
          </span>
        </button>
      ) : (
        <button className="agent-project-row" type="button" onClick={() => onOpen(project, directTask)} title={directTitle && directTitle !== title ? `${title} · ${directTitle}` : title}>
          <span className={`project-dot ${projectTone}`} />
          <span className="agent-project-name">{directLabel}</span>
          <span className={`agent-project-status ${projectTone}`} data-models={statusTask?.delegated_models?.length}>{projectStatusText(project, statusTask, tools)}</span>
        </button>
      )}
      {hasThreadChildren && threadsExpanded && (conversationRoots?.length ? renderConversationNodes(conversationRoots) : (
        <ul className="agent-thread-list">
          {displayedThreads.map((task) => {
            const threadName = threadDisplayName(task, displayNumbers, threadKind);
            const threadTitle = task.last_message ? threadName + t("：", " · ") + taskStatusText(task, tools) : threadName;
            const taskTone = statusToneClass(task.current_color, task.current_status);
            return (
              <li key={task.task_id} className="agent-thread-item">
                <button
                  className="agent-thread-row"
                  type="button"
                  onClick={() => onOpen(project, task)}
                  title={threadTitle}
                >
                  <span className={`project-dot ${taskTone}`} />
                  <span className="agent-thread-name">{threadName}</span>
                  <span className={`agent-thread-status ${taskTone}`} data-models={task.delegated_models?.length}>
                    {taskStatusText(task, tools)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ))}
    </li>
  );
}

export function AgentGroupCard({
  tools = listToolDescriptors(),
  group,
  expanded,
  onToggle,
  onDismiss,
  onAckRecovery,
  onOpenProject,
}: {
  tools?: readonly ToolDescriptor[];
  group: AgentGroup;
  expanded: boolean;
  onToggle: (agent: string) => void;
  onDismiss: (agent: string) => void;
  onAckRecovery: (agent: string) => void;
  onOpenProject: (project: AgentProject, task?: DesktopTask) => void;
}) {
  const projectCount = group.projects.length;
  const hasProjects = projectCount > 0;
  const isQuotaMuted = group.quota_muted === true;
  const isQuotaRecovered = group.quota_phase === "quota_recovered";
  const opened = groupShowsOpened(group);
  const projectPresenceOnly = hasProjects && opened;
  const detailsExpanded = hasProjects && expanded;
  const showIssue = detailsExpanded && group.current_color === "red" && !isQuotaMuted;
  const issueTitle = statusDisplayText(group.current_status);
  const badge = group.quota ? quotaBadge(group.quota) : null;
  const issueDetail = issueDetailText(
    group.current_status, group.last_message, badge?.title, group.diagnostic_code, group.label,
  );
  const [showSecondaryQuota, setShowSecondaryQuota] = useState(false);
  const quotaLabel = badge?.label ?? group.quota_message;
  const groupTone = isQuotaMuted
    ? "status-muted"
    : isQuotaRecovered && group.current_color === "green"
      ? "status-blue"
      : statusToneClass(
          group.current_color,
          group.current_status,
          (!hasProjects && !quotaLabel) || projectPresenceOnly,
        );
  const statusLabel = isQuotaRecovered && group.current_color === "green"
    ? t("额度已恢复", "Restored")
    : isQuotaMuted
      ? statusSummaryText("red", group.current_status)
      : opened
        ? t("已打开", "Open")
        : statusSummaryText(group.current_color, group.current_status);
  const canDismiss = isToolGroupAgent(group.agent, tools);
  const handleSummaryClick = () => {
    if (isQuotaRecovered && isToolGroupAgent(group.agent, tools)) {
      onAckRecovery(group.agent);
    }
    if (hasProjects) {
      onToggle(group.agent);
    }
  };
  const allStandalone = hasProjects && group.projects.every(project => project.is_standalone);
  const anyStandalone = hasProjects && group.projects.some(project => project.is_standalone);
  const groupCountLabel = allStandalone
    ? (() => {
      const kind = findToolDescriptor(group.agent, tools)?.thread_kind ?? "conversation";
      const [zh, en] = threadLabels[kind];
      return `${projectCount}${t(` 个${zh}`, projectCount === 1 ? ` ${en.toLowerCase()}` : ` ${en.toLowerCase()}s`)}`;
    })()
    : anyStandalone
      ? `${projectCount}${t(" 项", projectCount === 1 ? " item" : " items")}`
      : `${projectCount}${t(" 个项目", projectCount === 1 ? " project" : " projects")}`;
  const summaryInteractive = hasProjects || isQuotaRecovered;
  const summaryTitle = isQuotaRecovered
    ? t(`${group.label} 额度已恢复可用，点击确认`, `${group.label} quota restored. Click to dismiss.`)
    : isQuotaMuted
      ? t(`${group.label} 额度已耗尽，已自动降噪静音${badge?.title ? `\n${badge.title}` : ""}`, `${group.label} quota exhausted. Muted.${badge?.title ? `\n${badge.title}` : ""}`)
      : (!hasProjects && !quotaLabel) || projectPresenceOnly
        ? t("仅确认工具或项目已打开，尚未收到任务状态；不代表空闲", "The tool or project is open. Waiting for task status.")
        : undefined;

  return (
    <article
      className={[
        "project-card",
        "agent-card",
        detailsExpanded ? "project-card-expanded" : "",
        isQuotaMuted ? "agent-card-quota-muted" : "",
        isQuotaRecovered ? "agent-card-quota-recovered" : "",
      ].filter(Boolean).join(" ")}
    >
      <div className="agent-header-row">
        <button
          className={`project-summary agent-summary${quotaLabel ? " with-quota" : ""}`}
          type="button"
          onClick={summaryInteractive ? handleSummaryClick : undefined}
          onMouseEnter={() => { if (badge?.secondarySummary) setShowSecondaryQuota(true); }}
          onMouseLeave={() => setShowSecondaryQuota(false)}
          onMouseDown={() => setShowSecondaryQuota(false)}
          onFocus={() => { if (badge?.secondarySummary) setShowSecondaryQuota(true); }}
          onBlur={() => setShowSecondaryQuota(false)}
          aria-expanded={hasProjects ? detailsExpanded : undefined}
          aria-disabled={!summaryInteractive}
          title={summaryTitle}
        >
          <span className={`project-dot ${groupTone}`} />
          <span className="project-name agent-title">
            <span className="agent-title-text">{group.label}</span>
            {quotaLabel && (
              <span
                className={`agent-quota-badge ${isQuotaMuted ? "quota_muted" : (group.quota?.status ?? "")}`}
                title={badge?.secondarySummary ? undefined : (badge?.title ?? quotaLabel)}
              >
                {badge?.recovery ? <>
                  {badge.remaining && <span className="quota-remaining">{badge.remaining}</span>}
                  <span className="quota-reset">{badge.recovery}</span>
                </> : <span className="quota-remaining">{quotaLabel}</span>}
                {badge?.secondaryAlert && (
                  <span
                    className={`quota-secondary-dot ${badge.secondaryAlert}`}
                    aria-label={
                      badge.secondaryAlert === "exhausted"
                        ? t("第三方模型额度已用尽", "Third-party quota used up")
                        : badge.secondaryAlert === "limited"
                          ? t("第三方模型额度接近上限", "Third-party quota running low")
                          : t("第三方模型有可用额度", "Third-party quota available")
                    }
                    role="img"
                  />
                )}
                {showSecondaryQuota && badge?.secondarySummary && (
                  <span className={`quota-secondary-inline ${badge.secondaryAlert ?? ""}`}>
                    {badge.secondarySummary}
                  </span>
                )}
              </span>
            )}
          </span>
          <span className={`project-status ${groupTone}`}>{statusLabel}</span>
          {hasProjects && <span className="project-time">{groupCountLabel}</span>}
          {hasProjects && <ChevronIcon open={detailsExpanded} />}
        </button>
        {canDismiss && (
          <button
            className="agent-dismiss-button"
            type="button"
            onClick={() => onDismiss(group.agent)}
            aria-label={t(`忽略 ${group.label} 当前状态`, `Clear ${group.label} from panel`)}
            title={t(
              `清除 ${group.label} 当前卡片与提醒（不会关闭原 AI 工具，有新动态时重新出现）`,
              `Clear ${group.label} cards and current alerts from the panel (keeps the app running; reappears on new activity)`,
            )}
          >
            <DismissIcon />
          </button>
        )}
      </div>

      {showIssue && (
        <div className="issue-panel">
          <span className="issue-icon">
            <AlertIcon />
          </span>
          <div className="issue-copy">
            <strong>{issueTitle}</strong>
            <span>{issueDetail}</span>
          </div>
        </div>
      )}

      {detailsExpanded && (
        <div className="agent-panel">
          <ul>
            {group.projects.map((project) => (
              <AgentProjectRow
                tools={tools}
                key={project.display_id}
                project={project}
                onOpen={(selectedProject, task) => {
                  if (isQuotaRecovered && isToolGroupAgent(group.agent, tools)) {
                    onAckRecovery(group.agent);
                  }
                  onOpenProject(selectedProject, task);
                }}
              />
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

export function backendNoticeFor(status: string | null) {
  if (!status) return null;
  const notices: Record<string, string> = {
    "unreadable": t("无法读取后台监测状态", "Can’t read service status"),
    "runtime-unavailable": t("无法启动当前版本的后台运行环境", "Can’t start the bundled runtime"),
    "port-occupied": t("本地端口由其他进程占用，正在等待释放", "Waiting for the local port to become available"),
    "config-corrupt": t("配置损坏或权限异常，请打开「连接与设置」检查", "Configuration needs repair. Open Connections & Setup."),
    "revocation-unconfirmed": t("撤权后的辅助读取进程尚未确认退出，请点击「重新检查」或重启应用", "Background reader stop could not be confirmed after disconnect. Re-check or restart the app."),
  };
  return notices[status] ?? null;
}

export function BackgroundQuotaStrip({
  tools = listToolDescriptors(),
  quotas,
  toolStates = [],
}: {
  tools?: readonly ToolDescriptor[];
  quotas: PlatformQuota[];
  toolStates?: readonly ToolGroupState[];
}) {
  if (quotas.length === 0) return null;
  const mutedAgents = mutedQuotaAgents(toolStates);
  return (
    <div className="background-quota-strip" role="region" aria-label={t("后台工具剩余额度", "Background quotas")}>
      {quotas.map(q => {
        const shortLabel = findToolDescriptor(q.platform, tools)?.short_label ?? q.platform;
        const badge = quotaBadge(q);
        const isMuted = (q.status === "quota_blocked" || q.status === "quota_limited") && mutedAgents.has(q.platform);
        return (
          <span
            key={q.platform}
            className={`background-quota-item ${isMuted ? "quota_muted" : q.status}`}
            title={`${shortLabel}${isMuted ? t("（已降噪静音）", " (muted)") : ""}\n${badge.title}`}
          >
            {shortLabel} {badge.label}
          </span>
        );
      })}
    </div>
  );
}

export function DashboardPanel({
  breakControls,
  tools = listToolDescriptors(),
  activeColor,
  daemonConnected,
  syncing = false,
  visibleAgentGroups,
  backgroundQuotas,
  toolStates,
  collapsedAgents,
  transportNotice,
  backendNotice,
  jumpNotice,
  updateVersion,
  onOpenSetup,
  onFetchProjects,
  onExitApp,
  onToggleAgent,
  onDismissAgent,
  onAckRecovery,
  onOpenProject,
}: {
  breakControls?: ReactNode;
  tools?: readonly ToolDescriptor[];
  activeColor: SignalColor;
  daemonConnected: boolean;
  syncing?: boolean;
  visibleAgentGroups: AgentGroup[];
  backgroundQuotas: PlatformQuota[];
  toolStates: readonly ToolGroupState[];
  collapsedAgents: Set<string>;
  transportNotice: string | null;
  backendNotice: string | null;
  jumpNotice?: string | null;
  updateVersion?: string | null;
  onOpenSetup?: () => void;
  onFetchProjects: () => void;
  onExitApp: () => void;
  onToggleAgent: (agent: string) => void;
  onDismissAgent: (agent: string) => void;
  onAckRecovery: (agent: string) => void;
  onOpenProject: (project: AgentProject, task?: DesktopTask) => void;
}) {
  return (
    <section className="dashboard-panel" aria-label={t("项目状态总览", "Project status")}>
      <header className="dashboard-header">
        <div>
          <h1>Coding Lights</h1>
        </div>
        <div className="toolbar">
          <LanguagePicker />
          {onOpenSetup && (
            <button className="toolbar-pill" type="button" onClick={onOpenSetup} aria-label={t("连接设置", "Connections & setup")} title={t("连接设置", "Setup")}>
              <SettingsIcon />
              <span>{t("设置", "Setup")}</span>
            </button>
          )}
          <button className="toolbar-pill" type="button" onClick={onFetchProjects} aria-label={t("同步", "Sync")} title={t("同步", "Sync")}>
            <RefreshIcon />
            <span>{t("同步", "Sync")}</span>
          </button>
          <button className="toolbar-pill" type="button" onClick={onExitApp} aria-label={t("退出 Coding Lights", "Quit Coding Lights")} title={t("退出", "Quit")}>
            <PowerIcon />
            <span>{t("退出", "Quit")}</span>
          </button>
        </div>
      </header>

      {!daemonConnected && !backendNotice && (
        <div className="daemon-alert" role="alert">
          <span className="daemon-alert-icon"><AlertIcon /></span>
          <span>
            <strong>{t("监测服务异常", "Service error")}</strong>
            <small>{transportNotice ?? t("当前项目状态暂未更新", "Project status may be out of date")}</small>
          </span>
        </div>
      )}

      {backendNotice && (
        <div className="daemon-alert" role="alert">
          <span className="daemon-alert-icon"><AlertIcon /></span>
          <span><strong>{t("后台监测异常", "Monitor error")}</strong><small>{backendNotice}</small></span>
        </div>
      )}
      {updateVersion && onOpenSetup && (
        <button
          type="button"
          className="panel-update-bar"
          onClick={onOpenSetup}
        >
          <span>{t(`发现新版本 ${updateVersion}`, `Update available · ${updateVersion}`)}</span>
          <span className="panel-update-cta">{t("前往更新 →", "Update →")}</span>
        </button>
      )}
      {jumpNotice && (
        <div className="jump-notice" role="status" aria-live="polite" title={jumpNotice}>
          {jumpNotice}
        </div>
      )}
      <div className="project-list">
        {visibleAgentGroups.length === 0 ? (
          <div className="empty-state">
            {syncing ? (
              <>
                <span className="project-dot status-idle" />
                <strong>{t("正在同步最新状态…", "Syncing latest status…")}</strong>
                <span>{t("权限变更后正在刷新当前视图。", "Refreshing view after authorization update.")}</span>
              </>
            ) : (
              <>
                <span className={`project-dot status-${activeColor}`} />
                <strong>{daemonConnected ? t("暂无监控项目", "No projects yet") : t("监测服务未就绪", "Monitoring offline")}</strong>
                <span>{daemonConnected ? t("启动 AI coding 工具后会自动同步。", "Open a coding tool to sync.") : t("监测服务启动后会自动恢复同步。", "Sync resumes automatically once monitoring starts.")}</span>
              </>
            )}
          </div>
        ) : (
          visibleAgentGroups.map((group) => (
            <AgentGroupCard
              tools={tools}
              key={group.agent}
              group={group}
              expanded={!collapsedAgents.has(group.agent)}
              onToggle={onToggleAgent}
              onDismiss={onDismissAgent}
              onAckRecovery={onAckRecovery}
              onOpenProject={onOpenProject}
            />
          ))
        )}
      </div>
      <BackgroundQuotaStrip tools={tools} quotas={backgroundQuotas} toolStates={toolStates} />
      {breakControls}
    </section>
  );
}
