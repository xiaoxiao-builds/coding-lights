import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { languageSnapshot, subscribeLanguage, t } from "../language";
import { notifyFrontendReady } from "../break-config";
import {
  createEngineViewSubscription,
  formatRedactedDiagnosticsText,
  monitoringIssuesNotice,
} from "../engine-ipc";
import type { EngineViewSubscription } from "../engine-ipc";
import type { RedactedDiagnostics, SetupWindowView, SnapshotVersion } from "../generated/protocol";
import { backendNoticeFor } from "./DashboardPanel";
import { LanguagePicker } from "./LanguagePicker";
import {
  applyConnection,
  buildConnectGuideCommand,
  canSubmitConnectionPreview,
  checkForUpdates,
  connectionNoticeKey,
  errorText,
  getSetupCapabilities,
  getUpdateStatus,
  hostDisplayName,
  MANAGED_HOSTS,
  openReleasesPage,
  prepareUninstall,
  previewConnection,
  resolveConnectCliPath,
  setAutoUpdateCheck,
  setLoginItemEnabled,
  setupSessionKeyFor,
  summarizeSetupView,
  type ConnectionAction,
  type ConnectionApplied,
  type ConnectionNotice,
  type ConnectionRequest,
  type CustomConnectorInfo,
  type LiveSignalSummary,
  type ManagedHost,
  type SetupCapabilities,
  type SetupStatus,
  type UninstallReport,
  type UpdateStatus,
} from "../setup-connections";
import { ConnectionDialog } from "./setup/ConnectionDialog";
import { CustomConnectorsModal } from "./setup/CustomConnectorsModal";
import {
  HostDeck,
  SetupTrafficBadge,
  UninstallReportCallout,
  UpdateCallout,
} from "./setup/HostDeck";
import {
  formatConnectionError,
  formatConnectionNotice,
  localizeSetupDetail,
  sameSetupStatus,
  type ConnectionDialogState,
  type PreviewLight,
  type ScopedBackendHealth,
} from "./setup/notices";
import {
  buildBrowserMockPreview,
  DEFAULT_PREVIEW_STATUS,
  previewBackendStatusFromQuery,
  previewLiveSignalFromQuery,
  previewStatusFromQuery,
  previewUpdateStatusFromQuery,
} from "./setup/preview-mock";

export type { ManagedHost, SetupState, SetupStatus } from "../setup-connections";

export function SetupWindow({
  initialStatus,
  initialBackendStatus,
  initialLiveSignal,
}: {
  initialStatus?: SetupStatus | null;
  initialBackendStatus?: string | null;
  initialLiveSignal?: LiveSignalSummary | null;
} = {}) {
  useSyncExternalStore(subscribeLanguage, languageSnapshot, languageSnapshot);
  const dialogTitleId = useId();
  const customDialogTitleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const customDialogRef = useRef<HTMLDialogElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const statusSeqRef = useRef(0);
  const backendSeqRef = useRef(0);
  const dialogIdRef = useRef(0);
  const setupViewSubRef = useRef<EngineViewSubscription | null>(null);
  const previewSeqRef = useRef(0);

  const [sessionState, setSessionState] = useState<{ status: SetupStatus | null; epoch: number }>(() => ({
    status: initialStatus !== undefined ? initialStatus : isTauri() ? null : previewStatusFromQuery(),
    epoch: 0,
  }));
  const status = sessionState.status;
  const sessionEpoch = sessionState.epoch;
  const [listenersReady, setListenersReady] = useState<boolean>(() => !isTauri());
  const [listenerError, setListenerError] = useState(false);
  const [listenerRetryNonce, setListenerRetryNonce] = useState(0);
  const [backendHealth, setBackendHealth] = useState<ScopedBackendHealth | null>(() => {
    const seededStatus = initialStatus !== undefined
      ? initialStatus
      : isTauri()
        ? null
        : previewStatusFromQuery();
    const seededBackend = initialBackendStatus !== undefined
      ? initialBackendStatus
      : isTauri()
        ? null
        : previewBackendStatusFromQuery();
    if (seededBackend === null) return null;
    return { sessionKey: setupSessionKeyFor(seededStatus), status: seededBackend, seq: 0 };
  });
  const [liveSignal, setLiveSignal] = useState<LiveSignalSummary | null>(() => {
    if (initialLiveSignal !== undefined) return initialLiveSignal;
    return isTauri() ? null : previewLiveSignalFromQuery();
  });
  const [liveOffline, setLiveOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [previewLight, setPreviewLight] = useState<PreviewLight>("green");
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [codexTrustNotice, setCodexTrustNotice] = useState(false);
  const [manualSteps, setManualSteps] = useState<ConnectionNotice[]>([]);
  const [uninstallReport, setUninstallReport] = useState<UninstallReport | null>(null);
  const [dialogState, setDialogState] = useState<ConnectionDialogState | null>(null);
  const [customAgentOpen, setCustomAgentOpen] = useState(false);
  const [copiedKind, setCopiedKind] = useState<"prompt" | "cmd" | "diagnostics" | null>(null);
  const [capabilities, setCapabilities] = useState<SetupCapabilities | null>(null);
  const [showOtherHosts, setShowOtherHosts] = useState(false);
  const [loginItemBusy, setLoginItemBusy] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(() =>
    isTauri() ? null : previewUpdateStatusFromQuery(),
  );
  const [updateBusy, setUpdateBusy] = useState(false);
  const capabilitiesSeqRef = useRef(0);

  const setupSessionKey = setupSessionKeyFor(status);
  const statusRef = useRef<SetupStatus | null>(status);
  const setupSessionKeyRef = useRef<string | null>(setupSessionKey);
  const dialogStateRef = useRef<ConnectionDialogState | null>(dialogState);
  const listenersReadyRef = useRef<boolean>(listenersReady);
  listenersReadyRef.current = listenersReady;

  // Keep refs updated synchronously on every state transition so batched React renders
  // never observe a stale statusRef, setupSessionKeyRef, or dialogStateRef between IPC events.
  const commitDialogState = useCallback(
    (
      next:
        | ConnectionDialogState
        | null
        | ((prev: ConnectionDialogState | null) => ConnectionDialogState | null),
    ) => {
      const resolved = typeof next === "function" ? next(dialogStateRef.current) : next;
      dialogStateRef.current = resolved;
      setDialogState(resolved);
    },
    [],
  );
  const commitStatus = useCallback((nextStatus: SetupStatus, bumpEpoch = false) => {
    statusRef.current = nextStatus;
    setupSessionKeyRef.current = setupSessionKeyFor(nextStatus);
    setSessionState((prev) => ({
      status: nextStatus,
      epoch: bumpEpoch ? prev.epoch + 1 : prev.epoch,
    }));
  }, []);

  const bumpSessionEpoch = useCallback(() => {
    setSessionState((prev) => ({ ...prev, epoch: prev.epoch + 1 }));
  }, []);

  const invalidateOpenDialogPreview = useCallback((nextStatus: SetupStatus) => {
    if (nextStatus.state === "running_from_dmg") {
      previewSeqRef.current += 1;
      commitDialogState(null);
      return;
    }
    const openDialog = dialogStateRef.current;
    if (!openDialog || openDialog.applying || (!openDialog.loadingPreview && !openDialog.preview)) {
      return;
    }
    previewSeqRef.current += 1;
    commitDialogState((prev) => {
      if (!prev || prev.applying) return prev;
      if (prev.loadingPreview) {
        return {
          ...prev,
          loadingPreview: false,
          preview: null,
          error: t(
            "连接状态刚刚发生变化，请重新预览。",
            "Setup state changed while previewing. Please preview again.",
          ),
          recoveryNotice: null,
        };
      }
      if (prev.preview) {
        return { ...prev, preview: { ...prev.preview, confirmation_token: null } };
      }
      return prev;
    });
  }, [commitDialogState]);

  const invalidateLiveSession = useCallback(() => {
    backendSeqRef.current += 1;
    setupViewSubRef.current?.dispose();
    setupViewSubRef.current = null;
    setLiveSignal(null);
    setBackendHealth(null);
  }, []);

  const refreshCapabilities = useCallback(async () => {
    if (!isTauri()) return;
    const seq = ++capabilitiesSeqRef.current;
    try {
      const next = await getSetupCapabilities(invoke);
      if (
        capabilitiesSeqRef.current === seq
        && Array.isArray(next?.detected_hosts)
        && next.quota_enabled
        && typeof next.login_item === "string"
      ) {
        setCapabilities(next);
        if (next.login_item === "enabled" || next.login_item === "requires_approval") {
          setUninstallReport(null);
        }
      }
    } catch {
      // Keep existing capabilities if the host command is unavailable in a test shim.
    }
  }, []);

  const readBackendStatusFor = useCallback(async (expectedSessionKey: string | null) => {
    if (!isTauri() || !listenersReadyRef.current || !expectedSessionKey) {
      invalidateLiveSession();
      return;
    }
    const request = ++backendSeqRef.current;
    try {
      const value = await invoke<string>("backend_status");
      if (
        backendSeqRef.current !== request
        || !listenersReadyRef.current
        || setupSessionKeyRef.current !== expectedSessionKey
      ) {
        return;
      }
      const normalized = typeof value === "string" ? value : "unreadable";
      if (normalized === "port-occupied" || normalized === "unreadable") {
        setupViewSubRef.current?.dispose();
        setupViewSubRef.current = null;
        setLiveSignal(null);
      }
      setBackendHealth({ sessionKey: expectedSessionKey, status: normalized, seq: request });
    } catch {
      if (backendSeqRef.current !== request || setupSessionKeyRef.current !== expectedSessionKey) {
        return;
      }
      setupViewSubRef.current?.dispose();
      setupViewSubRef.current = null;
      setLiveSignal(null);
      setBackendHealth({ sessionKey: expectedSessionKey, status: "unreadable", seq: request });
    }
  }, [invalidateLiveSession]);

  useEffect(() => {
    if (status && status.state !== "needs_setup") {
      setPreviewMode(false);
    }
    if (status && status.state === "running_from_dmg") {
      previewSeqRef.current += 1;
      commitDialogState(null);
      setUninstallReport(null);
      setManualSteps([]);
      setActionNotice(null);
    }
    if (status && !status.enabled_hosts.includes("codex")) {
      setCodexTrustNotice(false);
    }
  }, [commitDialogState, status]);

  // Synchronize React dialog state with the native top-layer <dialog> modal API.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (dialogState && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        // Fallback if already open or unsupported in a test DOM shim.
      }
    } else if (!dialogState && dialog.open) {
      dialog.close();
    }
  }, [dialogState]);

  useEffect(() => {
    const dialog = customDialogRef.current;
    if (!dialog) return;
    if (customAgentOpen && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        // Fallback if already open or unsupported in a test DOM shim.
      }
    } else if (!customAgentOpen && dialog.open) {
      try {
        dialog.close();
      } catch {
        // Ignore in non-DOM test shims.
      }
    }
  }, [customAgentOpen]);

  useEffect(() => () => {
    if (copiedTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(copiedTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlistenUpdate: (() => void) | undefined;
    const isValidUpdateStatus = (value: unknown): value is UpdateStatus =>
      Boolean(value && typeof value === "object" && typeof (value as UpdateStatus).current_version === "string");
    void getUpdateStatus(invoke)
      .then((next) => {
        if (active && isValidUpdateStatus(next)) setUpdateStatus(next);
      })
      .catch(() => {});
    void listen<UpdateStatus>("update-status-changed", (event) => {
      if (active && isValidUpdateStatus(event.payload)) {
        setUpdateStatus(event.payload);
      }
    })
      .then((stop) => {
        if (active) unlistenUpdate = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlistenUpdate?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    const readyTimer = typeof window !== "undefined"
      ? window.setTimeout(() => {
          void notifyFrontendReady().catch(() => {});
        }, 0)
      : null;

    let stopSetup: (() => void) | undefined;
    let stopBackend: (() => void) | undefined;

    const loadStatus = async () => {
      const request = ++statusSeqRef.current;
      try {
        const next = await invoke<SetupStatus>("get_setup_status");
        if (active && statusSeqRef.current === request) {
          const changed = !sameSetupStatus(statusRef.current, next);
          commitStatus(next, changed);
          if (changed) {
            invalidateOpenDialogPreview(next);
          }
        }
      } catch {
        if (active && statusSeqRef.current === request) {
          invalidateLiveSession();
          const fallback: SetupStatus = {
            state: "corrupt_config",
            enabled_hosts: [],
            bundled_app: true,
            detail: "setup status unavailable",
          };
          const changed = !sameSetupStatus(statusRef.current, fallback);
          commitStatus(fallback, changed);
          if (changed) {
            invalidateOpenDialogPreview(fallback);
          }
        }
      }
    };

    void Promise.allSettled([
      listen<SetupStatus>("setup-status-changed", (event) => {
        if (!active || !event.payload) return;
        statusSeqRef.current += 1;
        const prevStatus = statusRef.current;
        const nextStatus = event.payload;
        const changed = !sameSetupStatus(prevStatus, nextStatus);
        const currentlyApplying = Boolean(dialogStateRef.current?.applying);
        if (changed) {
          // Immediately revoke cached token/live signal and atomically advance session epoch
          // even if a revoke-and-restore batch returns to the same host before React renders.
          invalidateLiveSession();
          commitStatus(nextStatus, true);
          if (!currentlyApplying) {
            setActionNotice(null);
            setManualSteps([]);
            setUninstallReport(null);
          }
          if (nextStatus.state === "running_from_dmg" || !currentlyApplying) {
            invalidateOpenDialogPreview(nextStatus);
          }
        } else {
          commitStatus(nextStatus, false);
        }
      }),
      listen("backend-status-changed", () => {
        if (!active) return;
        invalidateLiveSession();
        const key = setupSessionKeyRef.current;
        if (key) {
          void readBackendStatusFor(key);
        }
      }),
    ]).then(([setupResult, backendResult]) => {
      const unlistenSetup = setupResult.status === "fulfilled" ? setupResult.value : undefined;
      const unlistenBackend = backendResult.status === "fulfilled" ? backendResult.value : undefined;
      if (!active || !unlistenSetup || !unlistenBackend) {
        unlistenSetup?.();
        unlistenBackend?.();
        if (!active) return;
        listenersReadyRef.current = false;
        setListenersReady(false);
        setListenerError(true);
        invalidateLiveSession();
        void loadStatus();
        return;
      }
      stopSetup = unlistenSetup;
      stopBackend = unlistenBackend;
      listenersReadyRef.current = true;
      setListenersReady(true);
      setListenerError(false);
      void loadStatus();
      void refreshCapabilities();
    });

    return () => {
      active = false;
      if (readyTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(readyTimer);
      }
      setupViewSubRef.current?.dispose();
      setupViewSubRef.current = null;
      stopSetup?.();
      stopBackend?.();
    };
  }, [commitStatus, invalidateLiveSession, invalidateOpenDialogPreview, listenerRetryNonce, readBackendStatusFor, refreshCapabilities]);

  // Bind backend health & live probing strictly to the active authorization session.
  // Any host switch, revocation, or completed apply immediately clears cached tokens,
  // aborts in-flight probes, and forces a fresh backend_status check before probing.
  useEffect(() => {
    if (!isTauri()) return;
    invalidateLiveSession();
    if (!listenersReady || !setupSessionKey) {
      return;
    }
    void readBackendStatusFor(setupSessionKey);
  }, [invalidateLiveSession, listenersReady, readBackendStatusFor, sessionEpoch, setupSessionKey]);

  // Refresh once when a hidden setup window is reopened or focused (zero polling timers).
  useEffect(() => {
    if (!isTauri() || typeof window === "undefined") return;
    const onForeground = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const key = setupSessionKeyRef.current;
      if (!listenersReadyRef.current || !key) return;
      void readBackendStatusFor(key);
    };
    window.addEventListener("focus", onForeground);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onForeground);
    }
    return () => {
      window.removeEventListener("focus", onForeground);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onForeground);
      }
    };
  }, [readBackendStatusFor]);

  const activeBackendHealth = backendHealth && backendHealth.sessionKey === setupSessionKey
    ? backendHealth
    : null;
  const activeBackendStatus = activeBackendHealth?.status ?? null;
  const activeBackendSeq = activeBackendHealth?.seq ?? null;
  const readyServiceNotice = status?.state === "ready"
    ? listenerError
      ? t("状态同步监听未就绪，请点击「重新检查」恢复。", "Status listener is unavailable. Click Re-check to restore.")
      : backendNoticeFor(activeBackendStatus)
    : null;

  // Pure Tauri IPC live subscription:
  // - Subscribes to `engine-snapshot-version` and pulls `get_setup_view` (ZERO daemon tokens / HTTP).
  // - Automatically refreshes on focus/visibility restore and while the setup window stays open!
  useEffect(() => {
    if (!isTauri()) return;
    setupViewSubRef.current?.dispose();
    setupViewSubRef.current = null;

    if (
      !listenersReady
      || !setupSessionKey
      || activeBackendStatus === null
      || activeBackendSeq === null
      || readyServiceNotice
      || activeBackendStatus === "port-occupied"
    ) {
      setLiveSignal(null);
      setLiveOffline(Boolean(readyServiceNotice || activeBackendStatus === "port-occupied"));
      return;
    }

    const capturedSessionKey = setupSessionKey;
    const sub = createEngineViewSubscription<SetupWindowView>({
      listenVersion: (handler) =>
        listen<SnapshotVersion>("engine-snapshot-version", (event) => {
          if (event.payload) handler(event.payload);
        }),
      pull: () => invoke<SetupWindowView | null>("get_setup_view"),
      onView: (view) => {
        if (setupSessionKeyRef.current !== capturedSessionKey) return;
        const summary = summarizeSetupView(view);
        setLiveSignal(summary);
        setLiveOffline(!summary.connected);
      },
      onInvalidate: () => {
        if (setupSessionKeyRef.current !== capturedSessionKey) return;
        setLiveSignal(null);
      },
      onOffline: () => {
        if (setupSessionKeyRef.current !== capturedSessionKey) return;
        setLiveSignal(null);
        setLiveOffline(true);
      },
    });
    setupViewSubRef.current = sub;

    return () => {
      sub.dispose();
      if (setupViewSubRef.current === sub) {
        setupViewSubRef.current = null;
      }
    };
  }, [activeBackendSeq, activeBackendStatus, listenersReady, readyServiceNotice, setupSessionKey]);

  const refreshAuthoritativeState = useCallback(async () => {
    if (!isTauri()) return;
    invalidateLiveSession();
    const startSeq = ++statusSeqRef.current;
    try {
      const next = await invoke<SetupStatus>("recheck_setup_status");
      if (statusSeqRef.current === startSeq || sameSetupStatus(statusRef.current, next)) {
        const changed = !sameSetupStatus(statusRef.current, next);
        statusSeqRef.current += 1;
        commitStatus(next, true);
        if (changed) {
          setUninstallReport(null);
          invalidateOpenDialogPreview(next);
        }
      } else {
        // Always trigger a fresh backend_status check after recheck_setup_status resolves,
        // including when a newer diverging event landed during the recheck.
        bumpSessionEpoch();
      }
      void refreshCapabilities();
    } catch {
      if (statusSeqRef.current === startSeq) {
        invalidateLiveSession();
      }
    }
  }, [bumpSessionEpoch, commitStatus, invalidateLiveSession, invalidateOpenDialogPreview, refreshCapabilities]);

  const handleRecheck = useCallback(async () => {
    if (!isTauri()) {
      setActionNotice(t("预览模式已刷新。", "Preview refreshed."));
      return;
    }
    setBusy(true);
    setActionNotice(null);
    invalidateLiveSession();
    if (!listenersReadyRef.current) {
      setListenerRetryNonce((nonce) => nonce + 1);
      setBusy(false);
      return;
    }
    const startSeq = ++statusSeqRef.current;
    try {
      const next = await invoke<SetupStatus>("recheck_setup_status");
      if (statusSeqRef.current === startSeq || sameSetupStatus(statusRef.current, next)) {
        const changed = !sameSetupStatus(statusRef.current, next);
        statusSeqRef.current += 1;
        commitStatus(next, true);
        if (changed) {
          setUninstallReport(null);
          invalidateOpenDialogPreview(next);
        }
      } else {
        bumpSessionEpoch();
      }
      void refreshCapabilities();
    } catch {
      invalidateLiveSession();
      setActionNotice(t("暂时无法重新检测，请重试。", "Couldn’t re-check configuration. Try again."));
    } finally {
      setBusy(false);
    }
  }, [bumpSessionEpoch, commitStatus, invalidateLiveSession, invalidateOpenDialogPreview, refreshCapabilities]);

  const handleToggleLoginItem = useCallback(async () => {
    if (!isTauri() || !capabilities || capabilities.login_item === "unavailable" || loginItemBusy) {
      return;
    }
    const nextEnabled = capabilities.login_item === "disabled";
    setLoginItemBusy(true);
    setActionNotice(null);
    setUninstallReport(null);
    try {
      const nextStatus = await setLoginItemEnabled(nextEnabled, invoke);
      setCapabilities((prev) => (prev ? { ...prev, login_item: nextStatus } : prev));
    } catch (error) {
      setActionNotice(
        formatConnectionError(
          error,
          t("暂时无法更新开机自启设置，请检查「系统设置 → 登录项」。", "Couldn’t update launch at login. Check System Settings → Login Items."),
        ),
      );
    } finally {
      setLoginItemBusy(false);
    }
  }, [capabilities, loginItemBusy]);

  const handleCheckUpdates = useCallback(async () => {
    if (updateBusy) return;
    if (!isTauri()) {
      setUpdateStatus((prev) => ({
        ...(prev ?? previewUpdateStatusFromQuery()),
        checked_at_ms: Date.now(),
        last_error: null,
      }));
      return;
    }
    setUpdateBusy(true);
    try {
      const next = await checkForUpdates(invoke);
      setUpdateStatus(next);
    } catch {
      setUpdateStatus((prev) => (prev ? { ...prev, checking: false, last_error: "check_failed" } : prev));
    } finally {
      setUpdateBusy(false);
    }
  }, [updateBusy]);

  const handleToggleAutoUpdate = useCallback(async () => {
    const current = updateStatus;
    if (!current || updateBusy) return;
    const nextEnabled = !current.auto_check;
    if (!isTauri()) {
      setUpdateStatus({ ...current, auto_check: nextEnabled });
      return;
    }
    setUpdateBusy(true);
    try {
      const next = await setAutoUpdateCheck(nextEnabled, invoke);
      setUpdateStatus(next);
    } catch {
      setActionNotice(t("暂时无法保存更新检查设置。", "Couldn’t save update check preference."));
    } finally {
      setUpdateBusy(false);
    }
  }, [updateBusy, updateStatus]);

  const handleOpenReleases = useCallback(() => {
    if (!isTauri()) {
      if (typeof window !== "undefined") {
        window.open(
          updateStatus?.releases_url ?? "https://github.com/xiaoxiao-builds/coding-lights/releases/latest",
          "_blank",
          "noopener,noreferrer",
        );
      }
      return;
    }
    void openReleasesPage(invoke).catch(() => {
      setActionNotice(t("暂时无法打开下载页。", "Couldn’t open the Releases page."));
    });
  }, [updateStatus?.releases_url]);

  const handleClose = useCallback(async () => {
    if (!isTauri()) return;
    await invoke("close_setup_window").catch(() => {});
  }, []);

  const handleQuit = useCallback(() => {
    if (!isTauri()) return;
    void invoke("exit_app").catch(() => {});
  }, []);

  const closeDialog = useCallback(() => {
    const current = dialogStateRef.current;
    if (!current || current.applying) return;
    previewSeqRef.current += 1;
    commitDialogState(null);
  }, [commitDialogState]);

  const handleNativeDialogClose = useCallback(() => {
    const dialog = dialogRef.current;
    // Ignore stale queued `close` events from a prior dialog when a newer dialog
    // has already reopened the shared <dialog> element.
    if (dialog?.open) return;
    const active = dialogStateRef.current;
    if (!active) return;
    if (active.applying) {
      try {
        dialog?.showModal();
      } catch {
        // Ignore in non-DOM test shims.
      }
      return;
    }
    previewSeqRef.current += 1;
    commitDialogState(null);
  }, [commitDialogState]);

  const requestPreview = useCallback(
    async (action: ConnectionAction, host: ManagedHost | null, existingId?: number) => {
      const seq = ++previewSeqRef.current;
      const id = existingId ?? ++dialogIdRef.current;
      commitDialogState({
        id,
        action,
        host,
        preview: null,
        loadingPreview: true,
        applying: false,
        error: null,
        recoveryNotice: null,
      });

      const req: ConnectionRequest = action === "prepare_uninstall"
        ? { action: "prepare_uninstall" }
        : {
            action,
            host: host ?? "codex",
          };

      try {
        const preview = isTauri()
          ? await previewConnection(req, invoke)
          : buildBrowserMockPreview(req, status ?? DEFAULT_PREVIEW_STATUS);
        if (previewSeqRef.current !== seq) return;
        commitDialogState((prev) =>
          prev && prev.id === id
            ? { ...prev, preview, loadingPreview: false, error: null, recoveryNotice: null }
            : prev,
        );
      } catch (error) {
        if (previewSeqRef.current !== seq) return;
        commitDialogState((prev) =>
          prev && prev.id === id
            ? {
                ...prev,
                preview: null,
                loadingPreview: false,
                recoveryNotice: null,
                error: formatConnectionError(
                  error,
                  t("暂时无法生成变更预览，请重试。", "Couldn’t preview changes. Try again."),
                ),
              }
            : prev,
        );
      }
    },
    [commitDialogState, status],
  );

  const openActionFlow = useCallback(
    (action: ConnectionAction, host: ManagedHost | null) => {
      if (status?.state === "running_from_dmg") return;
      setActionNotice(null);
      if (action !== "prepare_uninstall") {
        setUninstallReport(null);
      }
      const id = ++dialogIdRef.current;
      void requestPreview(action, host, id);
    },
    [requestPreview, status?.state],
  );

  const handleConfirmDialog = useCallback(async () => {
    const current = dialogStateRef.current;
    if (
      !current
      || !canSubmitConnectionPreview(
        current.preview,
        current.applying || current.loadingPreview,
      )
    ) {
      return;
    }
    const token = current.preview?.confirmation_token;
    if (!token) return;
    const dialogId = current.id;

    commitDialogState((prev) =>
      prev && prev.id === dialogId ? { ...prev, applying: true, error: null, recoveryNotice: null } : prev,
    );
    setManualSteps([]);
    setActionNotice(null);
    setUninstallReport(null);

    if (!isTauri()) {
      // Browser-only visual preview simulation (never active inside Tauri).
      const base = status ?? DEFAULT_PREVIEW_STATUS;
      if (current.action === "prepare_uninstall") {
        const nextStatus: SetupStatus = {
          ...base,
          state: "needs_setup",
          enabled_hosts: [],
        };
        commitStatus(nextStatus);
        setLiveSignal(null);
        setCodexTrustNotice(false);
        setUninstallReport({
          status: nextStatus,
          cleaned_hosts: [...base.enabled_hosts],
          helper_removed: true,
          manual_steps: [],
          safe_to_trash: true,
        });
      } else if (current.host) {
        if (current.action === "enable_quota" || current.action === "disable_quota") {
          const enabling = current.action === "enable_quota";
          const targetHost = current.host;
          setCapabilities((prev) => {
            const baseFlags = prev?.quota_enabled ?? { claude: false, codex: false, antigravity: false };
            const nextFlags = {
              ...baseFlags,
              ...(targetHost === "claude" ? { claude: enabling } : {}),
              ...(targetHost === "codex" ? { codex: enabling } : {}),
              ...(targetHost === "antigravity" ? { antigravity: enabling } : {}),
            };
            return {
              detected_hosts: prev?.detected_hosts ?? [...MANAGED_HOSTS],
              quota_enabled: nextFlags,
              login_item: prev?.login_item ?? "unavailable",
            };
          });
          setActionNotice(
            enabling
              ? t(`已开启 ${hostDisplayName(targetHost)} 用量额度显示。`, `${hostDisplayName(targetHost)} quota display enabled.`)
              : t(`已关闭 ${hostDisplayName(targetHost)} 用量额度显示。`, `${hostDisplayName(targetHost)} quota display disabled.`),
          );
          commitDialogState(null);
          return;
        }
        const nextHosts = current.action === "disconnect"
          ? base.enabled_hosts.filter((h) => h !== current.host)
          : Array.from(new Set<ManagedHost>([...base.enabled_hosts, current.host])).sort();
        const nextStatus: SetupStatus = {
          ...base,
          state: nextHosts.length > 0 ? "ready" : "needs_setup",
          enabled_hosts: nextHosts,
          detail: null,
        };
        commitStatus(nextStatus);
        if (current.host === "codex" && current.action !== "disconnect") {
          setCodexTrustNotice(true);
        }
        setActionNotice(
          current.action === "disconnect"
            ? t(`已断开 ${hostDisplayName(current.host)}。`, `${hostDisplayName(current.host)} disconnected.`)
            : t(`已连接 ${hostDisplayName(current.host)}，现在回到悬浮灯或照常使用原工具即可。`, `${hostDisplayName(current.host)} connected. Head back to the light and use your tool as usual.`),
        );
      }
      commitDialogState(null);
      return;
    }

    const startStatusSeq = statusSeqRef.current;
    try {
      if (current.action === "prepare_uninstall") {
        const report = await prepareUninstall(token, invoke);
        invalidateLiveSession();
        setCodexTrustNotice(false);
        commitDialogState(null);
        const externalDiverged =
          statusSeqRef.current > startStatusSeq && !sameSetupStatus(statusRef.current, report.status);
        if (externalDiverged) {
          await refreshAuthoritativeState();
          if (report.manual_steps.length > 0 && statusRef.current?.state !== "running_from_dmg") {
            setManualSteps(report.manual_steps);
          }
          return;
        }
        statusSeqRef.current += 1;
        setManualSteps(report.manual_steps);
        setUninstallReport(report);
        commitStatus(report.status, true);
        void refreshCapabilities();
        return;
      }

      const host = current.host;
      if (!host) return;
      const req: ConnectionRequest = {
        action: current.action,
        host,
      };
      const applied: ConnectionApplied = await applyConnection(req, token, invoke);
      invalidateLiveSession();
      commitDialogState(null);
      const externalDiverged =
        statusSeqRef.current > startStatusSeq && !sameSetupStatus(statusRef.current, applied.status);
      if (externalDiverged) {
        await refreshAuthoritativeState();
        if (applied.manual_steps.length > 0 && statusRef.current?.state !== "running_from_dmg") {
          setManualSteps(applied.manual_steps);
        }
        if (
          applied.codex_trust_required
          && statusRef.current?.state !== "running_from_dmg"
          && statusRef.current?.enabled_hosts.includes("codex")
        ) {
          setCodexTrustNotice(true);
        }
        return;
      }
      statusSeqRef.current += 1;
      setManualSteps(applied.manual_steps);
      if (applied.codex_trust_required) {
        setCodexTrustNotice(true);
      } else if (host === "codex" && current.action === "disconnect") {
        setCodexTrustNotice(false);
      }
      setActionNotice(formatConnectionNotice(applied.summary));
      commitStatus(applied.status, true);
      void refreshCapabilities();
    } catch (error) {
      // Single-use confirmation tokens are consumed or invalidated on failure; clear token
      // immediately so the user must re-preview before retrying.
      const code = errorText(error, "");
      const isRolledBack = code === "interrupted_rolled_back";
      commitDialogState((prev) =>
        prev && prev.id === dialogId
          ? {
              ...prev,
              applying: false,
              preview: prev.preview ? { ...prev.preview, confirmation_token: null } : null,
              error: isRolledBack
                ? null
                : formatConnectionError(
                    error,
                    t("操作未完成，请重新预览后再试。", "Operation did not complete. Preview again."),
                  ),
              recoveryNotice: isRolledBack
                ? formatConnectionNotice({ code: "interrupted_rolled_back" })
                : null,
            }
          : prev,
      );
      await refreshAuthoritativeState();
    }
  }, [commitDialogState, commitStatus, invalidateLiveSession, refreshAuthoritativeState, refreshCapabilities, status]);

  if (!status) {
    return (
      <main className="setup-window-shell">
        <div className="setup-card">
          <p className="setup-muted">{t("正在检查本机环境…", "Checking local setup…")}</p>
        </div>
      </main>
    );
  }

  const isDmg = status.state === "running_from_dmg";
  const canCheckUpdates = !isDmg && status.bundled_app;
  const isCorrupt = status.state === "corrupt_config";
  const isReady = status.state === "ready";
  const isNeedsSetup = status.state === "needs_setup";
  const liveIncompleteNotice = isReady && liveSignal?.connected && liveSignal.monitoringIncomplete
    ? monitoringIssuesNotice(liveSignal.monitoringIssues)
    : null;

  // Never light a green bulb purely from config readiness or on an unconnected/uninstalled
  // screen; keep it neutral unless an error, verified live signal, DMG state, or explicit
  // interactive signal-rule preview (strictly limited to needs_setup) is active.
  const badgeMode: PreviewLight | "all" | "none" = isCorrupt
    || readyServiceNotice
    || liveOffline
    || liveIncompleteNotice
    || liveSignal?.globalColor === "red"
    ? "red"
    : isDmg || liveSignal?.globalColor === "yellow"
      ? "yellow"
      : isReady
        ? liveSignal?.connected && liveSignal.globalColor === "green" && !liveSignal.monitoringIncomplete
          ? "green"
          : "none"
        : previewMode
          ? previewLight
          : "none";

  const shouldSplitDetectedHosts = Boolean(
    capabilities
    && capabilities.detected_hosts.length > 0
    && capabilities.detected_hosts.length < MANAGED_HOSTS.length,
  );
  const primaryHosts: ManagedHost[] = shouldSplitDetectedHosts && capabilities
    ? MANAGED_HOSTS.filter(
        (host) =>
          capabilities.detected_hosts.includes(host)
          || status.enabled_hosts.includes(host),
      )
    : [...MANAGED_HOSTS];
  const otherHosts: ManagedHost[] = shouldSplitDetectedHosts
    ? MANAGED_HOSTS.filter((host) => !primaryHosts.includes(host))
    : [];

  const customConnectors: CustomConnectorInfo[] =
    (status.custom_connectors && status.custom_connectors.length > 0)
      ? status.custom_connectors
      : (capabilities?.custom_connectors ?? []);
  const connectCliPath = resolveConnectCliPath(capabilities);
  const connectGuideCommand = buildConnectGuideCommand(connectCliPath);

  const copyToClipboard = async (text: string, kind: "prompt" | "cmd" | "diagnostics") => {
    let copied = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && typeof document !== "undefined") {
      try {
        const input = document.createElement("textarea");
        input.value = text;
        input.setAttribute("readonly", "");
        input.style.position = "fixed";
        input.style.opacity = "0";
        document.body.appendChild(input);
        input.select();
        copied = document.execCommand("copy");
        document.body.removeChild(input);
      } catch {
        copied = false;
      }
    }
    if (!copied) return;
    setCopiedKind(kind);
    if (typeof window !== "undefined") {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedKind(null);
        copiedTimerRef.current = null;
      }, 2200);
    }
  };

  const handleCopyRedactedDiagnostics = async () => {
    if (!isTauri()) {
      await copyToClipboard(
        JSON.stringify({ schema_version: 1, engine_available: false, next_step: "restart_desktop_engine" }, null, 2),
        "diagnostics",
      );
      return;
    }
    try {
      const diag = await invoke<RedactedDiagnostics>("get_redacted_diagnostics");
      await copyToClipboard(formatRedactedDiagnosticsText(diag), "diagnostics");
    } catch {
      setActionNotice(t("暂时无法复制排查信息", "Couldn’t collect troubleshooting info."));
    }
  };

  const hostDeckElement = (
    <HostDeck
      primaryHosts={primaryHosts}
      otherHosts={otherHosts}
      showOtherHosts={showOtherHosts}
      enabledHosts={status.enabled_hosts}
      isCorrupt={isCorrupt}
      isReady={isReady}
      liveSignal={liveSignal}
      liveOffline={liveOffline}
      capabilities={capabilities}
      busy={busy}
      onToggleOtherHosts={() => setShowOtherHosts((prev) => !prev)}
      onOpenAction={(action, host) => openActionFlow(action, host)}
    />
  );

  const otherAiTrigger = (
    <button
      type="button"
      className={`setup-custom-pill${customConnectors.length > 0 ? " is-on" : ""}`}
      disabled={busy}
      onClick={() => {
        setCopiedKind(null);
        setCustomAgentOpen(true);
      }}
    >
      {customConnectors.length > 0
        ? t(`其他 AI · ${customConnectors.length}`, `Other AI · ${customConnectors.length}`)
        : t("+ 其他 AI", "+ Other AI")}
    </button>
  );

  const manualStepsCallout = manualSteps.length > 0 && !uninstallReport ? (
    <div className="setup-callout setup-callout-warn" role="status">
      <strong>{t("待确认项", "Manual check")}</strong>
      <ul className="setup-plain-list" role="list">
        {manualSteps.map((step) => (
          <li key={connectionNoticeKey(step)}>{formatConnectionNotice(step)}</li>
        ))}
      </ul>
    </div>
  ) : null;

  const handleHeaderPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (!isTauri() || event.button !== 0 || !event.isPrimary) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, select, label, a, input")) return;
    void invoke("start_setup_drag").catch(() => {});
  };

  return (
    <main className="setup-window-shell" aria-label={t("Coding Lights 连接设置", "Coding Lights setup")}>
      <section className="setup-card">
        <header className="setup-header" onPointerDown={handleHeaderPointerDown}>
          <span className="setup-header-spacer" aria-hidden="true" />
          <div className="setup-brand">
            <SetupTrafficBadge active={badgeMode} />
            <h1 className="setup-title">Coding Lights</h1>
          </div>
          <div className="setup-header-actions">
            <LanguagePicker />
          </div>
        </header>

        <div className="setup-content">
        <div className="setup-body">
          <UpdateCallout
            isDmg={isDmg}
            updateStatus={canCheckUpdates ? updateStatus : null}
            onOpenReleases={handleOpenReleases}
          />
          {isDmg && (
            <>
              <h2 className="setup-heading">
                {t("请拖入「应用程序」文件夹", "Move Coding Lights to Applications")}
              </h2>
              <p className="setup-copy">
                {t(
                  "退出后将 Coding Lights 拖进「应用程序」，再从那里打开。",
                  "Quit, drag Coding Lights into Applications, then open it from there.",
                )}
              </p>
            </>
          )}

          {isCorrupt && (
            <>
              <h2 className="setup-heading setup-heading-alert">
                {t("连接设置需要修复", "Setup needs repair")}
              </h2>
              {status.detail ? (
                <div className="setup-callout setup-callout-alert" role="alert">
                  <strong>{t("原因", "Details")}</strong>
                  <span>{localizeSetupDetail(status.detail)}</span>
                </div>
              ) : (
                <p className="setup-copy">
                  {t("部分配置无法读取，请点击下方「修复」或「重新检查」。", "Some settings couldn’t be read. Repair or Re-check below.")}
                </p>
              )}
              <UninstallReportCallout uninstallReport={uninstallReport} />
              {manualStepsCallout}
              {hostDeckElement}
              {actionNotice && <p className="setup-inline-notice" role="status">{actionNotice}</p>}
            </>
          )}

          {isNeedsSetup && (
            <>
              <div className="setup-section-head">
                <h2 className="setup-heading">
                  {t("AI 有上下文，人也有。", "AI has context. So do you.")}
                </h2>
                {otherAiTrigger}
              </div>
              <p className="setup-lead-copy">
                {t(
                  "连接这些 AI 工具，然后彻底忘记他们，直到他们真的需要你。",
                  "Connect your AI tools, then forget about them until they actually need you.",
                )}
              </p>

              <UninstallReportCallout uninstallReport={uninstallReport} />

              {previewMode ? (
                <div className="setup-preview-box">
                  <div className="setup-preview-tabs" role="group" aria-label={t("信号灯状态说明", "Signal light states")}>
                    <button
                      type="button"
                      aria-pressed={previewLight === "green"}
                      className={`setup-chip${previewLight === "green" ? " is-active" : ""}`}
                      onClick={() => setPreviewLight("green")}
                    >
                      {t("绿灯 · 运行中", "Green · Working")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={previewLight === "yellow"}
                      className={`setup-chip${previewLight === "yellow" ? " is-active" : ""}`}
                      onClick={() => setPreviewLight("yellow")}
                    >
                      {t("黄灯 · 需要你", "Yellow · Needs you")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={previewLight === "red"}
                      className={`setup-chip${previewLight === "red" ? " is-active" : ""}`}
                      onClick={() => setPreviewLight("red")}
                    >
                      {t("红灯 · 异常", "Red · Issue")}
                    </button>
                  </div>
                  <p className="setup-preview-caption">
                    {previewLight === "green" && t("AI 正在运行。", "Agents are working.")}
                    {previewLight === "yellow" && t("有对话等待审批、回答或查看。", "Waiting for your approval, reply, or review.")}
                    {previewLight === "red" && t("同步中断或连接异常。", "Sync disconnected or degraded.")}
                  </p>
                  <button className="setup-link-btn" type="button" onClick={() => setPreviewMode(false)}>
                    {t("← 返回", "← Back")}
                  </button>
                </div>
              ) : (
                hostDeckElement
              )}

              {manualStepsCallout}

              {actionNotice && <p className="setup-inline-notice" role="status">{actionNotice}</p>}
            </>
          )}

          {isReady && (
            <>
              <div className="setup-section-head">
                <h2 className={`setup-heading${readyServiceNotice || liveOffline || liveIncompleteNotice ? " setup-heading-alert" : ""}`}>
                  {readyServiceNotice
                    ? t("后台服务异常", "Background service issue")
                    : liveOffline
                      ? t("监测未连接", "Monitoring offline")
                      : liveIncompleteNotice
                        ? t("部分同步受限", "Limited sync")
                        : t("已连接", "Ready")}
                </h2>
                <div className="setup-section-meta">
                  {!readyServiceNotice && !liveOffline && !liveIncompleteNotice && (
                    <span className="setup-count-pill">
                      {status.enabled_hosts.length} / {MANAGED_HOSTS.length}
                    </span>
                  )}
                  {otherAiTrigger}
                </div>
              </div>

              {readyServiceNotice ? (
                <div className="setup-callout setup-callout-alert" role="alert">
                  <strong>{t("后台服务", "Background service")}</strong>
                  <span>{readyServiceNotice}</span>
                </div>
              ) : liveOffline ? (
                <div className="setup-callout setup-callout-alert" role="alert">
                  <strong>{t("监测连接", "Monitoring connection")}</strong>
                  <span>{t("无法获取当前监测状态，请点击「重新检查」或复制排查信息。", "Monitoring status is unavailable. Click Re-check or copy troubleshooting info.")}</span>
                </div>
              ) : liveIncompleteNotice ? (
                <div className="setup-callout setup-callout-alert" role="alert">
                  <strong>{t("同步提示", "Sync notice")}</strong>
                  <span>{liveIncompleteNotice}</span>
                </div>
              ) : null}

              <UninstallReportCallout uninstallReport={uninstallReport} />

              {codexTrustNotice && (
                <div className="setup-callout setup-callout-warn" role="status">
                  <div className="setup-callout-head">
                    <strong>{t("请在 Codex 中确认信任", "Trust in Codex")}</strong>
                    <button
                      type="button"
                      className="setup-link-btn"
                      onClick={() => setCodexTrustNotice(false)}
                    >
                      {t("关闭", "Dismiss")}
                    </button>
                  </div>
                  <span>{t("打开 Codex「Settings → Hooks」或输入 /hooks 确认一次。", "Open Codex Settings → Hooks or run /hooks to approve.")}</span>
                </div>
              )}

              {manualStepsCallout}

              {hostDeckElement}

              {actionNotice && <p className="setup-inline-notice" role="status">{actionNotice}</p>}
            </>
          )}
        </div>

        <div className="setup-bottom">
          {!isDmg && capabilities && capabilities.login_item !== "unavailable" && (
            <div className="setup-pref-row">
              <div className="setup-pref-text">
                <span className="setup-pref-label">{t("开机自动启动", "Launch at login")}</span>
                {capabilities.login_item === "requires_approval" && (
                  <span className="setup-pref-hint">
                    {t("请在「系统设置 → 通用 → 登录项」中允许", "Approve in System Settings → General → Login Items")}
                  </span>
                )}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={capabilities.login_item === "enabled" || capabilities.login_item === "requires_approval"}
                aria-label={t("开机自动启动", "Launch at login")}
                className={`setup-switch${
                  capabilities.login_item === "enabled" || capabilities.login_item === "requires_approval"
                    ? " is-on"
                    : ""
                }`}
                disabled={busy || loginItemBusy}
                onClick={() => void handleToggleLoginItem()}
              >
                <span className="setup-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          )}
          {isDmg && (
            <div className="setup-actions">
              <button className="setup-btn setup-btn-primary" type="button" onClick={handleQuit}>
                {t("退出应用", "Quit App")}
              </button>
            </div>
          )}

          {isCorrupt && (
            <>
              <div className="setup-actions">
                <button className="setup-btn setup-btn-primary" type="button" disabled={busy} onClick={() => void handleRecheck()}>
                  {busy ? t("正在检查…", "Checking…") : t("重新检查", "Re-check")}
                </button>
                <button
                  className="setup-btn setup-btn-ghost"
                  type="button"
                  disabled={busy || loginItemBusy}
                  onClick={() => openActionFlow("prepare_uninstall", null)}
                >
                  {t("卸载清理", "Clean up")}
                </button>
                <button className="setup-btn setup-btn-ghost" type="button" onClick={handleQuit}>
                  {t("退出", "Quit")}
                </button>
              </div>
              <div className="setup-secondary-bar">
                <button
                  type="button"
                  className="setup-link-btn"
                  disabled={busy}
                  onClick={() => void handleCopyRedactedDiagnostics()}
                >
                  {copiedKind === "diagnostics"
                    ? t("✓ 已复制排查信息", "✓ Troubleshooting info copied")
                    : t("复制排查信息", "Copy troubleshooting info")}
                </button>
              </div>
            </>
          )}

          {isNeedsSetup && (
            <div className="setup-actions">
              {uninstallReport?.safe_to_trash ? (
                <button className="setup-btn setup-btn-primary" type="button" onClick={handleQuit}>
                  {t("退出应用，随后拖进废纸篓", "Quit app to move to Trash")}
                </button>
              ) : (
                <>
                  {!previewMode && (
                    <button className="setup-btn setup-btn-ghost" type="button" onClick={() => setPreviewMode(true)}>
                      {t("红绿灯说明", "How lights work")}
                    </button>
                  )}
                  <button
                    className="setup-btn setup-btn-ghost"
                    type="button"
                    disabled={busy || loginItemBusy}
                    onClick={() => openActionFlow("prepare_uninstall", null)}
                  >
                    {t("卸载清理", "Clean up")}
                  </button>
                  <button className="setup-btn setup-btn-ghost" type="button" onClick={handleQuit}>
                    {t("退出", "Quit")}
                  </button>
                </>
              )}
            </div>
          )}

          {isReady && (
            <>
              <div className="setup-actions">
                <button className="setup-btn setup-btn-primary" type="button" onClick={() => void handleClose()}>
                  {t("回到悬浮信号灯", "Back to signal light")}
                </button>
                <button className="setup-btn setup-btn-ghost" type="button" disabled={busy} onClick={() => void handleRecheck()}>
                  {busy ? t("正在检查…", "Checking…") : t("重新检查", "Re-check")}
                </button>
              </div>
              <div className="setup-secondary-bar">
                <button
                  type="button"
                  className="setup-link-btn"
                  disabled={busy}
                  onClick={() => void handleCopyRedactedDiagnostics()}
                >
                  {copiedKind === "diagnostics"
                    ? t("✓ 已复制排查信息", "✓ Troubleshooting info copied")
                    : t("复制排查信息", "Copy troubleshooting info")}
                </button>
                <span className="setup-version-sep" aria-hidden="true">·</span>
                <button
                  type="button"
                  className="setup-link-btn setup-link-danger"
                  disabled={busy || loginItemBusy}
                  onClick={() => openActionFlow("prepare_uninstall", null)}
                >
                  {t("卸载前清理连接", "Clean up before uninstalling")}
                </button>
              </div>
            </>
          )}

          {canCheckUpdates && updateStatus && (
            <div className="setup-update-meta-bar">
              <div className="setup-version-group">
                <span className="setup-version-tag">v{updateStatus.current_version}</span>
                <span className="setup-version-sep" aria-hidden="true">·</span>
                <button
                  type="button"
                  className="setup-link-btn"
                  disabled={updateBusy || updateStatus.checking}
                  onClick={() => void handleCheckUpdates()}
                >
                  {updateBusy || updateStatus.checking
                    ? t("检查中…", "Checking…")
                    : updateStatus.last_error
                      ? t("检查失败，重试", "Check failed · Retry")
                      : updateStatus.update_available && updateStatus.latest_version
                        ? t(`新版本 ${updateStatus.latest_version}`, `${updateStatus.latest_version} available`)
                        : updateStatus.checked_at_ms
                          ? t("已是最新", "Up to date")
                          : t("检查更新", "Check updates")}
                </button>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={updateStatus.auto_check}
                aria-label={t("自动检查更新", "Auto-check updates")}
                className={`setup-auto-pill${updateStatus.auto_check ? " is-on" : ""}`}
                disabled={updateBusy}
                onClick={() => void handleToggleAutoUpdate()}
              >
                {updateStatus.auto_check
                  ? t("自动检查: 开", "Auto-check: On")
                  : t("自动检查: 关", "Auto-check: Off")}
              </button>
            </div>
          )}
        </div>
        </div>
      </section>

      <ConnectionDialog
        dialogRef={dialogRef}
        titleId={dialogTitleId}
        dialogState={dialogState}
        onClose={closeDialog}
        onNativeClose={handleNativeDialogClose}
        onRePreview={(action, host, id) => void requestPreview(action, host, id)}
        onConfirm={() => void handleConfirmDialog()}
      />

      <CustomConnectorsModal
        dialogRef={customDialogRef}
        titleId={customDialogTitleId}
        open={customAgentOpen}
        customConnectors={customConnectors}
        connectCliPath={connectCliPath}
        connectGuideCommand={connectGuideCommand}
        copiedKind={copiedKind}
        busy={busy}
        onClose={() => setCustomAgentOpen(false)}
        onCopy={(text, kind) => void copyToClipboard(text, kind)}
        onDoneRecheck={() => {
          setCustomAgentOpen(false);
          void handleRecheck();
        }}
      />
    </main>
  );
}
