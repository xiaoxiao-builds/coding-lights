//! Host environment detection, snapshot inspection, helper verification, and
//! Tauri command entry points for macOS connection setup.
use super::executor::Outcome;
use super::fs_custody::{
    checkout_helper_path, directory, read, require, resolve_checkout_setup_home, stamp, Kind,
    Stamp, CLIENTS, CONFLICT, DMG, HELPER, INVALID_HELPER, JOURNAL, UNSAFE,
};
use super::managed_hooks;
use super::preview::{Confirmations, Snapshot};
use super::{
    Action, ConnectionCode, Preview, QuotaFlags, Request, Result, SetupCapabilities,
};
use crate::{
    bundle, runtime_config as config,
    setup::{self, ManagedHost, SetupStatus, CONNECTIONS_FILE},
};
use std::{
    env, fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::{Manager, WebviewWindow};
use ManagedHost::{Antigravity, Claude, Codex, GrokBuild};

fn managed_hook_host(host: ManagedHost) -> managed_hooks::Host {
    match host {
        Claude => managed_hooks::Host::Claude,
        Codex => managed_hooks::Host::Codex,
        Antigravity => managed_hooks::Host::Antigravity,
        GrokBuild => managed_hooks::Host::GrokBuild,
    }
}

pub(super) fn detect_installed_hosts(home: &Path) -> Vec<ManagedHost> {
    let mut found = Vec::new();
    let has_app = |name: &str| {
        Path::new("/Applications").join(name).exists()
            || home.join("Applications").join(name).exists()
    };
    if home.join(".claude").exists()
        || has_app("Claude.app")
        || home.join(".local/bin/claude").exists()
        || Path::new("/opt/homebrew/bin/claude").exists()
        || Path::new("/usr/local/bin/claude").exists()
    {
        found.push(Claude);
    }
    if home.join(".codex").exists()
        || has_app("Codex.app")
        || Path::new("/opt/homebrew/bin/codex").exists()
        || Path::new("/usr/local/bin/codex").exists()
    {
        found.push(Codex);
    }
    if home.join(".gemini").exists() || has_app("Antigravity.app") {
        found.push(Antigravity);
    }
    if home.join(".cursor").exists()
        || has_app("Cursor.app")
        || has_app("Grok Build.app")
    {
        found.push(GrokBuild);
    }
    found
}

fn bundled_connect_cli_path() -> Option<String> {
    let exe = env::current_exe().ok()?.canonicalize().ok()?;
    let app_root = setup::app_bundle_root_from_exe(&exe)?;
    let connect = app_root.join("Contents/Resources/runtime/connect");
    let meta = fs::symlink_metadata(&connect).ok()?;
    let mode = meta.mode();
    if !meta.file_type().is_file() || (mode & 0o100) == 0 || (mode & 0o022) != 0 {
        return None;
    }
    let canonical = connect.canonicalize().ok()?;
    if canonical != connect {
        return None;
    }
    Some(canonical.to_string_lossy().into_owned())
}

pub(super) fn capabilities(app: &tauri::AppHandle) -> Result<SetupCapabilities> {
    let real_home = env::var_os("HOME").map(PathBuf::from);
    let detected_hosts = real_home
        .as_deref()
        .map(detect_installed_hosts)
        .unwrap_or_default();
    let support = crate::coding_lights_app_support_dir().ok();
    let quota = support
        .as_deref()
        .map(config::read_host_quota_flags)
        .unwrap_or_default();
    let custom_connectors = support
        .as_deref()
        .map(setup::list_verified_custom_connectors)
        .unwrap_or_default();
    let login_item = crate::login_item::current_status_for_app(app)
        .unwrap_or(crate::login_item::LoginItemStatus::Unavailable);
    Ok(SetupCapabilities {
        detected_hosts,
        quota_enabled: QuotaFlags {
            claude: quota.claude,
            codex: quota.codex,
            antigravity: quota.antigravity,
        },
        login_item,
        custom_connectors,
        connect_cli_path: bundled_connect_cli_path(),
    })
}

pub(super) async fn blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|_| ConnectionCode::OperationInterrupted)?
}

fn authorize(window: &WebviewWindow) -> Result<PathBuf> {
    if window.label() != crate::SETUP_LABEL {
        return Err(ConnectionCode::UseSetupWindow);
    }
    let exe = env::current_exe().map_err(|_| UNSAFE)?;
    let physical = exe.canonicalize().map_err(|_| UNSAFE)?;
    if crate::setup_is_running_from_dmg(window.app_handle())
        || [&exe, &physical]
            .into_iter()
            .any(|p| setup::is_running_from_dmg_at(p, setup::path_is_on_readonly_volume).unwrap_or(true))
    {
        return Err(DMG);
    }
    require(exe == physical, UNSAFE)?;
    Ok(physical)
}

pub(super) fn preview(window: WebviewWindow, request: Request) -> Result<Preview> {
    let app = window.app_handle();
    let transition = app.state::<crate::SetupTransitionLock>();
    let _guard = transition.lock();
    Engine::current(&window)?.preview(&app.state::<Confirmations>(), request)
}

pub(super) fn apply(
    window: WebviewWindow,
    request: Request,
    token: String,
) -> Result<(SetupStatus, Outcome)> {
    let app = window.app_handle();
    let transition = app.state::<crate::SetupTransitionLock>();
    let guard = transition.lock();
    let engine = Engine::current(&window)?;
    let checked = engine.confirm(&app.state::<Confirmations>(), request, token)?;
    let result = engine.execute(checked, || {
        crate::sync_monitored_app_lifecycle_observer(app, false);
        crate::breaks::sync_workspace_observer(app, false);
        app.state::<crate::embedded_runtime::EmbeddedRuntime>().stop();
    });
    // Even a partial removal or a failed rollback can change authorization.
    let status = crate::refresh_setup_state_locked(app, &guard);
    let outcome = result?;
    // Never report clean revocation if a revoked host's isolated `database-reader`
    // subprocess failed to confirm termination/reap!
    if app
        .try_state::<crate::embedded_runtime::EmbeddedRuntime>()
        .is_some_and(|rt| rt.notice() == "revocation-unconfirmed")
    {
        return Err(ConnectionCode::OperationInterrupted);
    }
    Ok((status, outcome))
}

pub(super) struct Engine {
    pub(super) home: PathBuf,
    pub(super) support: PathBuf,
    pub(super) source: PathBuf,
    pub(super) approved: String,
    pub(super) binding: Option<PathBuf>,
    pub(super) dmg: bool,
    #[cfg(test)]
    pub(super) interrupt: Option<fn(&Engine, &str) -> Result<()>>,
}

#[derive(PartialEq, Eq)]
pub(super) struct HostImage {
    pub(super) host: ManagedHost,
    pub(super) dir: Option<Stamp>,
    pub(super) file: Option<Stamp>,
    pub(super) managed: bool,
    pub(super) foreign: bool,
    pub(super) status_line_foreign: bool,
    pub(super) conflict: bool,
}

#[derive(PartialEq, Eq)]
pub(super) struct AntigravityCliImage {
    pub(super) dir: Option<Stamp>,
    pub(super) file: Option<Stamp>,
    pub(super) managed: bool,
    pub(super) foreign: bool,
    pub(super) conflict: bool,
}

impl HostImage {
    // Read-only hints backed by the native helper's single managed_hooks schema.
    fn inspect(&mut self, bytes: &[u8], fixed: &Path) -> Result<()> {
        let commands = managed_hooks::HookCommands::new(fixed).map_err(|_| CONFLICT)?;
        let observed = managed_hooks::inspect(managed_hook_host(self.host), bytes, &commands)
            .map_err(|_| CONFLICT)?;
        self.managed = observed.managed;
        self.foreign = observed.foreign;
        self.status_line_foreign = observed.status_line_foreign;
        Ok(())
    }
}

impl AntigravityCliImage {
    fn inspect(&mut self, bytes: &[u8], fixed: &Path) -> Result<()> {
        let commands = managed_hooks::HookCommands::new(fixed).map_err(|_| CONFLICT)?;
        let observed = managed_hooks::inspect(managed_hooks::Host::AntigravityCli, bytes, &commands)
            .map_err(|_| CONFLICT)?;
        self.managed = observed.managed;
        self.foreign = observed.foreign;
        Ok(())
    }
}

impl Engine {
    pub(super) fn current(window: &WebviewWindow) -> Result<Self> {
        let exe = authorize(window)?;
        let real_home = PathBuf::from(env::var_os("HOME").ok_or(UNSAFE)?);
        let support = crate::coding_lights_app_support_dir().map_err(|_| UNSAFE)?;
        bundle::validate_backend_env_and_paths(&support).map_err(|_| UNSAFE)?;
        let (home, source, approved, binding) =
            if let Some(bundle_root) = setup::app_bundle_root_from_exe(&exe) {
                require(
                    support
                        == real_home
                            .join("Library/Application Support")
                            .join(config::DEFAULT_APP_SUPPORT_DIR_NAME),
                    UNSAFE,
                )?;
                let runtime = bundle_root.join("Contents/Resources/runtime");
                let (source, approved) = bundle::validate_bundled_runtime_dir(&runtime)
                    .map_err(|_| INVALID_HELPER)?;
                (real_home, source, approved, Some(runtime.join("config/native-helper.sha256")))
            } else {
                require(!crate::is_official_app(window.app_handle()), INVALID_HELPER)?;
                let dev_home = resolve_checkout_setup_home(&real_home, &support)?;
                let source = checkout_helper_path()?;
                require(
                    env::var_os("CODING_LIGHT_NATIVE_HELPER").as_deref() == Some(source.as_os_str()),
                    INVALID_HELPER,
                )?;
                (
                    dev_home,
                    source,
                    env::var("CODING_LIGHT_NATIVE_HELPER_SHA256").map_err(|_| INVALID_HELPER)?,
                    None,
                )
            };
        Ok(Self {
            home,
            support,
            source,
            approved,
            binding,
            dmg: false,
            #[cfg(test)]
            interrupt: None,
        })
    }

    pub(super) fn host_file(&self, host: ManagedHost) -> PathBuf {
        self.home.join(host.relative_settings_file())
    }

    pub(super) fn antigravity_cli_file(&self) -> PathBuf {
        self.home.join(".gemini/antigravity-cli/settings.json")
    }

    pub(super) fn journal(&self) -> PathBuf {
        self.support.join(JOURNAL)
    }

    pub(super) fn fixed(&self) -> PathBuf {
        self.support.join(HELPER)
    }

    pub(super) fn verified(&self) -> Result<(Stamp, Vec<u8>)> {
        if let Some(binding) = &self.binding {
            let (_, bytes) = read(binding, Kind::Binding)?.ok_or(INVALID_HELPER)?;
            require(bytes == format!("{}\n", self.approved).as_bytes(), INVALID_HELPER)?;
        }
        let (id, bytes) = read(&self.source, Kind::Executable)?.ok_or(INVALID_HELPER)?;
        require(
            !bytes.is_empty()
                && id.sha256 == self.approved
                && (self.binding.is_none() || id.mode & 0o222 == 0),
            INVALID_HELPER,
        )?;
        Ok((id, bytes))
    }

    pub(super) fn command(&self, expected: &Stamp) -> Result<Command> {
        require(self.verified()?.0 == *expected, INVALID_HELPER)?;
        let mut cmd = Command::new(&self.source);
        cmd.env_clear()
            .current_dir(&self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Ok(cmd)
    }

    pub(super) fn settings_for_lane(
        &self,
        source: &Stamp,
        lane: &str,
        settings_dir: &Path,
        operation: &str,
        receipt: &Path,
    ) -> Result<()> {
        let ok = self
            .command(source)?
            .args(["settings", operation, lane])
            .arg(settings_dir)
            .arg(self.fixed())
            .arg(&self.approved)
            .arg(receipt)
            .status()
            .is_ok_and(|s| s.success());
        require(ok, CONFLICT)
    }

    pub(super) fn settings(
        &self,
        source: &Stamp,
        host: ManagedHost,
        operation: &str,
        receipt: &Path,
    ) -> Result<()> {
        let file = self.host_file(host);
        self.settings_for_lane(source, host.as_lane(), file.parent().ok_or(UNSAFE)?, operation, receipt)
    }

    #[cfg(test)]
    pub(super) fn checkpoint(&self, name: &str) -> Result<()> {
        self.interrupt.map_or(Ok(()), |f| f(self, name))
    }

    pub(super) fn host_image(&self, host: ManagedHost) -> Result<HostImage> {
        let file = self.host_file(host);
        if host == Antigravity {
            let _ = directory(&self.home.join(".gemini"), false)?;
        }
        let dir = directory(file.parent().ok_or(UNSAFE)?, host == Claude)?;
        let mut image = HostImage {
            host,
            dir,
            file: None,
            managed: false,
            foreign: false,
            status_line_foreign: false,
            conflict: false,
        };
        if let Some((id, bytes)) = read(&file, Kind::Settings(host))? {
            image.file = Some(id);
            image.conflict = image.inspect(&bytes, &self.fixed()).is_err();
        }
        Ok(image)
    }

    pub(super) fn antigravity_cli_image(&self) -> Result<AntigravityCliImage> {
        let _ = directory(&self.home.join(".gemini"), false)?;
        let file = self.antigravity_cli_file();
        let dir = directory(file.parent().ok_or(UNSAFE)?, false)?;
        let mut image = AntigravityCliImage {
            dir,
            file: None,
            managed: false,
            foreign: false,
            conflict: false,
        };
        if let Some((id, bytes)) = read(&file, Kind::Settings(Claude))? {
            image.file = Some(id);
            image.conflict = image.inspect(&bytes, &self.fixed()).is_err();
        }
        Ok(image)
    }

    fn history(&self, want_codex: bool) -> Result<(u64, Option<(PathBuf, Stamp)>)> {
        let mut next = 1;
        let mut codex = None;
        let mut unchanged = None;
        let dir = self.journal();
        if directory(&dir, true)?.is_none() {
            return Ok((next, None));
        }
        let mut entries = vec![];
        for item in fs::read_dir(&dir).map_err(|_| UNSAFE)? {
            let item = item.map_err(|_| UNSAFE)?;
            if let Some(n) = item.file_name().to_str().and_then(|s| s.parse::<u64>().ok()) {
                next = next.max(n.checked_add(1).ok_or(UNSAFE)?);
                if want_codex {
                    entries.push((n, item.path()));
                }
            }
        }
        entries.sort_unstable();
        for (_, tx) in entries.into_iter().rev() {
            require(directory(&tx, true)?.is_some(), UNSAFE)?;
            let path = tx.join("codex");
            if let Some((id, raw)) = read(&path, Kind::Private)? {
                // A no-op reconnect must not hide the receipt that created
                // hooks.json. Follow only a chain for the very same inode.
                let receipt = coding_lights_os_lite::private_files::parse_strict_json_object(&raw)
                    .map_err(|_| CONFLICT)?;
                if unchanged.as_ref().is_some_and(|v| v != &receipt["installed"]) {
                    break;
                }
                codex = Some((path, id));
                if !receipt["transaction"].is_null() || receipt["installed"].is_null() {
                    break;
                }
                unchanged = Some(receipt["installed"].clone());
            }
        }
        Ok((next, codex))
    }

    pub(super) fn snapshot(&self, req: &Request) -> Result<Snapshot> {
        require(!self.dmg, DMG)?;
        require(config::private_support_dir_is_safe(&self.support).unwrap_or(false), UNSAFE)?;
        let mut directories = vec![
            directory(&self.home, false)?,
            directory(&self.support, true)?,
            directory(&self.support.join("native-hook-bin"), true)?,
            directory(&self.journal(), true)?,
        ];
        require(directories[0].is_some(), UNSAFE)?;
        let (source, _) = self.verified()?;
        let binding = self.binding.as_ref().map(|p| stamp(p, Kind::Binding)).transpose()?.flatten();
        let fixed = stamp(&self.fixed(), Kind::Fixed)?;
        let cfg = read(&self.support.join(CONNECTIONS_FILE), Kind::Private)?;
        let parsed = cfg
            .as_ref()
            .and_then(|(_, bytes)| std::str::from_utf8(bytes).ok())
            .and_then(|raw| setup::parse_connections_json(raw).ok());
        let invalid_config = cfg.is_some() && parsed.is_none();
        require(
            !invalid_config || matches!(req.action, Action::Repair | Action::PrepareUninstall),
            ConnectionCode::InvalidConnectionsConfig,
        )?;
        let enabled = parsed.unwrap_or_default();
        let runtime_cfg = read(&self.support.join(config::RUNTIME_CONFIG_FILE), Kind::PrivateRw)?;
        let parsed_quota = runtime_cfg
            .as_ref()
            .map(|(_, bytes)| config::parse_host_quota_flags(bytes));
        let invalid_runtime_config = parsed_quota.as_ref().is_some_and(std::result::Result::is_err);
        require(
            !invalid_runtime_config || matches!(req.action, Action::Repair | Action::PrepareUninstall),
            ConnectionCode::InvalidRuntimeConfig,
        )?;
        let quota_flags = parsed_quota
            .and_then(std::result::Result::ok)
            .unwrap_or_default();
        if let (Some(_), Some(host)) = (req.quota_action(), req.host) {
            require(
                enabled.contains(&host),
                ConnectionCode::ConnectHostBeforeQuota,
            )?;
        }
        let active = self.journal().join("active");
        directories.push(directory(&active, true)?);
        let pending = stamp(&active.join("plan"), Kind::Private)?;
        let mut pending_receipts = vec![];
        let pending_antigravity_cli_receipt = if pending.is_some() {
            for host in CLIENTS {
                pending_receipts.push((host, stamp(&active.join(host.as_lane()), Kind::Private)?));
            }
            stamp(&active.join("antigravity-cli"), Kind::Private)?
        } else {
            None
        };
        let mut hosts = vec![];
        for host in CLIENTS {
            if req.host.is_none() || req.host == Some(host) || pending.is_some() {
                hosts.push(self.host_image(host)?);
            }
        }
        let antigravity_cli =
            if req.host.is_none() || req.host == Some(Antigravity) || pending.is_some() {
                Some(self.antigravity_cli_image()?)
            } else {
                None
            };
        let need_codex_receipt =
            !req.installing() && req.quota_action().is_none() && matches!(req.host, None | Some(Codex));
        let (next, mut codex) = self.history(need_codex_receipt)?;
        if req.action == Action::PrepareUninstall {
            if let Some((_, Some(id))) = pending_receipts.iter().find(|(h, _)| *h == Codex) {
                codex = Some((active.join("codex"), id.clone()));
            }
        }
        Ok(Snapshot {
            source,
            binding,
            fixed,
            directories,
            hosts,
            antigravity_cli,
            config: cfg.map(|v| v.0),
            invalid_config,
            runtime_config: runtime_cfg.map(|v| v.0),
            invalid_runtime_config,
            quota_flags,
            enabled,
            next,
            codex,
            pending,
            pending_receipts,
            pending_antigravity_cli_receipt,
        })
    }
}
