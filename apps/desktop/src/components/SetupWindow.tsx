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
  errorText,
  getSetupCapabilities,
  getUpdateStatus,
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
import { copyTextToClipboard, simulateBrowserConfirm } from "./setup/browser-preview";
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
  sameSetupStatus,
  type ConnectionDialogState,
  type PreviewLight,
  type ScopedBackendHealth,
} from "./setup/notices";
import { SetupBody } from "./setup/SetupBody";
import { SetupFooter } from "./setup/SetupFooter";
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
      const outcome = simulateBrowserConfirm(current, status);
      if (outcome.nextStatus) commitStatus(outcome.nextStatus);
      if (outcome.clearLiveSignal) setLiveSignal(null);
      if (outcome.codexTrustNotice !== undefined) setCodexTrustNotice(outcome.codexTrustNotice);
      if (outcome.uninstallReport) setUninstallReport(outcome.uninstallReport);
      if (outcome.nextCapabilities) setCapabilities(outcome.nextCapabilities);
      if (outcome.actionNotice) setActionNotice(outcome.actionNotice);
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
    const copied = await copyTextToClipboard(text);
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
          <SetupBody
            status={status}
            isDmg={isDmg}
            isCorrupt={isCorrupt}
            isNeedsSetup={isNeedsSetup}
            isReady={isReady}
            readyServiceNotice={readyServiceNotice}
            liveOffline={liveOffline}
            liveIncompleteNotice={liveIncompleteNotice}
            previewMode={previewMode}
            previewLight={previewLight}
            codexTrustNotice={codexTrustNotice}
            manualSteps={manualSteps}
            uninstallReport={uninstallReport}
            actionNotice={actionNotice}
            updateCallout={(
              <UpdateCallout
                isDmg={isDmg}
                updateStatus={canCheckUpdates ? updateStatus : null}
                onOpenReleases={handleOpenReleases}
              />
            )}
            uninstallReportCallout={<UninstallReportCallout uninstallReport={uninstallReport} />}
            hostDeck={hostDeckElement}
            otherAiTrigger={otherAiTrigger}
            onSelectPreviewLight={setPreviewLight}
            onExitPreviewMode={() => setPreviewMode(false)}
            onDismissCodexTrust={() => setCodexTrustNotice(false)}
          />

          <SetupFooter
            isDmg={isDmg}
            isCorrupt={isCorrupt}
            isNeedsSetup={isNeedsSetup}
            isReady={isReady}
            canCheckUpdates={canCheckUpdates}
            capabilities={capabilities}
            uninstallReport={uninstallReport}
            previewMode={previewMode}
            busy={busy}
            loginItemBusy={loginItemBusy}
            copiedKind={copiedKind}
            updateStatus={updateStatus}
            updateBusy={updateBusy}
            onToggleLoginItem={() => void handleToggleLoginItem()}
            onQuit={handleQuit}
            onClose={() => void handleClose()}
            onRecheck={() => void handleRecheck()}
            onPrepareUninstall={() => openActionFlow("prepare_uninstall", null)}
            onEnterPreviewMode={() => setPreviewMode(true)}
            onCopyDiagnostics={() => void handleCopyRedactedDiagnostics()}
            onCheckUpdates={() => void handleCheckUpdates()}
            onToggleAutoUpdate={() => void handleToggleAutoUpdate()}
          />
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
