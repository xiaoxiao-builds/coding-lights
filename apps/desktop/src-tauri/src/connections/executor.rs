//! Transactional install, quota toggle, rollback, and forward-only revocation
//! executor for macOS host connections.
use super::engine::{AntigravityCliImage, Engine, HostImage};
use super::fs_custody::{
    check_receipt, connections, create, directory, encode, metadata, mkdir, random_id, read,
    rename, require, stamp, Change, InstallPlan, Kind, Stamp, CHANGED, CLIENTS, CONFLICT, DMG,
    HELPER, UNSAFE,
};
use super::preview::{Checked, Snapshot};
use super::{Action, ConnectionCode, ConnectionNotice, Request, Result, UninstallReport};
use crate::{
    runtime_config as config,
    setup::{self, ManagedHost, SetupState, SetupStatus, CONNECTIONS_FILE},
};
use std::path::Path;
use ManagedHost::{Antigravity, Claude, Codex, GrokBuild};

pub(super) struct Outcome {
    pub(super) summary: ConnectionNotice,
    pub(super) codex_trust_required: bool,
    pub(super) manual: Vec<ConnectionNotice>,
    cleaned: Vec<ManagedHost>,
    removed: bool,
    custom_connectors_remaining: bool,
}

impl Outcome {
    fn new(summary: ConnectionNotice) -> Self {
        Self {
            summary,
            codex_trust_required: false,
            manual: Vec::new(),
            cleaned: Vec::new(),
            removed: false,
            custom_connectors_remaining: false,
        }
    }

    pub(super) fn report(mut self, status: SetupStatus) -> UninstallReport {
        if self.custom_connectors_remaining || !status.custom_connectors.is_empty() {
            self.manual.push(ConnectionNotice::of(ConnectionCode::DisableCustomConnectors));
        }
        if status.state != SetupState::NeedsSetup || !status.enabled_hosts.is_empty() {
            self.manual.push(ConnectionNotice::of(ConnectionCode::MonitoringNotConfirmedStopped));
        }
        UninstallReport {
            status,
            cleaned_hosts: self.cleaned,
            helper_removed: self.removed,
            safe_to_trash: self.manual.is_empty(),
            manual_steps: self.manual,
        }
    }
}

impl Engine {
    pub(super) fn execute(&self, checked: Checked, stop: impl FnOnce()) -> Result<Outcome> {
        let Checked { request, before } = checked;
        require(!self.dmg, DMG)?;
        require(self.snapshot(&request)? == before, CHANGED)?;
        mkdir(&self.support)?;
        mkdir(&self.journal())?;
        if before.pending.is_some() && request.action != Action::PrepareUninstall {
            let active = self.journal().join("active");
            let (id, raw) = read(&active.join("plan"), Kind::Private)?.ok_or(CONFLICT)?;
            require(before.pending.as_ref() == Some(&id), CONFLICT)?;
            let plan: InstallPlan = serde_json::from_slice(&raw).map_err(|_| CONFLICT)?;
            self.rollback(&active, &before.source, &plan).map_err(|_| CONFLICT)?;
            return Err(ConnectionCode::InterruptedRolledBack);
        }
        let tx = self.journal().join(format!("work-{}", random_id()));
        mkdir(&tx)?;
        if request.installing() {
            self.install(&request, &before, &tx)
        } else if let Some(enable_quota) = request.quota_action() {
            self.set_quota(&request, &before, &tx, enable_quota)
        } else {
            self.revoke(&request, &before, &tx, stop)
        }
    }

    fn stage_runtime_config(
        &self,
        before: &Snapshot,
        tx: &Path,
        allow_reset_corrupt: bool,
        update: config::HostRuntimeUpdate,
    ) -> Result<Change> {
        let live = self.support.join(config::RUNTIME_CONFIG_FILE);
        let current = read(&live, Kind::PrivateRw)?;
        require(current.as_ref().map(|(id, _)| id) == before.runtime_config.as_ref(), CHANGED)?;
        let next_bytes = config::apply_host_runtime_update(
            current.as_ref().map(|(_, bytes)| bytes.as_slice()),
            allow_reset_corrupt,
            update,
        )
        .map_err(|_| CONFLICT)?;
        Change::stage(tx, config::RUNTIME_CONFIG_FILE, &before.runtime_config, &next_bytes)
    }

    fn stage_helper(&self, before: &Snapshot, tx: &Path) -> Result<Change> {
        let (source, bytes) = self.verified()?;
        require(source == before.source, CHANGED)?;
        mkdir(&self.support.join("native-hook-bin"))?;
        Change::stage(tx, HELPER, &before.fixed, &bytes)
    }

    fn install(&self, req: &Request, before: &Snapshot, work: &Path) -> Result<Outcome> {
        let host = req.host.ok_or(UNSAFE)?;
        let image = before.hosts.first().ok_or(UNSAFE)?;
        require(!image.conflict && image.host == host, CONFLICT)?;
        let preserve_quota = before.enabled.contains(&host)
            && !before.invalid_config
            && !before.invalid_runtime_config;
        let mut enabled = before.enabled.clone();
        enabled.push(host);
        let lane = if host == Claude && preserve_quota && before.quota_flags.claude {
            "claude-quota"
        } else {
            host.as_lane()
        };
        let helper = self.stage_helper(before, work)?;
        let config = Change::stage(work, CONNECTIONS_FILE, &before.config, &connections(enabled)?)?;
        let runtime_update = if preserve_quota {
            config::HostRuntimeUpdate::Repair(host)
        } else {
            config::HostRuntimeUpdate::Connect(host)
        };
        let runtime_config = self.stage_runtime_config(
            before,
            work,
            before.invalid_runtime_config && req.action == Action::Repair,
            runtime_update,
        )?;
        let plan = InstallPlan {
            host,
            settings_lane: Some(lane.to_owned()),
            helper,
            config,
            runtime_config: Some(runtime_config),
        };
        create(&work.join("plan"), &encode(&plan)?, 0o600)?;
        let tx = self.journal().join("active");
        rename(work, &tx, libc::RENAME_EXCL)?;
        let source = &before.source;
        let receipt = tx.join(host.as_lane());
        let host_file = self.host_file(host);
        let host_dir = host_file.parent().ok_or(UNSAFE)?;
        let publish = || -> Result<()> {
            plan.helper.transfer(self, source, &tx, HELPER, false)?;
            require(self.host_image(host)? == *image, CHANGED)?;
            if image.dir.is_none() {
                if host == Antigravity {
                    let gemini = host_dir.parent().ok_or(UNSAFE)?;
                    if directory(gemini, false)?.is_none() {
                        mkdir(gemini)?;
                    }
                }
                mkdir(host_dir)?;
            }
            self.settings_for_lane(source, lane, host_dir, "install", &receipt)?;
            #[cfg(test)]
            self.checkpoint("installed")?;
            check_receipt(&receipt, image)?;
            self.settings_for_lane(source, lane, host_dir, "verify", &receipt)?;
            self.settings_for_lane(source, lane, host_dir, "audit", &receipt)?;
            if host == Antigravity && preserve_quota && before.quota_flags.antigravity {
                let cli = before.antigravity_cli.as_ref().ok_or(UNSAFE)?;
                require(!cli.conflict && self.antigravity_cli_image()? == *cli, CHANGED)?;
                let cli_file = self.antigravity_cli_file();
                let cli_dir = cli_file.parent().ok_or(UNSAFE)?;
                if cli.dir.is_none() {
                    let gemini = cli_dir.parent().ok_or(UNSAFE)?;
                    if directory(gemini, false)?.is_none() {
                        mkdir(gemini)?;
                    }
                    mkdir(cli_dir)?;
                }
                let cli_receipt = tx.join("antigravity-cli");
                self.settings_for_lane(source, "antigravity-cli", cli_dir, "install", &cli_receipt)?;
                self.settings_for_lane(source, "antigravity-cli", cli_dir, "verify", &cli_receipt)?;
                self.settings_for_lane(source, "antigravity-cli", cli_dir, "audit", &cli_receipt)?;
            }
            #[cfg(test)]
            self.checkpoint("verified")?;
            require(stamp(&self.fixed(), Kind::Fixed)?.as_ref() == Some(&plan.helper.after), CHANGED)?;
            // Commit runtime.json BEFORE connections.json so a crash between the two
            // writes can never expose stale Layer 2 network/quota flags under Ready state.
            if let Some(rc) = &plan.runtime_config {
                rc.transfer(self, source, &tx, config::RUNTIME_CONFIG_FILE, false)?;
            }
            plan.config.transfer(self, source, &tx, CONNECTIONS_FILE, false)?;
            #[cfg(test)]
            self.checkpoint("authorized")?;
            require(
                setup::evaluate_setup_at(true, false, &self.support).state == SetupState::Ready,
                CONFLICT,
            )?;
            self.settings_for_lane(source, lane, host_dir, "verify", &receipt)?;
            require(
                stamp(&self.support.join(CONNECTIONS_FILE), Kind::Private)?.as_ref()
                    == Some(&plan.config.after),
                CONFLICT,
            )?;
            if let Some(rc) = &plan.runtime_config {
                require(
                    stamp(&self.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw)?.as_ref()
                        == Some(&rc.after),
                    CONFLICT,
                )?;
            }
            Ok(())
        };
        if let Err(error) = publish() {
            self.rollback(&tx, source, &plan).map_err(|_| CONFLICT)?;
            return Err(error);
        }
        // Renaming the entire directory is the commit point. A crash before
        // it leaves a single discoverable plan, even after publishing config.
        let committed = self.journal().join(before.next.to_string());
        if rename(&tx, &committed, libc::RENAME_EXCL).is_err() {
            if directory(&tx, true)?.is_some() {
                self.rollback(&tx, source, &plan)?;
            }
            return Err(CONFLICT);
        }
        Ok(Outcome {
            codex_trust_required: req.requires_codex_trust(),
            ..Outcome::new(ConnectionNotice::of(ConnectionCode::HooksInstalled))
        })
    }

    fn set_quota(
        &self,
        req: &Request,
        before: &Snapshot,
        work: &Path,
        enable: bool,
    ) -> Result<Outcome> {
        let host = req.host.ok_or(UNSAFE)?;
        let runtime_config = self.stage_runtime_config(
            before,
            work,
            false,
            config::HostRuntimeUpdate::SetQuota(host, enable),
        )?;
        let source = &before.source;

        // Codex quota is purely a local runtime.json consent flag; never edit ~/.codex/hooks.json.
        if host == Codex {
            runtime_config.transfer(self, source, work, config::RUNTIME_CONFIG_FILE, false)?;
            require(
                stamp(&self.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw)?.as_ref()
                    == Some(&runtime_config.after),
                CONFLICT,
            )?;
            let committed = self.journal().join(before.next.to_string());
            rename(work, &committed, libc::RENAME_EXCL)?;
            return Ok(Outcome::new(ConnectionNotice::for_host(
                if enable {
                    ConnectionCode::HostQuotaEnabled
                } else {
                    ConnectionCode::HostQuotaDisabled
                },
                Codex,
            )));
        }

        // Antigravity quota disable removes our managed CLI statusLine if present and flips runtime.json.
        if host == Antigravity && !enable {
            let cli = before.antigravity_cli.as_ref().ok_or(UNSAFE)?;
            require(!cli.conflict, CONFLICT)?;
            if cli.managed {
                let helper = self.stage_helper(before, work)?;
                helper.transfer(self, source, work, HELPER, false)?;
                let receipt = work.join("remove-antigravity-cli");
                let cli_file = self.antigravity_cli_file();
                let cli_dir = cli_file.parent().ok_or(UNSAFE)?;
                self.settings_for_lane(source, "antigravity-cli", cli_dir, "uninstall", &receipt)?;
                if stamp(&receipt, Kind::Private)?.is_some() {
                    self.settings_for_lane(source, "antigravity-cli", cli_dir, "verify", &receipt)?;
                }
                let after_cli = self.antigravity_cli_image()?;
                require(!after_cli.managed && !after_cli.conflict, CONFLICT)?;
            }
            runtime_config.transfer(self, source, work, config::RUNTIME_CONFIG_FILE, false)?;
            require(
                stamp(&self.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw)?.as_ref()
                    == Some(&runtime_config.after),
                CONFLICT,
            )?;
            let committed = self.journal().join(before.next.to_string());
            rename(work, &committed, libc::RENAME_EXCL)?;
            return Ok(Outcome::new(ConnectionNotice::for_host(
                ConnectionCode::HostQuotaDisabled,
                Antigravity,
            )));
        }

        // Claude (enable/disable) and Antigravity (enable) use the full rollback-safe InstallPlan.
        let (lane, settings_dir, is_antigravity_cli) = match host {
            Claude => {
                let image = before.hosts.first().ok_or(UNSAFE)?;
                require(!image.conflict && image.host == Claude, CONFLICT)?;
                let dir = self.host_file(Claude).parent().ok_or(UNSAFE)?.to_path_buf();
                (if enable { "claude-quota" } else { "claude" }, dir, false)
            }
            Antigravity => {
                let cli = before.antigravity_cli.as_ref().ok_or(UNSAFE)?;
                require(!cli.conflict, CONFLICT)?;
                let dir = self.antigravity_cli_file().parent().ok_or(UNSAFE)?.to_path_buf();
                ("antigravity-cli", dir, true)
            }
            Codex | GrokBuild => return Err(ConnectionCode::UnsupportedQuotaHost),
        };

        let helper = self.stage_helper(before, work)?;
        let config = Change::stage(
            work,
            CONNECTIONS_FILE,
            &before.config,
            &connections(before.enabled.clone())?,
        )?;
        let plan = InstallPlan {
            host,
            settings_lane: Some(lane.to_owned()),
            helper,
            config,
            runtime_config: Some(runtime_config),
        };
        create(&work.join("plan"), &encode(&plan)?, 0o600)?;
        let tx = self.journal().join("active");
        rename(work, &tx, libc::RENAME_EXCL)?;
        let receipt_name = if is_antigravity_cli { "antigravity-cli" } else { host.as_lane() };
        let receipt = tx.join(receipt_name);
        let publish = || -> Result<()> {
            plan.helper.transfer(self, source, &tx, HELPER, false)?;
            if is_antigravity_cli {
                let cli = before.antigravity_cli.as_ref().ok_or(UNSAFE)?;
                require(self.antigravity_cli_image()? == *cli, CHANGED)?;
                if cli.dir.is_none() {
                    let gemini = settings_dir.parent().ok_or(UNSAFE)?;
                    if directory(gemini, false)?.is_none() {
                        mkdir(gemini)?;
                    }
                    mkdir(&settings_dir)?;
                }
            } else {
                let image = before.hosts.first().ok_or(UNSAFE)?;
                require(self.host_image(host)? == *image, CHANGED)?;
                if image.dir.is_none() {
                    mkdir(&settings_dir)?;
                }
            }
            self.settings_for_lane(source, lane, &settings_dir, "install", &receipt)?;
            if !is_antigravity_cli {
                let image = before.hosts.first().ok_or(UNSAFE)?;
                check_receipt(&receipt, image)?;
            }
            self.settings_for_lane(source, lane, &settings_dir, "verify", &receipt)?;
            self.settings_for_lane(source, lane, &settings_dir, "audit", &receipt)?;
            require(stamp(&self.fixed(), Kind::Fixed)?.as_ref() == Some(&plan.helper.after), CHANGED)?;
            if let Some(rc) = &plan.runtime_config {
                rc.transfer(self, source, &tx, config::RUNTIME_CONFIG_FILE, false)?;
            }
            self.settings_for_lane(source, lane, &settings_dir, "verify", &receipt)?;
            if let Some(rc) = &plan.runtime_config {
                require(
                    stamp(&self.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw)?.as_ref()
                        == Some(&rc.after),
                    CONFLICT,
                )?;
            }
            Ok(())
        };
        if let Err(error) = publish() {
            self.rollback(&tx, source, &plan).map_err(|_| CONFLICT)?;
            return Err(error);
        }
        let committed = self.journal().join(before.next.to_string());
        if rename(&tx, &committed, libc::RENAME_EXCL).is_err() {
            if directory(&tx, true)?.is_some() {
                self.rollback(&tx, source, &plan)?;
            }
            return Err(CONFLICT);
        }
        Ok(Outcome::new(ConnectionNotice::for_host(
            if enable {
                ConnectionCode::HostQuotaEnabled
            } else {
                ConnectionCode::HostQuotaDisabled
            },
            host,
        )))
    }

    fn rollback(&self, tx: &Path, source: &Stamp, plan: &InstallPlan) -> Result<()> {
        // Revoke newly granted access first. Never displace an independent save.
        let config = plan.config.transfer(self, source, tx, CONNECTIONS_FILE, true);
        let runtime = plan
            .runtime_config
            .as_ref()
            .map_or(Ok(()), |rc| rc.transfer(self, source, tx, config::RUNTIME_CONFIG_FILE, true));
        let lane = plan.settings_lane.as_deref().unwrap_or(plan.host.as_lane());
        let (receipt_name, settings_file) = if lane == "antigravity-cli" {
            ("antigravity-cli", self.antigravity_cli_file())
        } else {
            (plan.host.as_lane(), self.host_file(plan.host))
        };
        let receipt = tx.join(receipt_name);
        if stamp(&receipt, Kind::Private)?.is_some() {
            let settings_dir = settings_file.parent().ok_or(UNSAFE)?;
            self.settings_for_lane(source, lane, settings_dir, "rollback", &receipt)?;
        }
        if plan.host == Antigravity && lane != "antigravity-cli" {
            let cli_receipt = tx.join("antigravity-cli");
            if stamp(&cli_receipt, Kind::Private)?.is_some() {
                let cli_file = self.antigravity_cli_file();
                let cli_dir = cli_file.parent().ok_or(UNSAFE)?;
                self.settings_for_lane(source, "antigravity-cli", cli_dir, "rollback", &cli_receipt)?;
            }
        }
        plan.helper.transfer(self, source, tx, HELPER, true)?;
        config?;
        runtime?;
        rename(tx, &self.journal().join(format!("recovered-{}", random_id())), libc::RENAME_EXCL)
    }

    fn remove_host(&self, before: &Snapshot, image: &HostImage, tx: &Path) -> Result<()> {
        let host = image.host;
        require(!image.conflict && image.managed && self.host_image(host)? == *image, CONFLICT)?;
        if host == Codex {
            // The helper checks the genuine original receipt named "codex"
            // alongside the new removal receipt, including directory ownership.
            let (path, expected) = before.codex.as_ref().ok_or(CONFLICT)?;
            let (id, bytes) = read(path, Kind::Private)?.ok_or(CONFLICT)?;
            require(&id == expected, CHANGED)?;
            create(&tx.join("codex"), &bytes, 0o600)?;
        }
        let receipt = tx.join(format!("remove-{}", host.as_lane()));
        self.settings(&before.source, host, "uninstall", &receipt)?;
        if stamp(&receipt, Kind::Private)?.is_some() {
            check_receipt(&receipt, image)?;
            self.settings(&before.source, host, "verify", &receipt)?;
        } else {
            // If Codex did not have a file before installation, its exact
            // unedited file can be restored to absence by the original receipt.
            require(host == Codex && metadata(&self.host_file(host))?.is_none(), CONFLICT)?;
        }
        let after = self.host_image(host)?;
        require(!after.managed && !after.conflict, CONFLICT)
    }

    fn remove_antigravity_cli(
        &self,
        before: &Snapshot,
        cli: &AntigravityCliImage,
        tx: &Path,
    ) -> Result<()> {
        require(!cli.conflict && cli.managed && self.antigravity_cli_image()? == *cli, CONFLICT)?;
        let receipt = tx.join("remove-antigravity-cli");
        let file = self.antigravity_cli_file();
        let dir = file.parent().ok_or(UNSAFE)?;
        self.settings_for_lane(&before.source, "antigravity-cli", dir, "uninstall", &receipt)?;
        if stamp(&receipt, Kind::Private)?.is_some() {
            self.settings_for_lane(&before.source, "antigravity-cli", dir, "verify", &receipt)?;
        }
        let after = self.antigravity_cli_image()?;
        require(!after.managed && !after.conflict, CONFLICT)
    }

    fn withdraw(&self, tx: &Path, expected: &Stamp) -> Result<()> {
        for host in CLIENTS {
            let image = self.host_image(host)?;
            require(!image.managed && !image.conflict, CONFLICT)?;
        }
        let cli = self.antigravity_cli_image()?;
        require(!cli.managed && !cli.conflict, CONFLICT)?;
        require(
            expected.sha256 == self.approved
                && stamp(&self.fixed(), Kind::Fixed)?.as_ref() == Some(expected),
            CONFLICT,
        )?;
        let retained = tx.join("withdrawn-helper");
        rename(&self.fixed(), &retained, libc::RENAME_EXCL)?;
        require(stamp(&retained, Kind::Fixed)?.as_ref() == Some(expected), CONFLICT)
    }

    // Revocation is forward-only. A retry inspects the remaining handlers
    // afresh, never reinstalls a hook already removed or re-enables a lane.
    fn revoke(
        &self,
        req: &Request,
        before: &Snapshot,
        tx: &Path,
        stop: impl FnOnce(),
    ) -> Result<Outcome> {
        let all = req.action == Action::PrepareUninstall;
        let mut remaining = before.enabled.clone();
        remaining.retain(|h| !all && Some(*h) != req.host);
        let config =
            Change::stage(tx, CONNECTIONS_FILE, &before.config, &connections(remaining.clone())?)?;
        let runtime_change = if before.runtime_config.is_some() {
            let update = if all {
                config::HostRuntimeUpdate::DisconnectAll
            } else {
                config::HostRuntimeUpdate::Disconnect(req.host.ok_or(UNSAFE)?)
            };
            Some(self.stage_runtime_config(before, tx, all, update)?)
        } else {
            None
        };
        create(&tx.join("revoking"), &encode(&(req.action, req.host, &config))?, 0o600)?;
        if all {
            stop();
            config.transfer(self, &before.source, tx, CONNECTIONS_FILE, false)?;
            if let Some(rc) = &runtime_change {
                rc.transfer(self, &before.source, tx, config::RUNTIME_CONFIG_FILE, false)?;
            }
        }
        let mut result = Outcome::new(ConnectionNotice::of(ConnectionCode::HostDisconnected));
        let mut fixed = before.fixed.clone();
        let need_antigravity_cli_cleanup = matches!(req.host, None | Some(Antigravity))
            && before.antigravity_cli.as_ref().is_some_and(|cli| cli.managed && !cli.conflict);
        if need_antigravity_cli_cleanup
            || before
                .hosts
                .iter()
                .any(|h| h.managed && !h.conflict && (h.host != Codex || before.codex.is_some()))
        {
            let publish = || -> Result<Stamp> {
                let helper = self.stage_helper(before, tx)?;
                create(&tx.join("helper"), &encode(&helper)?, 0o600)?;
                helper.transfer(self, &before.source, tx, HELPER, false)?;
                Ok(helper.after)
            };
            fixed = match publish() {
                Ok(id) => Some(id),
                Err(_) if all => {
                    result
                        .manual
                        .push(ConnectionNotice::of(ConnectionCode::HelperVerificationFailed));
                    return Ok(result);
                }
                Err(e) => return Err(e),
            };
        }
        if !all {
            config.transfer(self, &before.source, tx, CONNECTIONS_FILE, false)?;
            if let Some(rc) = &runtime_change {
                rc.transfer(self, &before.source, tx, config::RUNTIME_CONFIG_FILE, false)?;
            }
        }
        require(
            stamp(&self.support.join(CONNECTIONS_FILE), Kind::Private)?.as_ref() == Some(&config.after),
            CONFLICT,
        )?;
        if let Some(rc) = &runtime_change {
            require(
                stamp(&self.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw)?.as_ref()
                    == Some(&rc.after),
                CONFLICT,
            )?;
        }
        for image in &before.hosts {
            if !image.conflict && !image.managed {
                continue;
            }
            if self.remove_host(before, image, tx).is_err() {
                result.manual.push(ConnectionNotice::for_host(
                    ConnectionCode::ReviewHostHooks,
                    image.host,
                ));
                result.summary = ConnectionNotice::of(ConnectionCode::AuthorizationRevokedReviewHooks);
            } else {
                result.cleaned.push(image.host);
            }
            #[cfg(test)]
            self.checkpoint(image.host.as_lane())?;
        }
        if matches!(req.host, None | Some(Antigravity)) {
            if let Some(cli) = before.antigravity_cli.as_ref().filter(|c| c.managed || c.conflict) {
                if self.remove_antigravity_cli(before, cli, tx).is_err() {
                    result.manual.push(ConnectionNotice::of(
                        ConnectionCode::ReviewAntigravityCliStatusLine,
                    ));
                    result.summary =
                        ConnectionNotice::of(ConnectionCode::AuthorizationRevokedReviewHooks);
                }
            }
        }
        if all {
            if crate::login_item::unregister_for_uninstall().is_err() {
                result.manual.push(ConnectionNotice::of(ConnectionCode::RemoveLoginItemManually));
            }
            result.custom_connectors_remaining =
                setup::has_any_custom_connector_entries(&self.support);
        }
        if remaining.is_empty() && result.manual.is_empty() {
            if let Some(expected) = &fixed {
                if self.withdraw(tx, expected).is_ok() {
                    result.removed = true;
                } else {
                    result.manual.push(ConnectionNotice::of(ConnectionCode::ReviewHelperReferences));
                }
            }
        }
        if all
            && (CLIENTS.iter().any(|&h| !self.host_image(h).is_ok_and(|i| !i.managed && !i.conflict))
                || !self.antigravity_cli_image().is_ok_and(|c| !c.managed && !c.conflict))
            && result.manual.is_empty()
        {
            result.manual.push(ConnectionNotice::of(
                ConnectionCode::HostSettingsChangedDuringRemoval,
            ));
        }
        if all && before.pending.is_some() {
            // An explicit removal supersedes a pending install. Archive even
            // a conflicting receipt so a later retry cannot restore access.
            let active = self.journal().join("active");
            require(stamp(&active.join("plan"), Kind::Private)? == before.pending, CONFLICT)?;
            rename(&active, &tx.join("interrupted-install"), libc::RENAME_EXCL)?;
        }
        if result.manual.is_empty() {
            create(&tx.join("revoked"), b"{}", 0o600)?;
        }
        Ok(result)
    }
}
