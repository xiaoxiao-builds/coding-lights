//! Connection change preview planner and single-use confirmation token gate.
use super::engine::{AntigravityCliImage, Engine, HostImage};
use super::fs_custody::{
    host_display_file, random_id, require, Stamp, ANTIGRAVITY_CLI_DISPLAY_FILE, CHANGED, CLIENTS,
    DMG, RUNTIME_CONFIG_DISPLAY_FILE, TTL,
};
use super::{Action, ConnectionCode, ConnectionNotice, HostPreview, Preview, Request, Result};
use crate::{runtime_config as config, setup::{self, ManagedHost}};
use std::{path::PathBuf, sync::Mutex, time::Instant};
use ManagedHost::{Antigravity, Claude, Codex};

#[derive(PartialEq, Eq)]
pub(super) struct Snapshot {
    pub(super) source: Stamp,
    pub(super) binding: Option<Stamp>,
    pub(super) fixed: Option<Stamp>,
    pub(super) config: Option<Stamp>,
    pub(super) invalid_config: bool,
    pub(super) runtime_config: Option<Stamp>,
    pub(super) invalid_runtime_config: bool,
    pub(super) quota_flags: config::HostQuotaFlags,
    pub(super) directories: Vec<Option<Stamp>>,
    pub(super) hosts: Vec<HostImage>,
    pub(super) antigravity_cli: Option<AntigravityCliImage>,
    pub(super) enabled: Vec<ManagedHost>,
    pub(super) next: u64,
    pub(super) codex: Option<(PathBuf, Stamp)>,
    pub(super) pending: Option<Stamp>,
    pub(super) pending_receipts: Vec<(ManagedHost, Option<Stamp>)>,
    pub(super) pending_antigravity_cli_receipt: Option<Stamp>,
}

pub(super) struct Checked {
    pub(super) request: Request,
    pub(super) before: Snapshot,
}

pub(super) struct Confirmation {
    pub(super) key: String,
    pub(super) created: Instant,
    pub(super) checked: Checked,
}

// Re-preview invalidates the old dialog. No secret or host settings are persisted.
#[derive(Default)]
pub(crate) struct Confirmations(pub(super) Mutex<Option<Confirmation>>);

impl Engine {
    pub(super) fn preview(&self, gate: &Confirmations, request: Request) -> Result<Preview> {
        let mut slot = gate.0.lock().map_err(|_| CHANGED)?;
        *slot = None;
        let request = request.normalize()?;
        let before = self.snapshot(&request)?;
        let mut conflicts = vec![];
        let mut hosts = vec![];
        let mut target_files = if before.pending.is_some() && request.action != Action::PrepareUninstall {
            let mut files = vec![
                "<support>/connections.json",
                RUNTIME_CONFIG_DISPLAY_FILE,
                "<support>/native-hook-bin/coding-lights-native-helper",
                "<support>/connection-transactions/",
            ];
            for (pending_host, receipt) in &before.pending_receipts {
                if receipt.is_some() {
                    files.push(host_display_file(*pending_host));
                }
            }
            if before.pending_antigravity_cli_receipt.is_some() {
                files.push(ANTIGRAVITY_CLI_DISPLAY_FILE);
            }
            files
        } else if let Some(enable_quota) = request.quota_action() {
            let mut files = vec![
                RUNTIME_CONFIG_DISPLAY_FILE,
                "<support>/connection-transactions/",
            ];
            match request.host {
                Some(Claude) => {
                    files.push("<support>/native-hook-bin/coding-lights-native-helper");
                    files.push(host_display_file(Claude));
                }
                Some(Antigravity) => {
                    if enable_quota
                        || before.antigravity_cli.as_ref().is_some_and(|cli| cli.managed)
                    {
                        files.push("<support>/native-hook-bin/coding-lights-native-helper");
                    }
                    files.push(ANTIGRAVITY_CLI_DISPLAY_FILE);
                }
                _ => {}
            }
            files
        } else {
            let mut files = vec![
                "<support>/connections.json",
                "<support>/native-hook-bin/coding-lights-native-helper",
                "<support>/connection-transactions/",
            ];
            if request.installing() || before.runtime_config.is_some() {
                files.push(RUNTIME_CONFIG_DISPLAY_FILE);
            }
            files
        };
        for image in &before.hosts {
            if request.quota_action().is_none()
                && !(before.pending.is_some() && request.action != Action::PrepareUninstall)
            {
                target_files.push(host_display_file(image.host));
            }
            if image.conflict && (request.quota_action().is_none() || image.host == Claude) {
                conflicts.push(ConnectionNotice::for_host(
                    ConnectionCode::ConflictingHostHooks,
                    image.host,
                ));
            }
            if image.host == Codex
                && image.managed
                && !request.installing()
                && request.quota_action().is_none()
                && before.codex.is_none()
                && before.pending.is_none()
            {
                conflicts.push(ConnectionNotice::of(ConnectionCode::MissingCodexReceipt));
            }
            hosts.push(HostPreview {
                host: image.host,
                managed_hooks: image.managed,
                third_party_hooks: image.foreign,
            });
        }
        if let Some(cli) = &before.antigravity_cli {
            let preserve_quota = request.installing()
                && request.host == Some(Antigravity)
                && before.enabled.contains(&Antigravity)
                && !before.invalid_config
                && !before.invalid_runtime_config;
            let sync_cli_on_install = preserve_quota && before.quota_flags.antigravity;
            let include_cli_file = !(before.pending.is_some()
                && request.action != Action::PrepareUninstall)
                && (sync_cli_on_install
                    || (matches!(request.host, None | Some(Antigravity))
                        && request.quota_action().is_none()
                        && (cli.managed || cli.conflict)));
            if include_cli_file {
                target_files.push(ANTIGRAVITY_CLI_DISPLAY_FILE);
            }
            let check_cli_conflict = sync_cli_on_install
                || (matches!(request.action, Action::EnableQuota | Action::DisableQuota)
                    && request.host == Some(Antigravity))
                || (!request.installing() && request.quota_action().is_none() && cli.conflict);
            if check_cli_conflict && cli.conflict {
                conflicts.push(ConnectionNotice::of(
                    ConnectionCode::ConflictingAntigravityCliStatusLine,
                ));
            }
        }
        let recovery_required = before.pending.is_some() && request.action != Action::PrepareUninstall;
        let mut plan = vec![];
        if recovery_required {
            plan.push(ConnectionNotice::of(ConnectionCode::RecoverInterrupted));
        } else if let Some(enable_quota) = request.quota_action() {
            if let Some(host) = request.host {
                plan.push(ConnectionNotice::for_host(
                    if enable_quota {
                        ConnectionCode::EnableHostQuota
                    } else {
                        ConnectionCode::DisableHostQuota
                    },
                    host,
                ));
                if enable_quota {
                    let custom_status_line = match host {
                        Claude => before.hosts.iter().any(|h| h.host == Claude && h.status_line_foreign),
                        Antigravity => before.antigravity_cli.as_ref().is_some_and(|cli| cli.foreign),
                        _ => false,
                    };
                    if custom_status_line {
                        plan.push(ConnectionNotice::for_host(
                            ConnectionCode::CustomStatusLinePreserved,
                            host,
                        ));
                    }
                }
            }
        } else {
            if before.invalid_config {
                plan.push(ConnectionNotice::of(ConnectionCode::ReplaceInvalidAuthorization));
            }
            if before.invalid_runtime_config {
                plan.push(ConnectionNotice::of(ConnectionCode::ReplaceInvalidRuntimeConfig));
            }
            if before.fixed.as_ref().is_some_and(|id| id.sha256 != self.approved) {
                plan.push(ConnectionNotice::of(ConnectionCode::UpdateHelperWithBackup));
            }
            if request.installing() {
                let preserve_existing = request
                    .host
                    .is_some_and(|host| before.enabled.contains(&host))
                    && !before.invalid_config
                    && !before.invalid_runtime_config;
                plan.push(ConnectionNotice::of(ConnectionCode::InstallHooks));
                if !preserve_existing {
                    plan.push(ConnectionNotice::of(ConnectionCode::EnableLocalMetadata));
                }
                if request.requires_codex_trust() {
                    plan.push(ConnectionNotice::of(ConnectionCode::CodexTrustRequired));
                }
            } else if request.action == Action::PrepareUninstall {
                plan.push(ConnectionNotice::of(ConnectionCode::UninstallAllHooks));
                if setup::has_any_custom_connector_entries(&self.support) {
                    plan.push(ConnectionNotice::of(ConnectionCode::DisableCustomConnectors));
                }
            } else {
                plan.push(ConnectionNotice::of(ConnectionCode::DisconnectHostHooks));
                if before.enabled.iter().all(|h| Some(*h) == request.host) {
                    for other in CLIENTS {
                        if Some(other) != request.host {
                            target_files.push(host_display_file(other));
                        }
                    }
                    plan.push(ConnectionNotice::of(ConnectionCode::CheckOtherHosts));
                }
            }
            if !request.installing() {
                plan.push(ConnectionNotice::of(ConnectionCode::RemoveUnusedHelper));
            }
        }
        let codex_trust_required = request.requires_codex_trust() && before.pending.is_none();
        let confirmation_token = if conflicts.is_empty()
            || request.action == Action::PrepareUninstall
            || before.pending.is_some()
        {
            let key = random_id();
            *slot = Some(Confirmation {
                key: key.clone(),
                created: Instant::now(),
                checked: Checked { request, before },
            });
            Some(key)
        } else {
            None
        };
        Ok(Preview {
            target_files,
            plan,
            hosts,
            conflicts,
            recovery_required,
            codex_trust_required,
            confirmation_token,
        })
    }

    pub(super) fn confirm(&self, gate: &Confirmations, request: Request, key: String) -> Result<Checked> {
        require(!self.dmg, DMG)?;
        let entry = gate.0.lock().map_err(|_| CHANGED)?.take().ok_or(CHANGED)?;
        require(!key.is_empty() && key == entry.key && entry.created.elapsed() < TTL, CHANGED)?;
        let request = request.normalize()?;
        require(
            request == entry.checked.request && self.snapshot(&request)? == entry.checked.before,
            CHANGED,
        )?;
        Ok(entry.checked)
    }
}
