//! The settings webview supplies intent only. All file names, helper authority
//! and recovery decisions are local to the desktop process.
use crate::setup::{ManagedHost, SetupStatus};
use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::WebviewWindow;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Action {
    Connect,
    Repair,
    Disconnect,
    EnableQuota,
    DisableQuota,
    PrepareUninstall,
}

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
pub(crate) struct QuotaFlags {
    pub(crate) claude: bool,
    pub(crate) codex: bool,
    pub(crate) antigravity: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub(crate) struct SetupCapabilities {
    pub(crate) detected_hosts: Vec<ManagedHost>,
    pub(crate) quota_enabled: QuotaFlags,
    pub(crate) login_item: crate::login_item::LoginItemStatus,
    pub(crate) custom_connectors: Vec<crate::setup::CustomConnectorInfo>,
    pub(crate) connect_cli_path: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    pub(super) action: Action,
    pub(super) host: Option<ManagedHost>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConnectionCode {
    // Preview & recovery plans
    RecoverInterrupted,
    ReplaceInvalidAuthorization,
    ReplaceInvalidRuntimeConfig,
    UpdateHelperWithBackup,
    InstallHooks,
    EnableLocalMetadata,
    CodexTrustRequired,
    UninstallAllHooks,
    DisableCustomConnectors,
    DisconnectHostHooks,
    CheckOtherHosts,
    RemoveUnusedHelper,
    EnableHostQuota,
    DisableHostQuota,
    CustomStatusLinePreserved,
    // Conflicts & manual follow-up steps
    ConflictingHostHooks,
    ConflictingAntigravityCliStatusLine,
    MissingCodexReceipt,
    ReviewHostHooks,
    ReviewAntigravityCliStatusLine,
    RemoveLoginItemManually,
    MonitoringNotConfirmedStopped,
    ReviewHelperReferences,
    HelperVerificationFailed,
    HostSettingsChangedDuringRemoval,
    // Applied summaries
    HooksInstalled,
    HostDisconnected,
    AuthorizationRevokedReviewHooks,
    HostQuotaEnabled,
    HostQuotaDisabled,
    // Errors
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    UnsupportedPlatform,
    UseSetupWindow,
    UsePrepareUninstall,
    MoveOffDmg,
    InvalidHostForAction,
    UnsupportedQuotaHost,
    ConnectHostBeforeQuota,
    InvalidConnectionsConfig,
    InvalidRuntimeConfig,
    InterruptedRolledBack,
    UnsafePaths,
    FilesOrConfirmationChanged,
    SettingsChangedOrUnclear,
    HelperIntegrityFailed,
    OperationInterrupted,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ConnectionNotice {
    pub(crate) code: ConnectionCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) host: Option<ManagedHost>,
}

impl ConnectionNotice {
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(super) const fn of(code: ConnectionCode) -> Self {
        Self { code, host: None }
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub(super) const fn for_host(code: ConnectionCode, host: ManagedHost) -> Self {
        Self { code, host: Some(host) }
    }
}

#[derive(Serialize)]
pub(super) struct HostPreview {
    pub(super) host: ManagedHost,
    pub(super) managed_hooks: bool,
    pub(super) third_party_hooks: bool,
}

#[derive(Serialize)]
pub(crate) struct Preview {
    pub(super) target_files: Vec<&'static str>,
    pub(super) plan: Vec<ConnectionNotice>,
    pub(super) hosts: Vec<HostPreview>,
    pub(super) conflicts: Vec<ConnectionNotice>,
    pub(super) recovery_required: bool,
    pub(super) codex_trust_required: bool,
    pub(super) confirmation_token: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Applied {
    status: SetupStatus,
    summary: ConnectionNotice,
    codex_trust_required: bool,
    manual_steps: Vec<ConnectionNotice>,
}

#[derive(Serialize)]
pub(crate) struct UninstallReport {
    pub(super) status: SetupStatus,
    pub(super) cleaned_hosts: Vec<ManagedHost>,
    pub(super) helper_removed: bool,
    pub(super) manual_steps: Vec<ConnectionNotice>,
    pub(super) safe_to_trash: bool,
}

// Share the helper's managed hook schema validation without importing its binary runtime.
#[cfg(target_os = "macos")]
#[allow(dead_code)]
#[path = "../../../../../packages/native-helper/src/managed_hooks.rs"]
mod managed_hooks;

#[cfg(target_os = "macos")]
mod engine;
#[cfg(target_os = "macos")]
mod executor;
#[cfg(target_os = "macos")]
mod fs_custody;
#[cfg(target_os = "macos")]
mod preview;
#[cfg(all(test, target_os = "macos"))]
mod tests;

#[cfg(target_os = "macos")]
pub(crate) use preview::Confirmations;
#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub(crate) struct Confirmations {}

pub(super) type Result<T> = std::result::Result<T, ConnectionCode>;

#[cfg(not(target_os = "macos"))]
const UNSUPPORTED: ConnectionCode = ConnectionCode::UnsupportedPlatform;

#[tauri::command]
pub(crate) async fn get_setup_capabilities(window: WebviewWindow) -> Result<SetupCapabilities> {
    if window.label() != crate::SETUP_LABEL {
        return Err(ConnectionCode::UseSetupWindow);
    }
    #[cfg(target_os = "macos")]
    {
        let app = window.app_handle().clone();
        engine::blocking(move || engine::capabilities(&app)).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(SetupCapabilities {
            detected_hosts: Vec::new(),
            quota_enabled: QuotaFlags::default(),
            login_item: crate::login_item::LoginItemStatus::Unavailable,
            custom_connectors: Vec::new(),
            connect_cli_path: None,
        })
    }
}

#[tauri::command]
pub(crate) async fn preview_connection(window: WebviewWindow, request: Request) -> Result<Preview> {
    #[cfg(target_os = "macos")]
    return engine::blocking(move || engine::preview(window, request)).await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, request);
        Err(UNSUPPORTED)
    }
}

#[tauri::command(rename_all = "snake_case")]
pub(crate) async fn apply_connection(
    window: WebviewWindow,
    request: Request,
    confirmation_token: String,
) -> Result<Applied> {
    #[cfg(target_os = "macos")]
    return engine::blocking(move || {
        if request.action == Action::PrepareUninstall {
            return Err(ConnectionCode::UsePrepareUninstall);
        }
        let (status, result) = engine::apply(window, request, confirmation_token)?;
        Ok(Applied {
            status,
            summary: result.summary,
            codex_trust_required: result.codex_trust_required,
            manual_steps: result.manual,
        })
    })
    .await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, request, confirmation_token);
        Err(UNSUPPORTED)
    }
}

#[tauri::command(rename_all = "snake_case")]
pub(crate) async fn prepare_uninstall(
    window: WebviewWindow,
    confirmation_token: String,
) -> Result<UninstallReport> {
    #[cfg(target_os = "macos")]
    return engine::blocking(move || {
        let request = Request { action: Action::PrepareUninstall, host: None };
        let (status, result) = engine::apply(window, request, confirmation_token)?;
        Ok(result.report(status))
    })
    .await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, confirmation_token);
        Err(UNSUPPORTED)
    }
}
