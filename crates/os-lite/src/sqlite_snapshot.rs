use std::io;
use std::path::{Path, PathBuf};

pub const SNAPSHOT_CONTAINER_NAME: &str = "coding-lights-sqlite-snapshots-v1";
pub const VALID_SCOPES: [&str; 3] = ["codex", "grok-build", "antigravity"];

#[derive(Debug, Clone, Copy, Default)]
pub struct SnapshotLimits {
    pub max_family_bytes: Option<u64>,
    pub max_main_bytes: Option<u64>,
    pub max_companion_bytes: Option<u64>,
}

/// Checks whether an external SQLite family (`main`, `-wal`, `-shm`) exists as owned single-link
/// regular files within the specified byte limits.
pub fn sqlite_family_is_bounded(database_path: &Path, limits: SnapshotLimits) -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::sqlite_family_is_bounded(database_path, limits)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (database_path, limits);
        false
    }
}

/// Recovers stale snapshot leases left behind by dead processes (scoped to allowed hosts).
pub fn recover_stale_leases(allowed_scopes: Option<&[&str]>) -> usize {
    #[cfg(target_os = "macos")]
    {
        macos::recover_stale_leases(allowed_scopes)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = allowed_scopes;
        0
    }
}

/// Private `0700` APFS CoW SQLite snapshot lease.
/// Clones `main` + `-wal` (never touching vendor `-shm`) and verifies zero source/WAL drift
/// across the clone window before returning. Once acquired, APFS copy-on-write physically
/// isolates the cloned files from subsequent writes to the live vendor database.
pub struct SqliteSnapshotLease {
    #[cfg(target_os = "macos")]
    inner: macos::LeaseInner,
    #[cfg(not(target_os = "macos"))]
    _phantom: (),
}

impl SqliteSnapshotLease {
    pub fn acquire(
        database_path: &Path,
        scope: &str,
        limits: SnapshotLimits,
    ) -> io::Result<Self> {
        #[cfg(target_os = "macos")]
        {
            Ok(Self {
                inner: macos::acquire_lease(database_path, scope, limits)?,
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (database_path, scope, limits);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "External SQLite inspection requires a verified zero-data-copy snapshot",
            ))
        }
    }

    pub fn snapshot_db_path(&self) -> &Path {
        #[cfg(target_os = "macos")]
        {
            &self.inner.snapshot_db
        }
        #[cfg(not(target_os = "macos"))]
        {
            Path::new("")
        }
    }

    pub fn lease_dir(&self) -> &Path {
        #[cfg(target_os = "macos")]
        {
            &self.inner.lease_dir
        }
        #[cfg(not(target_os = "macos"))]
        {
            Path::new("")
        }
    }

    /// Re-verifies that the source SQLite family (`main`, `-wal`, `-shm`) did not drift during
    /// inspection. Any drift invalidates the sample!
    pub fn verify_stable(&self) -> io::Result<()> {
        #[cfg(target_os = "macos")]
        {
            self.inner.verify_stable()
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(io::Error::from(io::ErrorKind::Unsupported))
        }
    }

    /// Explicitly removes the private lease directory after verifying lease integrity.
    /// Does not re-check the live vendor DB because APFS CoW already isolated the snapshot
    /// once `acquire()` verified zero drift across cloning `main` + `-wal`.
    pub fn finish(self) -> io::Result<()> {
        #[cfg(target_os = "macos")]
        {
            self.inner.cleanup_strict()
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(io::Error::from(io::ErrorKind::Unsupported))
        }
    }
}

/// Exposes lease directory path creation for tests that simulate a killed worker leaving a stale lease.
#[cfg(target_os = "macos")]
pub fn create_synthetic_stale_lease_for_test(scope: &str, dead_pid: u32) -> io::Result<PathBuf> {
    macos::create_synthetic_stale_lease(scope, dead_pid)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::collections::BTreeMap;
    use std::ffi::{CStr, CString};
    use std::fs::{self, DirBuilder, File, Metadata};
    use std::mem::MaybeUninit;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    use std::path::Component;

    const FILE_FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
    const DIRECTORY_FLAGS: libc::c_int =
        libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_DIRECTORY;
    const CLONE_NOFOLLOW: u32 = 0x0001;
    const SNAPSHOT_LEASE_ATTEMPTS: usize = 8;
    const MAX_SNAPSHOT_CONTAINER_ENTRIES: usize = 64;
    const FAMILY_MEMBERS: [(&str, &str); 3] = [("main", ""), ("wal", "-wal"), ("shm", "-shm")];
    const SNAPSHOT_MEMBER_NAMES: [&str; 3] = ["snapshot.db", "snapshot.db-wal", "snapshot.db-shm"];

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) struct Fingerprint {
        device: u64,
        inode: u64,
        mode: u32,
        links: u64,
        uid: u32,
        gid: u32,
        size: u64,
        modified: (i64, i64),
        changed: (i64, i64),
    }

    impl From<&Metadata> for Fingerprint {
        fn from(value: &Metadata) -> Self {
            Self {
                device: value.dev(),
                inode: value.ino(),
                mode: value.mode(),
                links: value.nlink(),
                uid: value.uid(),
                gid: value.gid(),
                size: value.size(),
                modified: (value.mtime(), value.mtime_nsec()),
                changed: (value.ctime(), value.ctime_nsec()),
            }
        }
    }

    fn invalid() -> io::Error {
        io::Error::from(io::ErrorKind::InvalidData)
    }

    fn current_uid() -> u32 {
        // SAFETY: geteuid has no preconditions.
        unsafe { libc::geteuid() }
    }

    fn split_path(value: &str) -> io::Result<(&Path, CString)> {
        if !value.starts_with('/')
            || value.len() > 4096
            || value[1..].split('/').any(|name| matches!(name, "" | "." | ".."))
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let path = Path::new(value);
        let parent = path.parent().ok_or_else(invalid)?;
        let leaf = path.file_name().ok_or_else(invalid)?;
        let leaf = CString::new(leaf.as_bytes())?;
        Ok((parent, leaf))
    }

    fn descriptor(fd: libc::c_int) -> io::Result<File> {
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: successful open returned a fresh owned file descriptor.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn open_at(directory: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
        // SAFETY: directory is live and name is NUL-terminated.
        descriptor(unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) })
    }

    fn open_directory(path: &Path) -> io::Result<File> {
        // SAFETY: "/" is a static NUL-terminated literal.
        let mut directory = descriptor(unsafe { libc::open(c"/".as_ptr(), DIRECTORY_FLAGS) })?;
        for entry in path.components().skip(1) {
            let Component::Normal(entry) = entry else {
                return Err(invalid());
            };
            let name = CString::new(entry.as_bytes())?;
            directory = open_at(&directory, &name, DIRECTORY_FLAGS)?;
        }
        Ok(directory)
    }

    fn same_directory(left: &Metadata, right: &Metadata) -> bool {
        left.dev() == right.dev()
            && left.ino() == right.ino()
            && left.mode() == right.mode()
            && left.uid() == right.uid()
            && left.gid() == right.gid()
    }

    fn inspect_direct_at(directory: &File, name: &CStr) -> io::Result<libc::stat> {
        let mut buffer = MaybeUninit::uninit();
        // SAFETY: directory is open, name is NUL-terminated, buffer is writable.
        let result = unsafe {
            libc::fstatat(
                directory.as_raw_fd(),
                name.as_ptr(),
                buffer.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: fstatat succeeded and initialized buffer.
        Ok(unsafe { buffer.assume_init() })
    }

    fn stat_matches(info: &Metadata, named: &libc::stat) -> bool {
        info.dev() == named.st_dev as u64
            && info.ino() == named.st_ino
            && info.mode() == u32::from(named.st_mode)
            && info.nlink() == u64::from(named.st_nlink)
            && info.uid() == named.st_uid
            && info.gid() == named.st_gid
            && info.size() == named.st_size as u64
            && info.mtime() == named.st_mtime
            && info.mtime_nsec() == named.st_mtime_nsec
            && info.ctime() == named.st_ctime
            && info.ctime_nsec() == named.st_ctime_nsec
    }

    fn require_file(info: &Metadata, uid: u32) -> io::Result<()> {
        if !info.is_file() || info.nlink() != 1 || info.uid() != uid {
            return Err(invalid());
        }
        Ok(())
    }

    fn require_private_directory(info: &Metadata, uid: u32) -> io::Result<()> {
        if !info.is_dir() || info.mode() & 0o7777 != 0o700 || info.uid() != uid {
            return Err(invalid());
        }
        Ok(())
    }

    fn recheck_source(
        directory_path: &Path,
        physical_directory: &Path,
        directory_info: &Metadata,
        leaf: &CStr,
        source: &File,
        before: &Metadata,
    ) -> io::Result<()> {
        if fs::canonicalize(directory_path)? != physical_directory {
            return Err(invalid());
        }
        let directory = open_directory(physical_directory)?;
        if !same_directory(directory_info, &directory.metadata()?)
            || Fingerprint::from(before) != Fingerprint::from(&source.metadata()?)
            || !stat_matches(before, &inspect_direct_at(&directory, leaf)?)
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub(super) fn native_clone(source: &File, directory: &File, leaf: &CStr) -> io::Result<()> {
        // SAFETY: source and directory are open descriptors and leaf is NUL-terminated.
        let result = unsafe {
            libc::fclonefileat(
                source.as_raw_fd(),
                directory.as_raw_fd(),
                leaf.as_ptr(),
                CLONE_NOFOLLOW,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn clone_file(source_path: &str, destination_path: &str) -> io::Result<()> {
        clone_file_with(source_path, destination_path, native_clone)
    }

    pub(super) fn clone_file_with(
        source_path: &str,
        destination_path: &str,
        clone: impl FnOnce(&File, &File, &CStr) -> io::Result<()>,
    ) -> io::Result<()> {
        let (source_parent_path, source_leaf) = split_path(source_path)?;
        let (destination_parent_path, destination_leaf) = split_path(destination_path)?;
        let uid = current_uid();

        let physical_source_parent = fs::canonicalize(source_parent_path)?;
        let source_parent = open_directory(&physical_source_parent)?;
        let source_parent_info = source_parent.metadata()?;
        let named_source = inspect_direct_at(&source_parent, &source_leaf)?;
        if named_source.st_mode & libc::S_IFMT != libc::S_IFREG {
            return Err(invalid());
        }
        let source = open_at(&source_parent, &source_leaf, FILE_FLAGS)?;
        let source_info = source.metadata()?;
        require_file(&source_info, uid)?;
        if !stat_matches(&source_info, &named_source) {
            return Err(invalid());
        }

        let destination_parent = open_directory(destination_parent_path)?;
        let destination_parent_info = destination_parent.metadata()?;
        require_private_directory(&destination_parent_info, uid)?;
        if destination_parent_info.dev() != source_info.dev() {
            return Err(io::Error::from_raw_os_error(libc::EXDEV));
        }
        match inspect_direct_at(&destination_parent, &destination_leaf) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
            Ok(_) => return Err(io::Error::from(io::ErrorKind::AlreadyExists)),
        }
        recheck_source(
            source_parent_path,
            &physical_source_parent,
            &source_parent_info,
            &source_leaf,
            &source,
            &source_info,
        )?;

        clone(&source, &destination_parent, &destination_leaf)?;

        let new_file = open_at(&destination_parent, &destination_leaf, FILE_FLAGS)?;
        let new_info = new_file.metadata()?;
        require_file(&new_info, uid)?;
        if new_info.dev() != source_info.dev()
            || new_info.ino() == source_info.ino()
            || !stat_matches(&new_info, &inspect_direct_at(&destination_parent, &destination_leaf)?)
        {
            return Err(invalid());
        }

        let verify = || -> io::Result<()> {
            if new_info.size() != source_info.size() {
                return Err(invalid());
            }
            // SAFETY: new_file is a verified private file descriptor.
            if unsafe { libc::fchmod(new_file.as_raw_fd(), 0o600) } != 0 {
                return Err(io::Error::last_os_error());
            }
            let private = new_file.metadata()?;
            require_file(&private, uid)?;
            let live_directory = open_directory(destination_parent_path)?;
            if private.mode() & 0o7777 != 0o600
                || !same_directory(&destination_parent_info, &live_directory.metadata()?)
                || !stat_matches(
                    &private,
                    &inspect_direct_at(&live_directory, &destination_leaf)?,
                )
            {
                return Err(invalid());
            }
            recheck_source(
                source_parent_path,
                &physical_source_parent,
                &source_parent_info,
                &source_leaf,
                &source,
                &source_info,
            )
        };
        if let Err(error) = verify() {
            if let Ok(current) = inspect_direct_at(&destination_parent, &destination_leaf)
                && current.st_dev as u64 == new_info.dev()
                && current.st_ino == new_info.ino()
            {
                // SAFETY: unlinks only the verified cloned inode inside the private destination dir.
                unsafe {
                    libc::unlinkat(destination_parent.as_raw_fd(), destination_leaf.as_ptr(), 0);
                }
            }
            return Err(error);
        }
        Ok(())
    }

    fn require_private_direct_dir(candidate: &Path) -> io::Result<Fingerprint> {
        let s = candidate.to_str().ok_or_else(invalid)?;
        if !s.starts_with('/') {
            return Err(invalid());
        }
        let direct = fs::symlink_metadata(candidate)?;
        let uid = current_uid();
        if !direct.is_dir()
            || direct.uid() != uid
            || (direct.mode() & 0o077) != 0
            || fs::canonicalize(candidate)? != candidate
        {
            return Err(invalid());
        }
        Ok(Fingerprint::from(&direct))
    }

    fn inspect_safe_snapshot_file(candidate: &Path) -> Option<Fingerprint> {
        let direct = fs::symlink_metadata(candidate).ok()?;
        let uid = current_uid();
        if !direct.is_file()
            || direct.nlink() != 1
            || direct.uid() != uid
            || (direct.mode() & 0o077) != 0
            || fs::canonicalize(candidate).ok().as_deref() != Some(candidate)
        {
            return None;
        }
        Some(Fingerprint::from(&direct))
    }

    fn read_bounded_names(dir: &Path, max_entries: usize) -> io::Result<Option<Vec<String>>> {
        let mut names = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if names.len() >= max_entries {
                return Ok(None);
            }
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                return Ok(None);
            };
            names.push(name);
        }
        Ok(Some(names))
    }

    fn parse_lease_info(name: &str) -> Option<(u32, Option<&str>)> {
        if let Some(rest) = name.strip_prefix("lease-host-") {
            let mut parts = rest.split('-');
            let first = parts.next()?;
            let (scope, pid_str, nonce) = if first == "grok" {
                let second = parts.next()?;
                if second != "build" {
                    return None;
                }
                ("grok-build", parts.next()?, parts.next()?)
            } else {
                (first, parts.next()?, parts.next()?)
            };
            if parts.next().is_some()
                || !VALID_SCOPES.contains(&scope)
                || nonce.len() != 32
                || !nonce.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return None;
            }
            let pid: u32 = pid_str.parse().ok()?;
            return (pid > 0).then_some((pid, Some(scope)));
        }
        if let Some(rest) = name.strip_prefix("lease-") {
            let mut parts = rest.split('-');
            let first = parts.next()?;
            let (pid_str, nonce) = match first {
                "v1" => (parts.next()?, parts.next()?),
                "v2" => {
                    let p = parts.next()?;
                    let _a = parts.next()?;
                    let b = parts.next()?;
                    (p, b)
                }
                p => (p, parts.next()?),
            };
            if parts.next().is_some()
                || nonce.len() != 32
                || !nonce.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            {
                return None;
            }
            let pid: u32 = pid_str.parse().ok()?;
            return (pid > 0).then_some((pid, None));
        }
        None
    }

    fn process_is_definitely_dead(pid: u32) -> bool {
        if pid == 0 || pid > i32::MAX as u32 {
            return false;
        }
        // SAFETY: kill(pid, 0) checks existence without delivering a signal.
        let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
        res != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    fn remove_lease_if_safe(candidate: &Path, expected_identity: Option<(u64, u64)>) -> bool {
        let Some(name) = candidate.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        if parse_lease_info(name).is_none() {
            return false;
        }
        let Ok(dir_before) = require_private_direct_dir(candidate) else {
            return false;
        };
        if let Some((dev, ino)) = expected_identity
            && (dir_before.device != dev || dir_before.inode != ino)
        {
            return false;
        }
        let Ok(dir_fd) = open_directory(candidate) else {
            return false;
        };
        let Ok(dir_fd_meta) = dir_fd.metadata() else {
            return false;
        };
        if dir_fd_meta.dev() != dir_before.device || dir_fd_meta.ino() != dir_before.inode {
            return false;
        }
        let Ok(Some(names)) = read_bounded_names(candidate, SNAPSHOT_MEMBER_NAMES.len()) else {
            return false;
        };
        if names.iter().any(|n| !SNAPSHOT_MEMBER_NAMES.contains(&n.as_str())) {
            return false;
        }
        let mut members = Vec::new();
        for file_name in names {
            let member_path = candidate.join(&file_name);
            let Some(fp) = inspect_safe_snapshot_file(&member_path) else {
                return false;
            };
            let Ok(leaf) = CString::new(file_name.as_bytes()) else {
                return false;
            };
            members.push((leaf, fp));
        }
        let Ok(dir_after) = require_private_direct_dir(candidate) else {
            return false;
        };
        if dir_before != dir_after {
            return false;
        }
        for (leaf, fp) in members {
            let Ok(live) = inspect_direct_at(&dir_fd, &leaf) else {
                return false;
            };
            if live.st_dev as u64 != fp.device
                || live.st_ino != fp.inode
                || u32::from(live.st_mode) != fp.mode
                || u64::from(live.st_nlink) != fp.links
                || live.st_uid != fp.uid
            {
                return false;
            }
            // SAFETY: unlinks only the verified regular snapshot inode inside the opened lease dir.
            if unsafe { libc::unlinkat(dir_fd.as_raw_fd(), leaf.as_ptr(), 0) } != 0 {
                return false;
            }
        }
        let Ok(dir_final) = require_private_direct_dir(candidate) else {
            return false;
        };
        if dir_final.device != dir_before.device || dir_final.inode != dir_before.inode {
            return false;
        }
        fs::remove_dir(candidate).is_ok()
    }

    fn resolve_snapshot_container(create_if_missing: bool) -> io::Result<Option<PathBuf>> {
        let physical_tmp = fs::canonicalize(std::env::temp_dir())?;
        // On macOS, per-user `$TMPDIR` (`/var/folders/.../T`) is a private `0700` owned dir.
        // If `temp_dir()` is `/tmp` (shared 1777), create our own `0700` container underneath it.
        let container = physical_tmp.join(SNAPSHOT_CONTAINER_NAME);
        if create_if_missing {
            match DirBuilder::new().mode(0o700).create(&container) {
                Ok(()) => {}
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        } else if fs::symlink_metadata(&container).is_err() {
            return Ok(None);
        }
        require_private_direct_dir(&container)?;
        Ok(Some(container))
    }

    fn recover_stale_in_container(container: &Path, allowed_scopes: Option<&[&str]>) -> usize {
        if require_private_direct_dir(container).is_err() {
            return 0;
        }
        let Ok(Some(entries)) = read_bounded_names(container, MAX_SNAPSHOT_CONTAINER_ENTRIES) else {
            return 0;
        };
        let mut removed = 0;
        for entry in entries {
            let Some((pid, scope)) = parse_lease_info(&entry) else {
                continue;
            };
            if let Some(allowed) = allowed_scopes {
                match scope {
                    Some(s) if allowed.contains(&s) => {}
                    _ => continue,
                }
            }
            if process_is_definitely_dead(pid) && remove_lease_if_safe(&container.join(&entry), None) {
                removed += 1;
            }
        }
        removed
    }

    pub fn recover_stale_leases(allowed_scopes: Option<&[&str]>) -> usize {
        let Ok(Some(container)) = resolve_snapshot_container(false) else {
            return 0;
        };
        let removed = recover_stale_in_container(&container, allowed_scopes);
        let _ = fs::remove_dir(&container);
        removed
    }

    pub fn create_synthetic_stale_lease(scope: &str, dead_pid: u32) -> io::Result<PathBuf> {
        if !VALID_SCOPES.contains(&scope) {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let container = resolve_snapshot_container(true)?.ok_or_else(invalid)?;
        let mut nonce = [0u8; 16];
        getrandom::getrandom(&mut nonce).map_err(|_| io::Error::other("randomness failed"))?;
        let name = format!("lease-host-{scope}-{dead_pid}-{:032x}", u128::from_be_bytes(nonce));
        let dir = container.join(name);
        DirBuilder::new().mode(0o700).create(&dir)?;
        Ok(dir)
    }

    fn snapshot_family(database_path: &Path) -> io::Result<BTreeMap<&'static str, Fingerprint>> {
        let uid = current_uid();
        let base = database_path.to_str().ok_or_else(invalid)?;
        let mut out = BTreeMap::new();
        for (member, suffix) in FAMILY_MEMBERS {
            let candidate = PathBuf::from(format!("{base}{suffix}"));
            match fs::symlink_metadata(&candidate) {
                Ok(meta) => {
                    require_file(&meta, uid)?;
                    out.insert(member, Fingerprint::from(&meta));
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(err),
            }
        }
        if !out.contains_key("main") {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "External SQLite primary database is missing",
            ));
        }
        Ok(out)
    }

    pub fn sqlite_family_is_bounded(database_path: &Path, limits: SnapshotLimits) -> bool {
        let Ok(family) = snapshot_family(database_path) else {
            return false;
        };
        check_limits(&family, limits).is_ok()
    }

    fn check_limits(family: &BTreeMap<&'static str, Fingerprint>, limits: SnapshotLimits) -> io::Result<()> {
        let main_bytes = family.get("main").map_or(0, |f| f.size);
        let companion_bytes: u64 = family
            .iter()
            .filter(|(k, _)| **k != "main")
            .map(|(_, f)| f.size)
            .sum();
        let total = main_bytes.saturating_add(companion_bytes);
        if let Some(max) = limits.max_family_bytes
            && total > max
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "External SQLite family is too large"));
        }
        if let Some(max) = limits.max_main_bytes
            && main_bytes > max
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "External SQLite primary database is too large"));
        }
        if let Some(max) = limits.max_companion_bytes
            && companion_bytes > max
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "External SQLite companion files are too large"));
        }
        Ok(())
    }

    pub(super) struct LeaseInner {
        pub(super) lease_dir: PathBuf,
        lease_dir_identity: (u64, u64),
        pub(super) snapshot_db: PathBuf,
        source_db: PathBuf,
        expected: BTreeMap<&'static str, Fingerprint>,
        cleaned: bool,
    }

    impl LeaseInner {
        pub(super) fn verify_stable(&self) -> io::Result<()> {
            let actual = snapshot_family(&self.source_db)?;
            if actual != self.expected {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "External SQLite family changed while it was being inspected",
                ));
            }
            Ok(())
        }

        pub(super) fn cleanup_strict(mut self) -> io::Result<()> {
            self.cleaned = true;
            let removed = remove_lease_if_safe(&self.lease_dir, Some(self.lease_dir_identity));
            if !removed && fs::symlink_metadata(&self.lease_dir).is_ok() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "External SQLite snapshot cleanup refused unsafe lease contents",
                ));
            }
            Ok(())
        }
    }

    impl Drop for LeaseInner {
        fn drop(&mut self) {
            if !self.cleaned {
                let _ = remove_lease_if_safe(&self.lease_dir, Some(self.lease_dir_identity));
            }
        }
    }

    pub(super) fn acquire_lease(
        database_path: &Path,
        scope: &str,
        limits: SnapshotLimits,
    ) -> io::Result<LeaseInner> {
        if !VALID_SCOPES.contains(&scope) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid snapshot scope"));
        }
        let db_str = database_path.to_str().ok_or_else(invalid)?;
        if !db_str.starts_with('/') {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let expected = snapshot_family(database_path)?;
        check_limits(&expected, limits)?;

        let pid = std::process::id();
        let mut prepared: Option<(PathBuf, (u64, u64))> = None;
        for _ in 0..SNAPSHOT_LEASE_ATTEMPTS {
            let container = match resolve_snapshot_container(true) {
                Ok(Some(dir)) => dir,
                Ok(None) => return Err(invalid()),
                Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
                Err(err) => return Err(err),
            };
            recover_stale_in_container(&container, Some(&[scope]));
            let mut nonce = [0u8; 16];
            getrandom::getrandom(&mut nonce).map_err(|_| io::Error::other("randomness failed"))?;
            let lease_name = format!(
                "lease-host-{scope}-{pid}-{:032x}",
                u128::from_be_bytes(nonce)
            );
            let candidate = container.join(&lease_name);
            match DirBuilder::new().mode(0o700).create(&candidate) {
                Ok(()) => {
                    let fp = require_private_direct_dir(&candidate)?;
                    prepared = Some((candidate, (fp.device, fp.inode)));
                    break;
                }
                Err(err)
                    if matches!(err.kind(), io::ErrorKind::AlreadyExists | io::ErrorKind::NotFound) =>
                {
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
        let (lease_dir, lease_dir_identity) = prepared.ok_or_else(|| {
            io::Error::new(io::ErrorKind::ResourceBusy, "External SQLite snapshot container is unavailable")
        })?;

        let snapshot_db = lease_dir.join("snapshot.db");
        let inner = LeaseInner {
            lease_dir: lease_dir.clone(),
            lease_dir_identity,
            snapshot_db: snapshot_db.clone(),
            source_db: database_path.to_path_buf(),
            expected: expected.clone(),
            cleaned: false,
        };

        for (member, suffix) in [("main", ""), ("wal", "-wal")] {
            if !expected.contains_key(member) {
                continue;
            }
            let src = format!("{db_str}{suffix}");
            let dst = lease_dir.join(format!("snapshot.db{suffix}"));
            let dst_str = dst.to_str().ok_or_else(invalid)?;
            clone_file(&src, dst_str)?;
        }

        inner.verify_stable()?;
        Ok(inner)
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::fs::{self, DirBuilder};
    use std::os::unix::fs::DirBuilderExt;

    #[test]
    fn apfs_snapshot_lease_detects_wal_drift_and_recovers_stale_leases() {
        let mut nonce = [0u8; 16];
        getrandom::getrandom(&mut nonce).unwrap();
        let root = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("cl-os-lite-snap-{:032x}", u128::from_be_bytes(nonce)));
        DirBuilder::new().mode(0o700).create(&root).unwrap();
        let db = root.join("sample.db");
        let wal = root.join("sample.db-wal");
        fs::write(&db, b"synthetic-main-db").unwrap();
        fs::write(&wal, b"synthetic-wal-v1").unwrap();

        let lease = SqliteSnapshotLease::acquire(
            &db,
            "antigravity",
            SnapshotLimits {
                max_family_bytes: Some(1024 * 1024),
                ..Default::default()
            },
        )
        .expect("APFS CoW lease succeeds");
        assert!(lease.snapshot_db_path().is_file());
        assert!(lease.verify_stable().is_ok());

        // Mutate WAL during inspection -> verify_stable MUST fail!
        fs::write(&wal, b"synthetic-wal-v2-mutated").unwrap();
        assert!(lease.verify_stable().is_err());
        let lease_dir = lease.lease_dir().to_path_buf();
        drop(lease);
        assert!(!lease_dir.exists(), "drop must clean up snapshot lease");

        // Stale lease owned by a definitely-dead PID is recovered for matching scope only.
        let stale = create_synthetic_stale_lease_for_test("antigravity", 999_999).unwrap();
        assert!(stale.exists());
        assert_eq!(recover_stale_leases(Some(&["codex"])), 0);
        assert!(stale.exists());
        assert!(recover_stale_leases(Some(&["antigravity"])) >= 1);
        assert!(!stale.exists());

        // Concurrent lease acquisition alongside container recovery must never spuriously fail with NotFound.
        let limits = SnapshotLimits {
            max_family_bytes: Some(1024 * 1024),
            ..Default::default()
        };
        std::thread::scope(|s| {
            for _ in 0..6 {
                let db_ref = &db;
                s.spawn(move || {
                    for _ in 0..20 {
                        let lease = SqliteSnapshotLease::acquire(db_ref, "antigravity", limits)
                            .expect("concurrent APFS snapshot lease must succeed");
                        lease.finish().expect("strict cleanup succeeds");
                    }
                });
            }
            s.spawn(|| {
                for _ in 0..20 {
                    let _ = recover_stale_leases(Some(&["codex"]));
                }
            });
        });

        let _ = fs::remove_dir_all(&root);
    }

    const SYNTHETIC: &[u8] = b"non-sensitive clone fixture";

    struct CloneFixture {
        root: PathBuf,
        source: PathBuf,
        private: PathBuf,
    }

    impl CloneFixture {
        fn new() -> Self {
            let mut nonce = [0u8; 16];
            getrandom::getrandom(&mut nonce).expect("fixture randomness");
            let root = fs::canonicalize(std::env::temp_dir())
                .expect("physical fixture temp directory")
                .join(format!("coding-lights-clone-{:032x}", u128::from_le_bytes(nonce)));
            DirBuilder::new().mode(0o700).create(&root).unwrap();
            let fixture = Self {
                source: root.join("source.db"),
                private: root.join("private"),
                root,
            };
            DirBuilder::new().mode(0o700).create(&fixture.private).unwrap();
            fs::write(&fixture.source, SYNTHETIC).unwrap();
            fixture
        }
    }

    impl Drop for CloneFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn unsupported_clone_does_not_fall_back_to_reading_or_copying() {
        let fixture = CloneFixture::new();
        let destination = fixture.private.join("snapshot.db");
        let mut attempted = false;
        let error = macos::clone_file_with(
            fixture.source.to_str().unwrap(),
            destination.to_str().unwrap(),
            |_, _, _| {
                attempted = true;
                Err(io::Error::from_raw_os_error(libc::ENOTSUP))
            },
        )
        .unwrap_err();
        assert!(attempted);
        assert_eq!(error.raw_os_error(), Some(libc::ENOTSUP));
        assert!(!destination.exists());
        assert_eq!(fs::read(&fixture.source).unwrap(), SYNTHETIC);
    }

    #[test]
    fn source_replacement_after_kernel_clone_discards_the_snapshot() {
        let fixture = CloneFixture::new();
        let destination = fixture.private.join("snapshot.db");
        let original = fixture.root.join("original.db");
        let mut attempted = false;
        let error = macos::clone_file_with(
            fixture.source.to_str().unwrap(),
            destination.to_str().unwrap(),
            |source, directory, leaf| {
                macos::native_clone(source, directory, leaf)?;
                attempted = true;
                fs::rename(&fixture.source, &original)?;
                fs::write(&fixture.source, b"replacement fixture")
            },
        )
        .unwrap_err();
        assert!(attempted, "the native kernel clone must run before replacement");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(!destination.exists());
        assert_eq!(fs::read(original).unwrap(), SYNTHETIC);
        assert_eq!(fs::read(&fixture.source).unwrap(), b"replacement fixture");
    }

    #[test]
    fn destination_replacement_is_preserved_during_cleanup() {
        let fixture = CloneFixture::new();
        let destination = fixture.private.join("snapshot.db");
        let original_parent = fixture.root.join("original-private");
        let mut attempted = false;
        let error = macos::clone_file_with(
            fixture.source.to_str().unwrap(),
            destination.to_str().unwrap(),
            |source, directory, leaf| {
                macos::native_clone(source, directory, leaf)?;
                attempted = true;
                fs::rename(&fixture.private, &original_parent)?;
                DirBuilder::new().mode(0o700).create(&fixture.private)?;
                fs::write(&destination, b"foreign fixture")
            },
        )
        .unwrap_err();
        assert!(attempted, "the native kernel clone must run before replacement");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(!original_parent.join("snapshot.db").exists());
        assert_eq!(fs::read(destination).unwrap(), b"foreign fixture");
        assert_eq!(fs::read(&fixture.source).unwrap(), SYNTHETIC);
    }

    #[test]
    fn lease_dir_replacement_is_preserved_during_cleanup() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = CloneFixture::new();
        let lease = SqliteSnapshotLease::acquire(
            &fixture.source,
            "antigravity",
            SnapshotLimits {
                max_family_bytes: Some(1024 * 1024),
                ..Default::default()
            },
        )
        .expect("APFS lease succeeds");
        let lease_dir = lease.lease_dir().to_path_buf();
        let moved_orig = fixture.root.join("moved-lease");
        fs::rename(&lease_dir, &moved_orig).unwrap();
        DirBuilder::new().mode(0o700).create(&lease_dir).unwrap();
        let foreign_db = lease_dir.join("snapshot.db");
        fs::write(&foreign_db, b"foreign replacement lease").unwrap();
        fs::set_permissions(&foreign_db, fs::Permissions::from_mode(0o600)).unwrap();

        let err = lease.finish().unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert_eq!(
            fs::read(&foreign_db).unwrap(),
            b"foreign replacement lease",
            "cleanup must refuse to delete a replaced lease directory or its files"
        );
        let _ = fs::remove_dir_all(&lease_dir);
    }
}
