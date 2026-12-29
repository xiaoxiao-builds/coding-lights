//! macOS managed settings custody. The coordinating installer supplies the approved
//! directory and executable digest, and durably saves the receipt
//! before commit. This library never discovers client homes or performs installation.
//! The custody checks cover same-UID POSIX ownership and mode. The later installer
//! is responsible for verifying external signatures and any extended ACL policy.
use std::ffi::{CStr, CString, OsStr};
use std::fs::{File, Metadata};
use std::io::{self, ErrorKind, Read, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::managed_hooks::{Host, HookCommands, SETTINGS_MAX_BYTES, edit, merge};

const DIRECTORY_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
const FILE_FLAGS: libc::c_int =
    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
const MAX_HELPER_BYTES: u64 = 128 * 1024 * 1024;
const TRANSACTION_PREFIX: &str = ".coding-lights-settings-";
const STAGED: &CStr = c"staged.json";

fn invalid(label: &'static str) -> io::Error {
    io::Error::new(ErrorKind::InvalidData, label)
}

fn checked_fd(raw: libc::c_int) -> io::Result<File> {
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: A successful syscall uniquely owns this new descriptor.
    Ok(unsafe { File::from_raw_fd(raw) })
}

fn open_at(directory: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    // SAFETY: Directory and terminator stay live; these callers never create a file.
    checked_fd(unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) })
}

fn open_physical_directory(directory: &Path) -> io::Result<File> {
    if !directory.is_absolute() || directory.canonicalize()? != directory {
        return Err(invalid("settings directory must be a canonical physical path"));
    }
    // SAFETY: Root is fixed with no create flags.
    let mut current = checked_fd(unsafe { libc::open(c"/".as_ptr(), DIRECTORY_FLAGS) })?;
    for entry in directory.components().skip(1) {
        let Component::Normal(name) = entry else {
            return Err(invalid("noncanonical settings path component"));
        };
        let leaf = CString::new(name.as_bytes())?;
        current = open_at(&current, &leaf, DIRECTORY_FLAGS)?;
    }
    Ok(current)
}

fn ensure_antigravity_directory(directory: &Path, host: Host) -> io::Result<()> {
    let gemini = directory.parent().ok_or_else(|| invalid("missing Antigravity settings parent"))?;
    let home = gemini.parent().ok_or_else(|| invalid("missing Antigravity home"))?;
    let cli = host == Host::AntigravityCli;
    if directory.file_name().is_none_or(|name| name != if cli { "antigravity-cli" } else { "config" })
        || gemini.file_name().is_none_or(|name| name != ".gemini")
    {
        return Err(invalid("invalid Antigravity settings path"));
    }
    let open_or_create = |parent: &File, leaf: &CStr| {
        match open_at(parent, leaf, DIRECTORY_FLAGS) {
            Err(error) if error.kind() == ErrorKind::NotFound => {
                // SAFETY: parent is a pinned directory FD and leaf is a fixed C string.
                if unsafe { libc::mkdirat(parent.as_raw_fd(), leaf.as_ptr(), 0o700) } != 0 {
                    let error = io::Error::last_os_error();
                    if error.kind() != ErrorKind::AlreadyExists { return Err(error); }
                } else {
                    parent.sync_all()?;
                }
                open_at(parent, leaf, DIRECTORY_FLAGS)
            }
            result => result,
        }
    };
    let account_owned_directory = |file: &File| -> io::Result<()> {
        let info = file.metadata()?;
        // SAFETY: geteuid reads the current process's effective UID.
        if info.uid() != unsafe { libc::geteuid() } || info.mode() & 0o7022 != 0 {
            return Err(invalid("unsafe Antigravity settings ancestor"));
        }
        Ok(())
    };
    let home = open_physical_directory(home)?;
    account_owned_directory(&home)?;
    let gemini = open_or_create(&home, c".gemini")?;
    account_owned_directory(&gemini)?;
    let config = open_or_create(&gemini, if cli { c"antigravity-cli" } else { c"config" })?;
    let expected_dir = host_directory(&config, host)?;
    if host_directory(&open_physical_directory(directory)?, host)? != expected_dir {
        return Err(invalid("Antigravity settings directory changed"));
    }
    Ok(())
}

fn direct_metadata(directory: &File, name: &CStr) -> io::Result<Option<libc::stat>> {
    let mut buffer = MaybeUninit::uninit();
    // SAFETY: Both inputs are valid, and fstatat initializes the writable stat on success.
    let result = unsafe {
        libc::fstatat(
            directory.as_raw_fd(), name.as_ptr(), buffer.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result < 0 {
        let error = io::Error::last_os_error();
        return if error.kind() == ErrorKind::NotFound { Ok(None) } else { Err(error) };
    }
    // SAFETY: fstatat succeeded.
    Ok(Some(unsafe { buffer.assume_init() }))
}

fn named_identity(directory: &File, name: &CStr, fd: &Metadata) -> io::Result<()> {
    let named = direct_metadata(directory, name)?.ok_or_else(|| invalid("settings identity disappeared"))?;
    if fd.dev() != named.st_dev as u64 || fd.ino() != named.st_ino
        || fd.mode() != u32::from(named.st_mode) || fd.uid() != named.st_uid
        || fd.gid() != named.st_gid || fd.nlink() != u64::from(named.st_nlink)
        || fd.size() != named.st_size as u64 || fd.mtime() != named.st_mtime
        || fd.mtime_nsec() != named.st_mtime_nsec || fd.ctime() != named.st_ctime
        || fd.ctime_nsec() != named.st_ctime_nsec
    {
        return Err(invalid("visible settings identity changed"));
    }
    Ok(())
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DirectoryIdentity {
    device: u64,
    inode: u64,
    uid: u32,
    gid: u32,
}

fn private_directory(file: &File) -> io::Result<DirectoryIdentity> {
    let info = file.metadata()?;
    // SAFETY: geteuid has no preconditions.
    if !info.is_dir() || info.mode() & 0o7777 != 0o700 || info.uid() != unsafe { libc::geteuid() } {
        return Err(invalid("settings directory ownership or permissions are unsafe"));
    }
    Ok(DirectoryIdentity { device: info.dev(), inode: info.ino(), uid: info.uid(), gid: info.gid() })
}

fn host_directory(file: &File, host: Host) -> io::Result<DirectoryIdentity> {
    if !matches!(host, Host::Codex | Host::GrokBuild | Host::Antigravity) {
        return private_directory(file);
    }
    let info = file.metadata()?;
    // Codex, Cursor/Grok Build, and Antigravity create settings dirs with default macOS umask
    // (e.g. 0755); require same owner and no group/other write or special bits.
    // SAFETY: geteuid has no preconditions.
    if !info.is_dir() || info.mode() & 0o7022 != 0 || info.uid() != unsafe { libc::geteuid() } {
        return Err(invalid("settings directory ownership or permissions are unsafe"));
    }
    Ok(DirectoryIdentity { device: info.dev(), inode: info.ino(), uid: info.uid(), gid: info.gid() })
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileIdentity {
    device: u64,
    inode: u64,
    uid: u32,
    gid: u32,
    mode: u32,
    size: u64,
    modified: (i64, i64),
    sha256: String,
}

fn pinned_file(info: &Metadata, mode: u32, max_bytes: u64) -> io::Result<()> {
    // SAFETY: geteuid has no preconditions.
    if !info.is_file() || info.nlink() != 1 || info.uid() != unsafe { libc::geteuid() }
        || info.mode() & 0o7777 != mode || info.len() > max_bytes
    {
        return Err(invalid("settings file ownership, type, or permissions are unsafe"));
    }
    Ok(())
}

fn identity(info: &Metadata, sha256: String) -> FileIdentity {
    FileIdentity {
        device: info.dev(), inode: info.ino(), uid: info.uid(), gid: info.gid(),
        mode: info.mode(), size: info.len(), modified: (info.mtime(), info.mtime_nsec()), sha256,
    }
}

fn same_open_state(before: &Metadata, after: &Metadata) -> bool {
    before.dev() == after.dev() && before.ino() == after.ino() && before.uid() == after.uid()
        && before.gid() == after.gid() && before.mode() == after.mode()
        && before.nlink() == after.nlink() && before.size() == after.size()
        && before.mtime() == after.mtime() && before.mtime_nsec() == after.mtime_nsec()
        && before.ctime() == after.ctime() && before.ctime_nsec() == after.ctime_nsec()
}

fn pinned_host_settings_file(info: &Metadata, host: Host, max_bytes: u64) -> io::Result<()> {
    if !matches!(host, Host::Codex | Host::GrokBuild | Host::Antigravity) {
        return pinned_file(info, 0o600, max_bytes);
    }
    // SAFETY: geteuid has no preconditions.
    if !info.is_file() || info.nlink() != 1 || info.uid() != unsafe { libc::geteuid() }
        || info.mode() & 0o7133 != 0 || info.len() > max_bytes
    {
        return Err(invalid("settings file ownership, type, or permissions are unsafe"));
    }
    Ok(())
}

fn read_settings(directory: &File, name: &CStr) -> io::Result<(Option<FileIdentity>, Vec<u8>)> {
    read_host_settings(directory, name, Host::Claude)
}

fn read_host_settings(directory: &File, name: &CStr, host: Host) -> io::Result<(Option<FileIdentity>, Vec<u8>)> {
    let Some(info) = direct_metadata(directory, name)? else { return Ok((None, Vec::new())) };
    // Reject link and non-file entries before obtaining the read descriptor.
    if u32::from(info.st_mode) & u32::from(libc::S_IFMT) != u32::from(libc::S_IFREG) {
        return Err(invalid("settings entry is not a direct regular file"));
    }
    let file = open_at(directory, name, FILE_FLAGS)?;
    let before = file.metadata()?;
    pinned_host_settings_file(&before, host, SETTINGS_MAX_BYTES as u64)?;
    named_identity(directory, name, &before)?;
    let mut bytes = Vec::with_capacity(before.len() as usize);
    (&file).take(SETTINGS_MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    let after = file.metadata()?;
    if bytes.len() as u64 != before.len() || !same_open_state(&before, &after) {
        return Err(invalid("settings changed while reading"));
    }
    named_identity(directory, name, &after)?;
    Ok((Some(identity(&after, format!("{:x}", Sha256::digest(&bytes)))), bytes))
}

/// Authority for the exact fixed helper. The caller supplies the digest from
/// the independently verified candidate, never from the settings document.
pub struct VerifiedHelper {
    path: PathBuf,
    binary: File,
    file: Metadata,
}

impl VerifiedHelper {
    pub fn open(path: &Path, approved_sha256: &str) -> io::Result<Self> {
        if path.file_name() != Some(OsStr::new("coding-lights-native-helper"))
            || path.parent().and_then(Path::file_name) != Some(OsStr::new("native-hook-bin"))
            || approved_sha256.len() != 64
            || !approved_sha256.bytes().all(|part| part.is_ascii_digit() || (b'a'..=b'f').contains(&part))
        {
            return Err(invalid("native Hook helper identity is invalid"));
        }
        let parent = path.parent().ok_or_else(|| invalid("native Hook helper has no directory"))?;
        let directory = open_physical_directory(parent)?;
        private_directory(&directory)?;
        let leaf = c"coding-lights-native-helper";
        let binary = open_at(&directory, leaf, FILE_FLAGS)?;
        let before = binary.metadata()?;
        pinned_file(&before, 0o500, MAX_HELPER_BYTES)?;
        named_identity(&directory, leaf, &before)?;
        let mut reader = (&binary).take(MAX_HELPER_BYTES + 1);
        let mut hasher = Sha256::new();
        let mut buffer = [0; 16 * 1024];
        let mut received = 0;
        loop {
            let count = reader.read(&mut buffer)?;
            if count == 0 { break }
            received += count as u64;
            hasher.update(&buffer[..count]);
        }
        let after = binary.metadata()?;
        if received != before.len() || !same_open_state(&before, &after)
            || format!("{:x}", hasher.finalize()) != approved_sha256
        {
            return Err(invalid("native Hook helper does not match the approved digest"));
        }
        named_identity(&directory, leaf, &after)?;
        let helper = Self { path: path.to_owned(), binary, file: after };
        helper.verify()?;
        Ok(helper)
    }

    fn verify(&self) -> io::Result<()> {
        let parent = self.path.parent().ok_or_else(|| invalid("native Hook helper lost its directory"))?;
        let directory = open_physical_directory(parent)?;
        private_directory(&directory)?;
        if !same_open_state(&self.file, &self.binary.metadata()?) {
            return Err(invalid("native Hook helper identity changed"));
        }
        named_identity(&directory, c"coding-lights-native-helper", &self.file)
    }
}

pub struct SettingsStore {
    path: PathBuf,
    dir: File,
    authority: DirectoryIdentity,
    host: Host,
}

pub struct Snapshot {
    authority: DirectoryIdentity,
    leaf: String,
    file: Option<FileIdentity>,
    bytes: Vec<u8>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    authority: DirectoryIdentity,
    leaf: String,
    before: Option<FileIdentity>,
    installed: Option<FileIdentity>,
    transaction: Option<String>,
    staging: Option<DirectoryIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status_line_connected: Option<bool>,
}

impl Receipt {
    pub fn changed(&self) -> bool { self.transaction.is_some() }
    pub fn transaction_name(&self) -> Option<&str> { self.transaction.as_deref() }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryState {
    Unchanged,
    Before,
    Installed,
    Conflict,
}

pub struct PreparedUpdate<'store, 'helper> {
    store: &'store SettingsStore,
    helper: &'helper VerifiedHelper,
    receipt: Receipt,
}

fn status_line_connected(host: Host, content: &[u8], commands: &HookCommands) -> io::Result<bool> {
    let object = crate::strict_json_object(content)?;
    let line = &object["statusLine"];
    Ok(line["command"].as_str() == Some(commands.status_command(host).as_str())
        && line["type"] == "command" && line["enabled"].as_bool() != Some(false)
        && (host != Host::AntigravityCli || line["stack_with_default"] == true))
}

impl SettingsStore {
    pub fn open(directory: &Path, host: Host) -> io::Result<Self> {
        let dir = open_physical_directory(directory)?;
        let authority = host_directory(&dir, host)?;
        Ok(Self { path: directory.to_owned(), dir, authority, host })
    }

    fn recheck(&self) -> io::Result<()> {
        if host_directory(&self.dir, self.host)? != self.authority
            || host_directory(&open_physical_directory(&self.path)?, self.host)? != self.authority
        {
            return Err(invalid("managed settings directory was replaced"));
        }
        Ok(())
    }

    fn leaf(&self) -> &CStr {
        match self.host { Host::Claude | Host::ClaudeWithQuota | Host::AntigravityCli => c"settings.json", Host::Codex | Host::GrokBuild | Host::Antigravity => c"hooks.json" }
    }

    pub fn snapshot(&self) -> io::Result<Snapshot> {
        self.recheck()?;
        let (file, bytes) = read_host_settings(&self.dir, self.leaf(), self.host)?;
        self.recheck()?;
        Ok(Snapshot { authority: self.authority.clone(), leaf: self.host.filename().to_owned(), file, bytes })
    }

    pub fn verify(&self, helper: &VerifiedHelper, expected_line: Option<bool>) -> io::Result<()> {
        helper.verify()?;
        let snapshot = self.snapshot()?;
        let commands = HookCommands::new(&helper.path)?;
        let current = snapshot.file.as_ref().map(|_| snapshot.bytes.as_slice());
        if merge(self.host, current, &commands)?.changed
            || (expected_line == Some(true) && !status_line_connected(self.host, current.unwrap_or(b"{}"), &commands)?) {
            return Err(invalid("managed settings do not match the approved Hook commands"));
        }
        Ok(())
    }

    pub fn prepare<'store, 'helper>(
        &'store self,
        expected: &Snapshot,
        helper: &'helper VerifiedHelper,
    ) -> io::Result<PreparedUpdate<'store, 'helper>> {
        self.prepare_edit(expected, helper, true)
    }

    fn prepare_edit<'store, 'helper>(
        &'store self,
        expected: &Snapshot,
        helper: &'helper VerifiedHelper,
        install: bool,
    ) -> io::Result<PreparedUpdate<'store, 'helper>> {
        self.recheck()?;
        helper.verify()?;
        if expected.authority != self.authority || expected.leaf != self.host.filename()
            || self.snapshot()?.file != expected.file
        {
            return Err(invalid("settings changed after the rollback snapshot"));
        }
        let commands = HookCommands::new(&helper.path)?;
        let update = edit(self.host, expected.file.as_ref().map(|_| expected.bytes.as_slice()), &commands, install)?;
        let status_line_connected = if install && matches!(self.host, Host::ClaudeWithQuota | Host::AntigravityCli) {
            Some(status_line_connected(self.host, &update.content, &commands)?)
        } else { None };
        let mut receipt = Receipt {
            status_line_connected,
            authority: self.authority.clone(), leaf: self.host.filename().to_owned(),
            before: expected.file.clone(), installed: expected.file.clone(), transaction: None, staging: None,
        };
        if update.changed {
            let mut random = [0; 16];
            getrandom::getrandom(&mut random).map_err(|_| io::Error::other("settings transaction randomness unavailable"))?;
            let name = format!("{TRANSACTION_PREFIX}{:032x}", u128::from_ne_bytes(random));
            let name_c = CString::new(name.as_str())?;
            // SAFETY: The directory is a live verified descriptor and the name is a fresh leaf.
            if unsafe { libc::mkdirat(self.dir.as_raw_fd(), name_c.as_ptr(), 0o700) } != 0 {
                return Err(io::Error::last_os_error());
            }
            let stage = open_at(&self.dir, &name_c, DIRECTORY_FLAGS)?;
            let staging = private_directory(&stage)?;
            // SAFETY: The directory is owned, the basename is fixed, and O_EXCL forbids clobbering.
            let mut file = checked_fd(unsafe {
                libc::openat(
                    stage.as_raw_fd(), STAGED.as_ptr(),
                    libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    0o600,
                )
            })?;
            file.write_all(&update.content)?;
            file.sync_all()?;
            let info = file.metadata()?;
            pinned_file(&info, 0o600, SETTINGS_MAX_BYTES as u64)?;
            named_identity(&stage, STAGED, &info)?;
            receipt.installed = Some(identity(&info, format!("{:x}", Sha256::digest(&update.content))));
            receipt.transaction = Some(name);
            receipt.staging = Some(staging);
            stage.sync_all()?;
            self.dir.sync_all()?;
        }
        self.recheck()?;
        Ok(PreparedUpdate { store: self, helper, receipt })
    }

    fn check_receipt(&self, receipt: &Receipt) -> io::Result<()> {
        if receipt.authority != self.authority || receipt.leaf != self.host.filename()
            || match (&receipt.transaction, &receipt.staging) {
                (Some(name), Some(_)) => receipt.installed.is_none() || receipt.before == receipt.installed
                    || name.strip_prefix(TRANSACTION_PREFIX).is_none_or(|suffix| suffix.len() != 32
                        || !suffix.bytes().all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))),
                (None, None) => receipt.before != receipt.installed,
                _ => true,
            }
        {
            return Err(invalid("settings receipt is not bound to this configuration"));
        }
        Ok(())
    }

    fn stage(&self, receipt: &Receipt) -> io::Result<File> {
        let name = receipt.transaction.as_deref().ok_or_else(|| invalid("settings receipt has no staging directory"))?;
        let stage = open_at(&self.dir, &CString::new(name)?, DIRECTORY_FLAGS)?;
        if Some(&private_directory(&stage)?) != receipt.staging.as_ref() {
            return Err(invalid("settings staging directory was replaced"));
        }
        Ok(stage)
    }

    fn check_stage(&self, receipt: &Receipt, stage: &File) -> io::Result<()> {
        self.recheck()?;
        if private_directory(stage)? != private_directory(&self.stage(receipt)?)? {
            return Err(invalid("settings staging directory moved"));
        }
        Ok(())
    }

    pub fn recovery_state(&self, receipt: &Receipt) -> io::Result<RecoveryState> {
        self.check_receipt(receipt)?;
        let current = self.snapshot()?.file;
        if !receipt.changed() {
            return Ok(if current == receipt.before { RecoveryState::Unchanged } else { RecoveryState::Conflict });
        }
        let stage = self.stage(receipt)?;
        let quarantined = read_host_settings(&stage, STAGED, self.host)?.0;
        self.check_stage(receipt, &stage)?;
        Ok(if current == receipt.before && quarantined == receipt.installed {
            RecoveryState::Before
        } else if current == receipt.installed && quarantined == receipt.before {
            RecoveryState::Installed
        } else {
            RecoveryState::Conflict
        })
    }

    /// Restore only the exact installed inode and content. An unrelated save is
    /// refused, and displaced files are retained in the recorded quarantine.
    pub fn rollback(&self, receipt: &Receipt) -> io::Result<()> {
        match self.recovery_state(receipt)? {
            RecoveryState::Before | RecoveryState::Unchanged => return Ok(()),
            RecoveryState::Installed => (),
            RecoveryState::Conflict => return Err(invalid("settings changed after installation; no restore attempted")),
        }
        let stage = self.stage(receipt)?;
        let staged = read_host_settings(&stage, STAGED, self.host)?.0;
        if staged != receipt.before {
            return Err(invalid("original settings recovery object does not match"));
        }
        self.check_stage(receipt, &stage)?;
        if self.recovery_state(receipt)? != RecoveryState::Installed {
            return Err(invalid("settings changed at the restore boundary"));
        }
        if receipt.before.is_some() {
            self.exchange(&stage, receipt.installed.as_ref(), receipt.before.as_ref())?;
        } else {
            // An earlier absent state is restored by quarantining, never by unlinking.
            rename_at(&self.dir, self.leaf(), &stage, STAGED, libc::RENAME_EXCL)?;
            if !read_host_settings(&stage, STAGED, self.host).is_ok_and(|(file, _)| file == receipt.installed) {
                let _ = rename_at(&stage, STAGED, &self.dir, self.leaf(), libc::RENAME_EXCL);
                stage.sync_all()?;
                self.dir.sync_all()?;
                return Err(invalid("settings changed during absent-state restore; quarantine retained"));
            }
        }
        stage.sync_all()?;
        self.dir.sync_all()?;
        self.check_stage(receipt, &stage)?;
        if self.recovery_state(receipt)? != RecoveryState::Before {
            return Err(invalid("restored settings were replaced; quarantine retained"));
        }
        Ok(())
    }

    fn exchange(
        &self,
        stage: &File,
        expected: Option<&FileIdentity>,
        desired: Option<&FileIdentity>,
    ) -> io::Result<()> {
        rename_at(stage, STAGED, &self.dir, self.leaf(), libc::RENAME_SWAP)?;
        let matched = self.exchange_matches(stage, expected, desired);
        self.finish_exchange(stage, matched)
    }

    fn exchange_matches(&self, stage: &File, expected: Option<&FileIdentity>, desired: Option<&FileIdentity>) -> bool {
        let old = read_host_settings(stage, STAGED, self.host).map(|(file, _)| file);
        let new = read_host_settings(&self.dir, self.leaf(), self.host).map(|(file, _)| file);
        let exact = |result: &io::Result<Option<FileIdentity>>, identity: Option<&FileIdentity>| {
            result.as_ref().is_ok_and(|value| value.as_ref() == identity)
        };
        exact(&old, expected) && exact(&new, desired)
    }

    fn finish_exchange(&self, stage: &File, matched: bool) -> io::Result<()> {
        if matched {
            return Ok(());
        }
        // A second exchange could move an independent save made after the
        // comparison. Keep both paths and let the coordinator resolve conflict.
        stage.sync_all()?;
        self.dir.sync_all()?;
        Err(invalid("settings changed at the atomic exchange; quarantine retained"))
    }
}

impl PreparedUpdate<'_, '_> {
    /// Persist this receipt through the coordinating transaction before commit.
    pub fn receipt(&self) -> &Receipt { &self.receipt }

    pub fn commit(self) -> io::Result<()> {
        self.helper.verify()?;
        let state = self.store.recovery_state(&self.receipt)?;
        if state == RecoveryState::Unchanged { return Ok(()) }
        if state != RecoveryState::Before {
            return Err(invalid("settings changed before commit"));
        }
        let stage = self.store.stage(&self.receipt)?;
        if read_host_settings(&stage, STAGED, self.store.host)?.0 != self.receipt.installed {
            return Err(invalid("staged settings identity changed"));
        }
        self.store.check_stage(&self.receipt, &stage)?;
        if self.store.recovery_state(&self.receipt)? != RecoveryState::Before {
            return Err(invalid("settings changed before the atomic boundary"));
        }
        if self.receipt.before.is_some() {
            self.store.exchange(&stage, self.receipt.before.as_ref(), self.receipt.installed.as_ref())?;
        } else {
            rename_at(&stage, STAGED, &self.store.dir, self.store.leaf(), libc::RENAME_EXCL)?;
        }
        stage.sync_all()?;
        self.store.dir.sync_all()?;
        self.store.check_stage(&self.receipt, &stage)?;
        if self.store.recovery_state(&self.receipt)? != RecoveryState::Installed {
            return Err(invalid("installed settings were replaced; quarantine retained"));
        }
        Ok(())
    }
}

/// The parent directory is held open through publication and commit. Receipts are
/// exclusive transaction objects and cannot replace another operation's evidence.
pub fn configure(operation: &str, host: Host, directory: &Path, helper_path: &Path,
    digest: &str, receipt_path: &Path) -> io::Result<()> {
    let parent = receipt_path.parent().ok_or_else(|| invalid("missing receipt directory"))?;
    if parent == directory || Some(parent) == helper_path.parent() {
        return Err(invalid("receipt must be separate from managed settings and executables"));
    }
    let dir = open_physical_directory(parent)?;
    let authority = private_directory(&dir)?;
    let leaf = CString::new(receipt_path.file_name().ok_or_else(|| invalid("missing receipt name"))?.as_bytes())?;
    if operation == "audit" {
        let store = SettingsStore::open(directory, host)?;
        let expected_line = if matches!(host, Host::ClaudeWithQuota | Host::AntigravityCli | Host::Codex) {
            let (_, bytes) = read_settings(&dir, &leaf)?;
            let receipt: Receipt = serde_json::from_value(crate::strict_json_object(&bytes)?)?;
            if host == Host::Codex { store.check_receipt(&receipt)?; }
            receipt.status_line_connected
        } else { None };
        return store.verify(&VerifiedHelper::open(helper_path, digest)?, expected_line);
    }
    if operation == "rollback" || operation == "verify" {
        let store = SettingsStore::open(directory, host)?;
        let (_, bytes) = read_settings(&dir, &leaf)?;
        let receipt: Receipt = serde_json::from_value(crate::strict_json_object(&bytes)?)?;
        let state = store.recovery_state(&receipt)?;
        if operation == "verify" {
            VerifiedHelper::open(helper_path, digest)?.verify()?;
            return if matches!(state, RecoveryState::Installed | RecoveryState::Unchanged) {
                Ok(())
            } else { Err(invalid("settings no longer match the committed receipt")) };
        }
        if matches!(state, RecoveryState::Before | RecoveryState::Unchanged) {
            return Ok(());
        }
        VerifiedHelper::open(helper_path, digest)?.verify()?;
        return store.rollback(&receipt);
    }
    if !matches!(operation, "install" | "uninstall") { return Err(invalid("unknown settings operation")); }
    if direct_metadata(&dir, &leaf)?.is_some() { return Err(invalid("settings receipt is already occupied")); }
    let helper = VerifiedHelper::open(helper_path, digest)?;
    if operation == "install" && matches!(host, Host::Antigravity | Host::AntigravityCli) {
        ensure_antigravity_directory(directory, host)?;
    }
    let store = SettingsStore::open(directory, host)?;
    if host == Host::Codex && operation == "uninstall" {
        let (_, installed) = read_settings(&dir, c"codex")?;
        let original: Receipt = serde_json::from_value(crate::strict_json_object(&installed)?)?;
        store.check_receipt(&original)?;
        if original.before.is_none() && original.changed() && store.recovery_state(&original)? == RecoveryState::Installed {
            return store.rollback(&original);
        }
    }
    let prepared = store.prepare_edit(&store.snapshot()?, &helper, operation == "install")?;
    let mut random = [0; 16];
    getrandom::getrandom(&mut random).map_err(|_| io::Error::other("receipt randomness unavailable"))?;
    let temp = CString::new(format!(".receipt-{:032x}", u128::from_ne_bytes(random)))?;
    // Exclusive creation and publication keep partially written receipts invisible.
    // SAFETY: the verified directory and generated, terminated leaf stay live.
    let mut file = checked_fd(unsafe { libc::openat(dir.as_raw_fd(), temp.as_ptr(),
        libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_WRONLY | libc::O_CLOEXEC, 0o600) })?;
    serde_json::to_writer(&mut file, prepared.receipt())?;
    file.sync_all()?;
    rename_at(&dir, &temp, &dir, &leaf, libc::RENAME_EXCL)?;
    dir.sync_all()?;
    named_identity(&dir, &leaf, &file.metadata()?)?;
    if private_directory(&open_physical_directory(parent)?)? != authority {
        return Err(invalid("receipt directory changed before commit"));
    }
    prepared.commit()
}

/// Exchange two already verified fixed helpers, retaining the displaced inode
/// in the private transaction directory for exact rollback.
pub fn exchange_helper(stage: &Path, fixed: &Path, staged_hash: &str, fixed_hash: &str) -> io::Result<()> {
    let staged = VerifiedHelper::open(stage, staged_hash)?;
    let installed = VerifiedHelper::open(fixed, fixed_hash)?;
    let parent = |file: &Path| open_physical_directory(file.parent().ok_or_else(|| invalid("missing helper parent"))?);
    let source = parent(stage)?;
    let dest = parent(fixed)?;
    let name = c"coding-lights-native-helper";
    staged.verify()?;
    installed.verify()?;
    rename_at(&source, name, &dest, name, libc::RENAME_SWAP)?;
    source.sync_all()?;
    dest.sync_all()?;
    named_identity(&dest, name, &staged.binary.metadata()?)?;
    named_identity(&source, name, &installed.binary.metadata()?)
}

/// Publish only the prepared bundle, with the old bundle retained under the
/// staging name after an exchange. Open descriptors keep mode restoration
/// attached to the original directory across the atomic rename.
pub fn publish_app(staging: &Path, applications: &Path, replace: bool) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let stage = open_physical_directory(staging)?;
    private_directory(&stage)?;
    let dest = open_physical_directory(applications)?;
    let info = dest.metadata()?;
    let is_system_applications = applications == Path::new("/Applications");
    let valid_dest = if is_system_applications {
        info.uid() == 0 && info.mode() & 0o7002 == 0
    } else {
        info.uid() == unsafe { libc::geteuid() } && info.mode() & 0o7022 == 0
    };
    if applications.file_name() != Some(OsStr::new("Applications"))
        || !valid_dest
        || info.dev() != stage.metadata()?.dev() {
        return Err(invalid("unsafe Applications directory"));
    }
    let name = c"Coding Lights.app";
    let candidate = open_at(&stage, name, DIRECTORY_FLAGS)?;
    let old = if replace { Some(open_at(&dest, name, DIRECTORY_FLAGS)?) } else { None };
    let mut permissions = Vec::new();
    for entry in std::iter::once(&candidate).chain(old.as_ref()) {
        let info = entry.metadata()?;
        if info.uid() != unsafe { libc::geteuid() } || info.mode() & 0o7022 != 0 {
            return Err(invalid("unsafe App root"));
        }
        permissions.push((entry, info.permissions()));
    }
    let result = (|| {
        for (entry, original) in &permissions {
            if original.mode() & 0o200 == 0 {
                entry.set_permissions(std::fs::Permissions::from_mode(original.mode() | 0o200))?;
            }
        }
        named_identity(&stage, name, &candidate.metadata()?)?;
        if let Some(old) = &old { named_identity(&dest, name, &old.metadata()?)?; }
        rename_at(&stage, name, &dest, name, if replace { libc::RENAME_SWAP } else { libc::RENAME_EXCL })
    })();
    for (entry, original) in permissions { entry.set_permissions(original)?; }
    stage.sync_all()?;
    dest.sync_all()?;
    result?;
    named_identity(&dest, name, &candidate.metadata()?)?;
    if let Some(old) = old { named_identity(&stage, name, &old.metadata()?)?; }
    Ok(())
}

fn rename_at(source_dir: &File, source: &CStr, destination_dir: &File, destination: &CStr, flags: libc::c_uint) -> io::Result<()> {
    // SAFETY: Both directory descriptors and both terminated leaf names are live.
    let result = unsafe {
        libc::renameatx_np(source_dir.as_raw_fd(), source.as_ptr(), destination_dir.as_raw_fd(), destination.as_ptr(), flags)
    };
    if result == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, DirBuilder, OpenOptions, Permissions};
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt, symlink};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let mut random = [0; 16];
            getrandom::getrandom(&mut random).unwrap();
            let root = std::env::temp_dir().canonicalize().unwrap()
                .join(format!("cl-settings-case-{:032x}", u128::from_ne_bytes(random)));
            DirBuilder::new().mode(0o700).create(&root).unwrap();
            Self(root)
        }

        fn helper_path(&self) -> PathBuf {
            self.0.join("native-hook-bin/coding-lights-native-helper")
        }

        fn helper(&self) -> VerifiedHelper {
            let path = self.helper_path();
            DirBuilder::new().mode(0o700).create(path.parent().unwrap()).unwrap();
            make_file(&path, b"synthetic approved executable", 0o500);
            let digest = format!("{:x}", Sha256::digest(b"synthetic approved executable"));
            VerifiedHelper::open(&path, &digest).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn make_file(path: &Path, data: &[u8], mode: u32) {
        let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).unwrap();
        file.write_all(data).unwrap();
        file.set_permissions(Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn installs_host_settings_and_restores_the_exact_original_inode() {
        let user = br#"{ "user": "unrelated" }"#;
        for host in [Host::Claude, Host::GrokBuild, Host::Codex, Host::Antigravity] {
            let fixture = Fixture::new();
            let helper = fixture.helper();
            let path = fixture.0.join(host.filename());
            make_file(&path, user, 0o600);
            let old_info = path.metadata().unwrap();
            let store = SettingsStore::open(&fixture.0, host).unwrap();
            let snapshot = store.snapshot().unwrap();
            let prepared = store.prepare(&snapshot, &helper).unwrap();
            let receipt: Receipt = serde_json::from_slice(&serde_json::to_vec(prepared.receipt()).unwrap()).unwrap();
            assert_eq!(store.recovery_state(&receipt).unwrap(), RecoveryState::Before);
            prepared.commit().unwrap();
            assert_eq!(store.recovery_state(&receipt).unwrap(), RecoveryState::Installed);
            store.verify(&helper, None).unwrap();
            let installed = crate::strict_json_object(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(installed["user"], "unrelated");
            let unchanged = store.prepare(&store.snapshot().unwrap(), &helper).unwrap();
            assert!(!unchanged.receipt().changed());
            unchanged.commit().unwrap();
            store.rollback(&receipt).unwrap();
            store.rollback(&receipt).unwrap();
            assert_eq!(store.recovery_state(&receipt).unwrap(), RecoveryState::Before);
            assert_eq!(fs::read(&path).unwrap(), user);
            assert_eq!(path.metadata().unwrap().ino(), old_info.ino());
        }
    }

    #[test]
    fn antigravity_creates_missing_settings_dirs_without_following_links() {
        let fixture = Fixture::new();
        let config = fixture.0.join(".gemini/config");
        ensure_antigravity_directory(&config, Host::Antigravity).unwrap();
        ensure_antigravity_directory(&config, Host::Antigravity).unwrap();
        assert_eq!(config.symlink_metadata().unwrap().mode() & 0o7777, 0o700);
        assert!(!config.join("hooks.json").exists());

        let fresh = Fixture::new();
        std::os::unix::fs::symlink(fixture.0.join(".gemini"), fresh.0.join(".gemini")).unwrap();
        assert!(ensure_antigravity_directory(&fresh.0.join(".gemini/config"), Host::Antigravity).is_err());
    }

    #[test]
    fn absent_specification_is_restored_and_cannot_overwrite_a_new_user_file() {
        let fixture = Fixture::new();
        let helper = fixture.helper();
        let path = fixture.0.join("hooks.json");
        let store = SettingsStore::open(&fixture.0, Host::GrokBuild).unwrap();
        let before = store.snapshot().unwrap();
        let prepared = store.prepare(&before, &helper).unwrap();
        let receipt = prepared.receipt().clone();
        prepared.commit().unwrap();
        store.rollback(&receipt).unwrap();
        assert!(!path.exists());
        assert_eq!(store.recovery_state(&receipt).unwrap(), RecoveryState::Before);
        let late = store.prepare(&before, &helper).unwrap();
        make_file(&path, br#"{"independent":true}"#, 0o600);
        assert!(late.commit().is_err());
        assert_eq!(fs::read(&path).unwrap(), br#"{"independent":true}"#);
    }

    #[test]
    fn boundary_exchange_preserves_a_concurrent_third_state_and_its_quarantine() {
        let fixture = Fixture::new();
        let helper = fixture.helper();
        let path = fixture.0.join("hooks.json");
        make_file(&path, br#"{"first":true}"#, 0o600);
        let store = SettingsStore::open(&fixture.0, Host::GrokBuild).unwrap();
        let prepared = store.prepare(&store.snapshot().unwrap(), &helper).unwrap();
        let receipt = prepared.receipt();
        let stage = store.stage(receipt).unwrap();
        let handoff = fixture.0.join("user-stage");
        let independent = br#"{"independent":true}"#;
        make_file(&handoff, independent, 0o600);
        fs::rename(&handoff, &path).unwrap();
        assert!(store.exchange(&stage, receipt.before.as_ref(), receipt.installed.as_ref()).is_err());
        assert_eq!(store.snapshot().unwrap().file, receipt.installed);
        assert_eq!(read_settings(&stage, STAGED).unwrap().1, independent);
        assert_eq!(store.recovery_state(receipt).unwrap(), RecoveryState::Conflict);
        assert!(store.rollback(receipt).is_err());
        assert_eq!(store.snapshot().unwrap().file, receipt.installed);
    }

    #[test]
    fn a_save_after_comparing_the_exchange_remains_at_the_visible_path() {
        let fixture = Fixture::new();
        let helper = fixture.helper();
        let path = fixture.0.join("hooks.json");
        let handoff = fixture.0.join("user-stage");
        make_file(&path, br#"{"first":true}"#, 0o600);
        let store = SettingsStore::open(&fixture.0, Host::GrokBuild).unwrap();
        let prepared = store.prepare(&store.snapshot().unwrap(), &helper).unwrap();
        let receipt = prepared.receipt();
        let stage = store.stage(receipt).unwrap();
        let independent = br#"{"at-exchange":true}"#;
        make_file(&handoff, independent, 0o600);
        fs::rename(&handoff, &path).unwrap();
        rename_at(&stage, STAGED, &store.dir, store.leaf(), libc::RENAME_SWAP).unwrap();
        let matched = store.exchange_matches(&stage, receipt.before.as_ref(), receipt.installed.as_ref());
        assert!(!matched);
        assert_eq!(store.snapshot().unwrap().file, receipt.installed);

        let later = br#"{"after-compare":true}"#;
        make_file(&handoff, later, 0o600);
        fs::rename(&handoff, &path).unwrap();
        assert!(store.finish_exchange(&stage, matched).is_err());
        assert_eq!(fs::read(&path).unwrap(), later);
        assert_eq!(read_settings(&stage, STAGED).unwrap().1, independent);
        assert_eq!(store.recovery_state(receipt).unwrap(), RecoveryState::Conflict);
    }

    #[test]
    fn refuses_links_permissions_wrong_digest_and_changed_helper() {
        let fixture = Fixture::new();
        let helper = fixture.helper();
        assert!(VerifiedHelper::open(&fixture.helper_path(), &"0".repeat(64)).is_err());
        let source = fixture.0.join("user-original.json");
        let path = fixture.0.join("settings.json");
        make_file(&source, b"{}", 0o600);
        let store = SettingsStore::open(&fixture.0, Host::Claude).unwrap();
        let directory_link = fixture.0.join("directory-link");
        symlink(&fixture.0, &directory_link).unwrap();
        assert!(SettingsStore::open(&directory_link, Host::Claude).is_err());
        symlink(&source, &path).unwrap();
        assert!(store.snapshot().is_err());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&source, &path).unwrap();
        assert!(store.snapshot().is_err());
        fs::remove_file(&path).unwrap();
        make_file(&path, b"{}", 0o644);
        assert!(store.snapshot().is_err());
        fs::set_permissions(&path, Permissions::from_mode(0o600)).unwrap();
        let prepared = store.prepare(&store.snapshot().unwrap(), &helper).unwrap();
        fs::set_permissions(fixture.helper_path(), Permissions::from_mode(0o700)).unwrap();
        assert!(prepared.commit().is_err());
        assert_eq!(fs::read(path).unwrap(), b"{}");
    }

    #[test]
    fn codex_grok_build_and_antigravity_accept_0755_dir_and_0644_hooks_but_reject_group_writable() {
        for (host, rel_dir) in [
            (Host::Codex, ".codex"),
            (Host::GrokBuild, ".cursor"),
            (Host::Antigravity, ".gemini/config"),
        ] {
            let fixture = Fixture::new();
            let helper = fixture.helper();
            let dir = fixture.0.join(rel_dir);
            if let Some(parent) = dir.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            DirBuilder::new().mode(0o755).create(&dir).unwrap();
            fs::set_permissions(&dir, Permissions::from_mode(0o755)).unwrap();
            let hooks = dir.join("hooks.json");
            make_file(&hooks, b"{}", 0o644);
            if host == Host::Antigravity {
                ensure_antigravity_directory(&dir, host).unwrap();
            }
            let store = SettingsStore::open(&dir, host).unwrap();
            let snapshot = store.snapshot().unwrap();
            let prepared = store.prepare(&snapshot, &helper).unwrap();
            prepared.commit().unwrap();
            store.verify(&helper, None).unwrap();

            fs::set_permissions(&hooks, Permissions::from_mode(0o664)).unwrap();
            assert!(store.snapshot().is_err());
            fs::set_permissions(&hooks, Permissions::from_mode(0o600)).unwrap();
            fs::set_permissions(&dir, Permissions::from_mode(0o775)).unwrap();
            assert!(SettingsStore::open(&dir, host).is_err());
        }
    }
}
