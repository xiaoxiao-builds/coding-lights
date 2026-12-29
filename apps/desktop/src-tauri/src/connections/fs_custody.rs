//! Low-level macOS filesystem custody, inode stamping, atomic swap/rename,
//! and transactional staging helpers for connection management.
use super::engine::{Engine, HostImage};
use super::{Action, ConnectionCode, Request, Result};
use crate::{runtime_config as config, setup::{self, ManagedHost}};
use serde::{Deserialize, Serialize};
use std::{
    ffi::CString,
    fs::{File, Metadata, OpenOptions},
    io::{ErrorKind, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
        },
    },
    path::{Path, PathBuf},
    time::Duration,
};
use ManagedHost::{Antigravity, Claude, Codex, GrokBuild};

pub(super) const HELPER: &str = "native-hook-bin/coding-lights-native-helper";
pub(super) const BINARY: &str = "coding-lights-native-helper";
pub(super) const JOURNAL: &str = "connection-transactions";
pub(super) const CLIENTS: [ManagedHost; 4] = ManagedHost::ALL;
pub(super) const UNSAFE: ConnectionCode = ConnectionCode::UnsafePaths;
pub(super) const CHANGED: ConnectionCode = ConnectionCode::FilesOrConfirmationChanged;
pub(super) const CONFLICT: ConnectionCode = ConnectionCode::SettingsChangedOrUnclear;
pub(super) const INVALID_HELPER: ConnectionCode = ConnectionCode::HelperIntegrityFailed;
pub(super) const DMG: ConnectionCode = ConnectionCode::MoveOffDmg;
pub(super) const ANTIGRAVITY_CLI_DISPLAY_FILE: &str = "~/.gemini/antigravity-cli/settings.json";
pub(super) const RUNTIME_CONFIG_DISPLAY_FILE: &str = "<support>/runtime.json";
pub(super) const TTL: Duration = Duration::from_secs(120);

pub(super) fn require(ok: bool, error: ConnectionCode) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(error)
    }
}

pub(super) fn encode(value: &impl Serialize) -> Result<Vec<u8>> {
    serde_json::to_vec(value).map_err(|_| UNSAFE)
}

impl Request {
    pub(super) fn normalize(self) -> Result<Self> {
        require(
            (self.action == Action::PrepareUninstall) == self.host.is_none(),
            ConnectionCode::InvalidHostForAction,
        )?;
        if self.quota_action().is_some() && self.host.is_some_and(|host| !host.supports_quota()) {
            return Err(ConnectionCode::UnsupportedQuotaHost);
        }
        Ok(self)
    }

    pub(super) fn installing(&self) -> bool {
        matches!(self.action, Action::Connect | Action::Repair)
    }

    pub(super) fn quota_action(&self) -> Option<bool> {
        match self.action {
            Action::EnableQuota => Some(true),
            Action::DisableQuota => Some(false),
            _ => None,
        }
    }

    pub(super) fn requires_codex_trust(&self) -> bool {
        self.installing() && self.host == Some(Codex)
    }
}

pub(super) fn random_id() -> String {
    let mut bytes = [0u8; 32];
    // SAFETY: the OS fills exactly the writable array.
    unsafe { libc::arc4random_buf(bytes.as_mut_ptr().cast(), bytes.len()) };
    hex(&bytes)
}

pub(super) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub(super) fn digest(bytes: &[u8]) -> String {
    // CommonCrypto is part of libSystem. Every input is capped below 128 MiB.
    unsafe extern "C" {
        fn CC_SHA256(data: *const libc::c_void, len: u32, output: *mut u8) -> *mut u8;
    }
    let mut out = [0; 32];
    // SAFETY: the input slice and 32-byte digest buffer live through this call.
    unsafe { CC_SHA256(bytes.as_ptr().cast(), bytes.len() as u32, out.as_mut_ptr()) };
    hex(&out)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Stamp {
    pub(super) device: u64,
    pub(super) inode: u64,
    pub(super) uid: u32,
    pub(super) gid: u32,
    pub(super) mode: u32,
    pub(super) size: u64,
    pub(super) modified: (i64, i64),
    pub(super) sha256: String,
}

impl Stamp {
    pub(super) fn new(m: &Metadata, sha256: String) -> Self {
        Self {
            device: m.dev(),
            inode: m.ino(),
            uid: m.uid(),
            gid: m.gid(),
            mode: m.mode(),
            size: m.len(),
            modified: (m.mtime(), m.mtime_nsec()),
            sha256,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Private,
    PrivateRw,
    Settings(ManagedHost),
    Fixed,
    Executable,
    Binding,
}

pub(super) fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match path.symlink_metadata() {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        _ => Err(UNSAFE),
    }
}

pub(super) fn owned(m: &Metadata) -> bool {
    // SAFETY: geteuid has no preconditions.
    m.uid() == unsafe { libc::geteuid() }
}

pub(super) fn directory(path: &Path, private: bool) -> Result<Option<Stamp>> {
    let Some(m) = metadata(path)? else { return Ok(None) };
    require(
        m.is_dir()
            && owned(&m)
            && m.mode() & 0o7022 == 0
            && (!private || m.mode() & 0o7777 == 0o700)
            && path.canonicalize().ok().as_deref() == Some(path),
        UNSAFE,
    )?;
    let mut id = Stamp::new(&m, String::new());
    // Directory contents change independently (including the daemon's leases).
    id.size = 0;
    id.modified = (0, 0);
    Ok(Some(id))
}

pub(super) fn open_dir(path: &Path) -> Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW_ANY)
        .open(path)
        .map_err(|_| UNSAFE)
}

pub(super) fn sync_parent(path: &Path) -> Result<()> {
    open_dir(path.parent().ok_or(UNSAFE)?)?.sync_all().map_err(|_| UNSAFE)
}

pub(super) fn mkdir(path: &Path) -> Result<()> {
    if directory(path, true)?.is_none() {
        let parent = path.parent().ok_or(UNSAFE)?;
        require(directory(parent, false)?.is_some(), UNSAFE)?;
        let dir = open_dir(parent)?;
        let name = leaf(path)?;
        // SAFETY: the directory descriptor and single leaf remain valid.
        require(unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o700) } == 0, UNSAFE)?;
        dir.sync_all().map_err(|_| UNSAFE)?;
        require(directory(path, true)?.is_some(), UNSAFE)?;
    }
    Ok(())
}

pub(super) fn read(path: &Path, kind: Kind) -> Result<Option<(Stamp, Vec<u8>)>> {
    let Some(named) = metadata(path)? else { return Ok(None) };
    let mode = named.mode() & 0o7777;
    let (safe, limit) = match kind {
        Kind::Private => (matches!(mode, 0o400 | 0o600), 64 * 1024),
        Kind::PrivateRw => (mode == 0o600, 64 * 1024),
        Kind::Settings(Claude) => (mode == 0o600, 8 * 1024 * 1024),
        Kind::Settings(Codex | Antigravity | GrokBuild) => (mode & 0o7133 == 0, 8 * 1024 * 1024),
        Kind::Fixed => (mode == 0o500, 128 * 1024 * 1024),
        Kind::Executable => (mode & 0o7022 == 0 && mode & 0o100 != 0, 128 * 1024 * 1024),
        Kind::Binding => (mode & 0o7333 == 0, 65),
    };
    let owner_ok = owned(&named)
        || (matches!(kind, Kind::Executable | Kind::Binding) && named.uid() == 0);
    require(
        safe && named.is_file()
            && owner_ok
            && named.nlink() == 1
            && named.len() <= limit
            && path.canonicalize().ok().as_deref() == Some(path),
        UNSAFE,
    )?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW_ANY | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| UNSAFE)?;
    let same = |m: Metadata| {
        Stamp::new(&m, String::new()) == Stamp::new(&named, String::new())
            && m.nlink() == 1
            && (m.ctime(), m.ctime_nsec()) == (named.ctime(), named.ctime_nsec())
    };
    require(file.metadata().is_ok_and(same), CHANGED)?;
    let mut bytes = Vec::with_capacity(named.len() as usize);
    (&file).take(limit + 1).read_to_end(&mut bytes).map_err(|_| UNSAFE)?;
    require(
        bytes.len() as u64 == named.len()
            && file.metadata().is_ok_and(same)
            && path.symlink_metadata().is_ok_and(same),
        CHANGED,
    )?;
    Ok(Some((Stamp::new(&named, digest(&bytes)), bytes)))
}

pub(super) fn stamp(path: &Path, kind: Kind) -> Result<Option<Stamp>> {
    Ok(read(path, kind)?.map(|(id, _)| id))
}

pub(super) fn create(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    require(directory(path.parent().ok_or(UNSAFE)?, true)?.is_some(), UNSAFE)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .custom_flags(libc::O_NOFOLLOW_ANY)
        .open(path)
        .map_err(|_| UNSAFE)?;
    file.write_all(bytes).and_then(|_| file.sync_all()).map_err(|_| UNSAFE)?;
    sync_parent(path)
}

pub(super) fn leaf(path: &Path) -> Result<CString> {
    CString::new(path.file_name().ok_or(UNSAFE)?.as_bytes()).map_err(|_| UNSAFE)
}

// Never replace an uninspected object. A swap retains the displaced inode
// until both sides have been checked, including on recovery.
pub(super) fn rename(from: &Path, to: &Path, flags: u32) -> Result<()> {
    let src = open_dir(from.parent().ok_or(UNSAFE)?)?;
    let dst = open_dir(to.parent().ok_or(UNSAFE)?)?;
    let a = leaf(from)?;
    let b = leaf(to)?;
    // SAFETY: descriptors pin the physical parents and the names are single components.
    require(
        unsafe { libc::renameatx_np(src.as_raw_fd(), a.as_ptr(), dst.as_raw_fd(), b.as_ptr(), flags) }
            == 0,
        CONFLICT,
    )?;
    src.sync_all().and_then(|_| dst.sync_all()).map_err(|_| CONFLICT)
}

pub(super) fn checkout_helper_path() -> Result<PathBuf> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(3).ok_or(INVALID_HELPER)?;
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    Ok(root.join(format!(".cache/native-helper-darwin-{arch}")).join(BINARY))
}

pub(super) fn host_display_file(host: ManagedHost) -> &'static str {
    host.display_settings_file()
}

pub(super) fn resolve_checkout_setup_home(real_home: &Path, support: &Path) -> Result<PathBuf> {
    let default_support = real_home
        .join("Library/Application Support")
        .join(config::DEFAULT_APP_SUPPORT_DIR_NAME);
    require(support != default_support, UNSAFE)?;
    let dev_home = support.join("dev-home");
    mkdir(support)?;
    mkdir(&dev_home)?;
    Ok(dev_home)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    pub(super) before: Option<Stamp>,
    pub(super) after: Stamp,
}

impl Change {
    pub(super) fn stage(tx: &Path, name: &str, before: &Option<Stamp>, bytes: &[u8]) -> Result<Self> {
        let path = tx.join(name);
        let fixed = name == HELPER;
        if fixed {
            mkdir(&tx.join("native-hook-bin"))?;
        }
        let mode = if fixed { 0o500 } else { 0o600 };
        let hash = digest(bytes);
        if let Some(old) = before.as_ref().filter(|id| id.sha256 == hash && id.mode & 0o7777 == mode) {
            return Ok(Self { before: before.clone(), after: old.clone() });
        }
        let kind = if fixed {
            Kind::Fixed
        } else if name == config::RUNTIME_CONFIG_FILE {
            Kind::PrivateRw
        } else {
            Kind::Private
        };
        create(&path, bytes, mode)?;
        let after = stamp(&path, kind)?.ok_or(UNSAFE)?;
        require(after.sha256 == hash, CHANGED)?;
        Ok(Self { before: before.clone(), after })
    }

    pub(super) fn transfer(
        &self,
        engine: &Engine,
        source: &Stamp,
        tx: &Path,
        name: &str,
        undo: bool,
    ) -> Result<()> {
        let stage = tx.join(name);
        let live = engine.support.join(name);
        let kind = if name == HELPER {
            Kind::Fixed
        } else if name == config::RUNTIME_CONFIG_FILE {
            Kind::PrivateRw
        } else {
            Kind::Private
        };
        let old = self.before.as_ref();
        let new = Some(&self.after);
        let (expected, desired) = if undo { (new, old) } else { (old, new) };
        let current = stamp(&live, kind)?;
        if old == new {
            return require(current.as_ref() == old, CONFLICT);
        }
        let staged = stamp(&stage, kind)?;
        if undo && current.as_ref() == desired && staged.as_ref() == expected {
            return Ok(());
        }
        require(current.as_ref() == expected && staged.as_ref() == desired, CONFLICT)?;
        match (expected, desired) {
            (None, _) => rename(&stage, &live, libc::RENAME_EXCL)?,
            (_, None) => rename(&live, &stage, libc::RENAME_EXCL)?,
            (Some(from), Some(to)) if name == HELPER => {
                let ok = engine
                    .command(source)?
                    .arg("exchange-helper")
                    .arg(&stage)
                    .arg(&live)
                    .args([&to.sha256, &from.sha256])
                    .status()
                    .is_ok_and(|s| s.success());
                require(ok, CONFLICT)?;
            }
            _ => rename(&stage, &live, libc::RENAME_SWAP)?,
        }
        require(
            stamp(&live, kind)?.as_ref() == desired && stamp(&stage, kind)?.as_ref() == expected,
            CONFLICT,
        )
    }
}

// Only identities live in the plan. File contents stay in their private
// staging locations. No recovered path or executable comes from JSON.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct InstallPlan {
    pub(super) host: ManagedHost,
    #[serde(default)]
    pub(super) settings_lane: Option<String>,
    pub(super) helper: Change,
    pub(super) config: Change,
    #[serde(default)]
    pub(super) runtime_config: Option<Change>,
}

pub(super) fn connections(mut hosts: Vec<ManagedHost>) -> Result<Vec<u8>> {
    hosts.sort();
    hosts.dedup();
    encode(&setup::ConnectionsFile {
        schema_version: setup::CONNECTIONS_SCHEMA_VERSION,
        enabled_hosts: hosts,
    })
}

pub(super) fn check_receipt(receipt: &Path, image: &HostImage) -> Result<()> {
    let (_, bytes) = read(receipt, Kind::Private)?.ok_or(CONFLICT)?;
    let doc = coding_lights_os_lite::private_files::parse_strict_json_object(&bytes)
        .map_err(|_| CONFLICT)?;
    let original = serde_json::from_value::<Option<Stamp>>(doc.get("before").cloned().ok_or(CONFLICT)?)
        .map_err(|_| CONFLICT)?;
    require(original == image.file, CONFLICT)?;
    if let Some(id) = &image.dir {
        require(
            doc["authority"]["device"] == id.device && doc["authority"]["inode"] == id.inode,
            CONFLICT,
        )?;
    }
    Ok(())
}
