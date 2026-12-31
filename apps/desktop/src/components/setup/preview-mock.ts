import {
  MANAGED_HOSTS,
  type ConnectionPreview,
  type ConnectionRequest,
  type LiveSignalSummary,
  type ManagedHost,
  type SetupStatus,
  type UpdateStatus,
} from "../../setup-connections.ts";

export const DEFAULT_PREVIEW_STATUS: SetupStatus = {
  state: "needs_setup",
  enabled_hosts: [],
  bundled_app: true,
  detail: null,
};

export function previewStatusFromQuery(): SetupStatus {
  if (typeof window === "undefined") return DEFAULT_PREVIEW_STATUS;
  const query = new URLSearchParams(window.location.search);
  const stateParam = query.get("setupPreview");
  if (
    stateParam === "needs_setup"
    || stateParam === "ready"
    || stateParam === "corrupt_config"
    || stateParam === "running_from_dmg"
  ) {
    const hostsParam = query.get("setupHosts");
    const parsedHosts: ManagedHost[] = hostsParam
      ? hostsParam
          .split(",")
          .filter((item): item is ManagedHost => (MANAGED_HOSTS as readonly string[]).includes(item))
      : stateParam === "ready"
        ? [...MANAGED_HOSTS]
        : [];
    return {
      ...DEFAULT_PREVIEW_STATUS,
      state: stateParam,
      enabled_hosts: parsedHosts,
      detail: stateParam === "corrupt_config" ? "invalid connections configuration" : null,
    };
  }
  return DEFAULT_PREVIEW_STATUS;
}

export function previewLiveSignalFromQuery(): LiveSignalSummary | null {
  if (typeof window === "undefined") return null;
  const query = new URLSearchParams(window.location.search);
  if (query.get("setupPreview") !== "ready") return null;
  const live = query.get("setupLive");
  if (live === "green") {
    return {
      connected: true,
      monitoringIncomplete: false,
      monitoringReady: true,
      monitoringIssues: [],
      globalColor: "green",
      hosts: {
        claude: { observed: true, activeCount: 1, attentionCount: 0, color: "green", degraded: false },
        codex: { observed: true, activeCount: 1, attentionCount: 0, color: "green", degraded: false },
        antigravity: { observed: true, activeCount: 1, attentionCount: 0, color: "green", degraded: false },
        "grok-build": { observed: true, activeCount: 0, attentionCount: 0, color: "green", degraded: false },
      },
    };
  }
  if (live === "yellow") {
    return {
      connected: true,
      monitoringIncomplete: false,
      monitoringReady: true,
      monitoringIssues: [],
      globalColor: "yellow",
      hosts: {
        claude: { observed: true, activeCount: 0, attentionCount: 1, color: "yellow", degraded: false },
        codex: { observed: true, activeCount: 1, attentionCount: 0, color: "green", degraded: false },
        antigravity: { observed: true, activeCount: 0, attentionCount: 0, color: "green", degraded: false },
        "grok-build": { observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
      },
    };
  }
  if (live === "waiting") {
    return {
      connected: true,
      monitoringIncomplete: false,
      monitoringReady: true,
      monitoringIssues: [],
      globalColor: "green",
      hosts: {
        claude: { observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
        codex: { observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
        antigravity: { observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
        "grok-build": { observed: false, activeCount: 0, attentionCount: 0, color: "idle", degraded: false },
      },
    };
  }
  return null;
}

export function previewBackendStatusFromQuery(): string | null {
  if (typeof window === "undefined") return null;
  const query = new URLSearchParams(window.location.search);
  return query.get("setupBackend");
}

export function previewUpdateStatusFromQuery(): UpdateStatus {
  const fallback: UpdateStatus = {
    current_version: "1.0.0",
    latest_version: null,
    update_available: false,
    auto_check: false,
    checking: false,
    last_error: null,
    checked_at_ms: null,
    releases_url: "https://github.com/xiaoxiao-builds/coding-lights/releases/latest",
  };
  if (typeof window === "undefined") return fallback;
  const query = new URLSearchParams(window.location.search);
  const nextVersion = query.get("setupUpdate");
  if (nextVersion && /^v?\d+\.\d+\.\d+$/u.test(nextVersion)) {
    const normalized = nextVersion.startsWith("v") ? nextVersion : `v${nextVersion}`;
    return {
      ...fallback,
      latest_version: normalized,
      update_available: normalized !== "v1.0.0",
      checked_at_ms: Date.now(),
    };
  }
  return fallback;
}

export function buildBrowserMockPreview(
  request: ConnectionRequest,
  current: SetupStatus,
): ConnectionPreview {
  if (request.action === "prepare_uninstall") {
    return {
      target_files: [
        "<support>/connections.json",
        "<support>/native-hook-bin/coding-lights-native-helper",
        "<support>/connection-transactions/",
        "~/.claude/settings.json",
        "~/.codex/hooks.json",
        "~/.gemini/config/hooks.json",
        "~/.cursor/hooks.json",
      ],
      plan: [
        { code: "uninstall_all_hooks" },
        { code: "remove_unused_helper" },
      ],
      hosts: MANAGED_HOSTS.map((host) => ({
        host,
        managed_hooks: current.enabled_hosts.includes(host),
        third_party_hooks: host === "claude",
      })),
      conflicts: [],
      recovery_required: false,
      codex_trust_required: false,
      confirmation_token: "browser-preview-token",
    };
  }
  if (request.action === "enable_quota" || request.action === "disable_quota") {
    const enabling = request.action === "enable_quota";
    const targetFiles = request.host === "claude"
      ? ["<support>/runtime.json", "<support>/connection-transactions/", "~/.claude/settings.json"]
      : request.host === "antigravity"
        ? ["<support>/runtime.json", "<support>/connection-transactions/", "~/.gemini/antigravity-cli/settings.json"]
        : ["<support>/runtime.json", "<support>/connection-transactions/"];
    return {
      target_files: targetFiles,
      plan: [{ code: enabling ? "enable_host_quota" : "disable_host_quota", host: request.host }],
      hosts: [
        {
          host: request.host,
          managed_hooks: current.enabled_hosts.includes(request.host),
          third_party_hooks: false,
        },
      ],
      conflicts: [],
      recovery_required: false,
      codex_trust_required: false,
      confirmation_token: "browser-preview-token",
    };
  }
  const installing = request.action === "connect" || request.action === "repair";
  const hostFile = request.host === "claude"
    ? "~/.claude/settings.json"
    : request.host === "codex"
      ? "~/.codex/hooks.json"
      : request.host === "antigravity"
        ? "~/.gemini/config/hooks.json"
        : "~/.cursor/hooks.json";
  return {
    target_files: [
      "<support>/connections.json",
      "<support>/native-hook-bin/coding-lights-native-helper",
      "<support>/connection-transactions/",
      hostFile,
    ],
    plan: installing
      ? [
          { code: "install_hooks" },
          { code: "enable_local_metadata" },
          ...(request.host === "codex" ? [{ code: "codex_trust_required" as const }] : []),
        ]
      : [
          { code: "disconnect_host_hooks" },
          { code: "remove_unused_helper" },
        ],
    hosts: [
      {
        host: request.host,
        managed_hooks: current.enabled_hosts.includes(request.host),
        third_party_hooks: request.host === "claude",
      },
    ],
    conflicts: [],
    recovery_required: false,
    codex_trust_required: installing && request.host === "codex",
    confirmation_token: "browser-preview-token",
  };
}
