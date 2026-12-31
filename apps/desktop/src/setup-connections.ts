import { BUILTIN_HOST_LANES, builtinHostByLane } from "./builtin-hosts.ts";
import type { BuiltinHostLane, MonitoringIssue, SetupWindowView, SignalColor } from "./generated/protocol.ts";
import { hasRedMonitoringIssue, isAwaitingInitialSample } from "./engine-ipc.ts";

export type SetupState = "needs_setup" | "ready" | "corrupt_config" | "running_from_dmg";
export const MANAGED_HOSTS = BUILTIN_HOST_LANES;
export type ManagedHost = BuiltinHostLane;
export type ConnectionAction =
  | "connect"
  | "repair"
  | "disconnect"
  | "enable_quota"
  | "disable_quota"
  | "prepare_uninstall";
export type LoginItemStatus = "enabled" | "requires_approval" | "disabled" | "unavailable";

export interface QuotaFlags {
  claude: boolean;
  codex: boolean;
  antigravity: boolean;
}

export interface CustomConnectorInfo {
  id: string;
  name: string;
}

export interface SetupCapabilities {
  detected_hosts: ManagedHost[];
  quota_enabled: QuotaFlags;
  login_item: LoginItemStatus;
  custom_connectors?: CustomConnectorInfo[];
  connect_cli_path?: string | null;
}

export interface UpdateStatus {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  auto_check: boolean;
  checking: boolean;
  last_error: string | null;
  checked_at_ms: number | null;
  releases_url: string;
}

export const DEFAULT_CONNECT_CLI_PATH =
  "/Applications/Coding Lights.app/Contents/Resources/runtime/connect";

export function resolveConnectCliPath(capabilities: SetupCapabilities | null | undefined): string {
  const value = capabilities?.connect_cli_path?.trim();
  return value ? value : DEFAULT_CONNECT_CLI_PATH;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildConnectGuideCommand(connectCliPath: string): string {
  return `${shellQuote(connectCliPath)} guide`;
}

export function buildCustomAgentPrompt(connectCliPath: string, lang: "zh" | "en"): string {
  const quoted = shellQuote(connectCliPath);
  if (lang === "zh") {
    return [
      "请帮我把当前这个 AI 工具接入本机的 Coding Lights 桌面信号灯：",
      `1. 先运行 \`${quoted} guide\` 查看本机连接器协议与安全边界；`,
      "2. 请结合该工具当前的 Hook、插件或事件回调能力，使用 `draft`、`check`、`sender` 生成只含结构化状态与项目路径的映射（绝不读取提示词、回复正文或源码，绝不阻塞主工具）；",
      "3. 写入本机配置或执行 `enable` 前，先向我列出涉及的文件和变更内容，等我确认后再执行；",
      "4. 完成后提醒我回到 Coding Lights「连接设置」点击「重新检查」即可立即生效。",
    ].join("\n");
  }
  return [
    "Help me connect this AI coding tool to Coding Lights on my Mac:",
    `1. Run \`${quoted} guide\` to read the local connector protocol and safety rules.`,
    "2. Using this tool's hooks, plugins, or event callbacks, use `draft`, `check`, and `sender` to create a structured status-only mapping (never read prompts, replies, or source code, and never block the host tool).",
    "3. Show me the exact files and changes for approval before writing or running `enable`.",
    "4. Once enabled, remind me to click \"Re-check\" in Coding Lights Connection Settings to activate it.",
  ].join("\n");
}

export function hostSupportsQuota(host: ManagedHost): boolean {
  return builtinHostByLane(host)?.quota !== undefined;
}

export function hostDisplayName(host: ManagedHost): string {
  return builtinHostByLane(host)?.setup_display_name ?? host;
}

export function hostQuotaEnabled(host: ManagedHost, flags: QuotaFlags | null | undefined): boolean {
  if (!flags || !hostSupportsQuota(host)) return false;
  return flags[host as keyof QuotaFlags] === true;
}

export interface SetupStatus {
  state: SetupState;
  enabled_hosts: ManagedHost[];
  custom_connectors?: CustomConnectorInfo[];
  bundled_app: boolean;
  detail: string | null;
}

export type ConnectionRequest =
  | {
      action: "connect" | "repair" | "disconnect" | "enable_quota" | "disable_quota";
      host: ManagedHost;
    }
  | {
      action: "prepare_uninstall";
    };

export interface HostPreview {
  host: ManagedHost;
  managed_hooks: boolean;
  third_party_hooks: boolean;
}

export type ConnectionCode =
  | "recover_interrupted"
  | "replace_invalid_authorization"
  | "replace_invalid_runtime_config"
  | "update_helper_with_backup"
  | "install_hooks"
  | "enable_local_metadata"
  | "codex_trust_required"
  | "uninstall_all_hooks"
  | "disable_custom_connectors"
  | "disconnect_host_hooks"
  | "check_other_hosts"
  | "remove_unused_helper"
  | "enable_host_quota"
  | "disable_host_quota"
  | "custom_status_line_preserved"
  | "conflicting_host_hooks"
  | "conflicting_antigravity_cli_status_line"
  | "missing_codex_receipt"
  | "review_host_hooks"
  | "review_antigravity_cli_status_line"
  | "remove_login_item_manually"
  | "monitoring_not_confirmed_stopped"
  | "review_helper_references"
  | "helper_verification_failed"
  | "host_settings_changed_during_removal"
  | "hooks_installed"
  | "host_disconnected"
  | "authorization_revoked_review_hooks"
  | "host_quota_enabled"
  | "host_quota_disabled"
  | "unsupported_platform"
  | "use_setup_window"
  | "use_prepare_uninstall"
  | "move_off_dmg"
  | "invalid_host_for_action"
  | "unsupported_quota_host"
  | "connect_host_before_quota"
  | "invalid_connections_config"
  | "invalid_runtime_config"
  | "interrupted_rolled_back"
  | "unsafe_paths"
  | "files_or_confirmation_changed"
  | "settings_changed_or_unclear"
  | "helper_integrity_failed"
  | "operation_interrupted"
  | "login_item_installed_app_only"
  | "login_item_requires_macos_13"
  | "login_item_enable_failed"
  | "login_item_disable_failed";

export interface ConnectionNotice {
  code: ConnectionCode;
  host?: ManagedHost;
}

export function connectionNoticeKey(notice: ConnectionNotice): string {
  return notice.host ? `${notice.code}:${notice.host}` : notice.code;
}

export interface ConnectionPreview {
  target_files: string[];
  plan: ConnectionNotice[];
  hosts: HostPreview[];
  conflicts: ConnectionNotice[];
  recovery_required: boolean;
  codex_trust_required: boolean;
  confirmation_token: string | null;
}

export interface ConnectionApplied {
  status: SetupStatus;
  summary: ConnectionNotice;
  codex_trust_required: boolean;
  manual_steps: ConnectionNotice[];
}

export interface UninstallReport {
  status: SetupStatus;
  cleaned_hosts: ManagedHost[];
  helper_removed: boolean;
  manual_steps: ConnectionNotice[];
  safe_to_trash: boolean;
}

export interface LiveHostSignal {
  ready?: boolean;
  observed: boolean;
  activeCount: number;
  attentionCount: number;
  color: SignalColor | "idle";
  degraded?: boolean;
}

export interface LiveSignalSummary {
  connected: boolean;
  monitoringIncomplete: boolean;
  monitoringReady?: boolean;
  monitoringIssues?: MonitoringIssue[];
  globalColor: SignalColor | null;
  hosts: Record<ManagedHost, LiveHostSignal>;
}

export type InvokeLike = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export function setupSessionKeyFor(status: SetupStatus | null | undefined): string | null {
  if (!status || status.state !== "ready") return null;
  const hosts = (status.enabled_hosts ?? []).join(",");
  const connectors = status.custom_connectors ?? [];
  return connectors.length > 0
    ? `ready:${hosts}|custom:${JSON.stringify(connectors.map((item) => [item.id, item.name]))}`
    : `ready:${hosts}`;
}

export function normalizeConnectionRequest(request: ConnectionRequest): Record<string, unknown> {
  if (request.action === "prepare_uninstall") {
    return { action: "prepare_uninstall" };
  }
  return {
    action: request.action,
    host: request.host,
  };
}

export function canSubmitConnectionPreview(
  preview: ConnectionPreview | null | undefined,
  busy: boolean,
): boolean {
  return !busy
    && Boolean(preview)
    && typeof preview?.confirmation_token === "string"
    && preview.confirmation_token.length > 0;
}

export async function previewConnection(
  request: ConnectionRequest,
  invokeFn: InvokeLike,
): Promise<ConnectionPreview> {
  return invokeFn<ConnectionPreview>("preview_connection", {
    request: normalizeConnectionRequest(request),
  });
}

export async function applyConnection(
  request: ConnectionRequest,
  confirmationToken: string,
  invokeFn: InvokeLike,
): Promise<ConnectionApplied> {
  if (request.action === "prepare_uninstall") {
    throw new Error("Use prepare_uninstall for removal.");
  }
  if (!confirmationToken) {
    throw new Error("Preview confirmation is required before applying changes.");
  }
  return invokeFn<ConnectionApplied>("apply_connection", {
    request: normalizeConnectionRequest(request),
    confirmation_token: confirmationToken,
  });
}

export async function prepareUninstall(
  confirmationToken: string,
  invokeFn: InvokeLike,
): Promise<UninstallReport> {
  if (!confirmationToken) {
    throw new Error("Preview confirmation is required before uninstall cleanup.");
  }
  return invokeFn<UninstallReport>("prepare_uninstall", {
    confirmation_token: confirmationToken,
  });
}

export async function getSetupCapabilities(invokeFn: InvokeLike): Promise<SetupCapabilities> {
  return invokeFn<SetupCapabilities>("get_setup_capabilities");
}

export async function setLoginItemEnabled(
  enabled: boolean,
  invokeFn: InvokeLike,
): Promise<LoginItemStatus> {
  return invokeFn<LoginItemStatus>("set_login_item_enabled", { enabled });
}

export async function getUpdateStatus(invokeFn: InvokeLike): Promise<UpdateStatus> {
  return invokeFn<UpdateStatus>("get_update_status");
}

export async function setAutoUpdateCheck(
  enabled: boolean,
  invokeFn: InvokeLike,
): Promise<UpdateStatus> {
  return invokeFn<UpdateStatus>("set_auto_update_check", { enabled });
}

export async function checkForUpdates(invokeFn: InvokeLike): Promise<UpdateStatus> {
  return invokeFn<UpdateStatus>("check_for_updates");
}

export async function openReleasesPage(invokeFn: InvokeLike): Promise<void> {
  await invokeFn<void>("open_releases_page");
}

function emptyHostSignal(): LiveHostSignal {
  return { ready: false, observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false };
}

function emptyHostSignals(): Record<ManagedHost, LiveHostSignal> {
  return Object.fromEntries(MANAGED_HOSTS.map((host) => [host, emptyHostSignal()])) as Record<ManagedHost, LiveHostSignal>;
}

/**
 * Projects the minimal, least-privilege Rust `SetupWindowView` directly into `LiveSignalSummary`.
 * Preserves per-host degradation attribution so one failing host never false-blames healthy hosts!
 */
export function summarizeSetupView(view: SetupWindowView | null): LiveSignalSummary {
  if (!view || !view.server_ready) {
    return {
      connected: false,
      monitoringIncomplete: false,
      monitoringReady: false,
      monitoringIssues: [],
      globalColor: null,
      hosts: emptyHostSignals(),
    };
  }
  const issues = Array.isArray(view.monitoring_issues) ? view.monitoring_issues : [];
  const redIssue = hasRedMonitoringIssue(issues);
  const awaiting = isAwaitingInitialSample(issues);
  const hosts = emptyHostSignals();
  for (const entry of view.host_signals ?? []) {
    if ((MANAGED_HOSTS as readonly string[]).includes(entry.lane)) {
      hosts[entry.lane] = {
        ready: entry.ready,
        observed: entry.observed,
        activeCount: entry.active_count,
        attentionCount: entry.attention_count,
        color: entry.color ?? "idle",
        degraded: entry.degraded,
      };
    }
  }
  const globalColor: SignalColor | null = redIssue
    ? "red"
    : awaiting && view.global_color === "green"
      ? null
      : view.global_color;
  return {
    connected: true,
    monitoringIncomplete: redIssue,
    monitoringReady: view.monitoring_ready,
    monitoringIssues: issues,
    globalColor,
    hosts,
  };
}

export function errorText(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}
