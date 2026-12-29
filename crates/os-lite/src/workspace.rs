use icu_normalizer::ComposingNormalizerBorrowed;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};

#[cfg(target_os = "macos")]
pub const MACOS_SUPPORT_SUFFIX: &str = "Library/Application Support/CodingLights";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectIdentity {
    pub project_id: String,
    pub project_name: String,
    pub project_path: String,
    pub canonical_path: String,
    pub explicit_project_id: bool,
}

/// Resolves a workspace path under strict physical-path, symlink, account-home, support-dir,
/// and two-way Git worktree verification rules (single source of truth shared by collectors and native-helper).
pub fn resolve_workspace_identity(path: &str, support: Option<&Path>) -> Option<ProjectIdentity> {
    let default_support = support
        .map(Path::to_path_buf)
        .or_else(default_support_dir_for_boundary);
    resolve_workspace_in(path, default_support.as_deref(), |lexical, physical| {
        #[cfg(target_os = "macos")]
        {
            // SAFETY: geteuid reads effective UID with no preconditions.
            let uid = unsafe { libc::geteuid() };
            if !may_be_account_path(lexical, uid) && !may_be_account_path(physical, uid) {
                return true;
            }
        }
        outside_account_paths(lexical, physical, account_home)
    })
}

/// Resolves a workspace path explicitly scoped to a verified `support` directory.
pub fn resolve_workspace_for_support(path: &str, support: &Path) -> Option<ProjectIdentity> {
    resolve_workspace_identity(path, Some(support))
}

#[cfg(target_os = "macos")]
pub fn resolve_workspace_batch(
    support: &str,
    bytes: &[u8],
) -> std::io::Result<Vec<Option<[String; 3]>>> {
    let invalid = || std::io::Error::from(ErrorKind::InvalidInput);
    let support = checked_absolute(support).ok_or_else(invalid)?;
    let physical_support = physical_path(support).ok();
    let roots: Vec<String> = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if roots.len() > 32 {
        return Err(invalid());
    }
    Ok(roots
        .into_iter()
        .map(|root| {
            resolve_workspace_for_support(&root, physical_support.as_deref().unwrap_or(support))
                .map(|project| [project.project_id, project.project_name, project.project_path])
        })
        .collect())
}

/// Resolves project identity for an explicit directory path.
pub fn resolve_project_identity(path: &str) -> Option<ProjectIdentity> {
    let raw = checked_absolute(path)?;
    let clean_raw = clean_slashes_preserving_dotdot(raw);
    let normalized_fallback = normalize_workspace(raw);
    let target = match physical_path(&clean_raw) {
        Ok(phys) if phys.is_dir() => {
            find_enclosing_worktree_main_repo(&phys, |_| false, |_| true).unwrap_or(phys)
        }
        Ok(phys) => phys,
        Err(_) => normalized_fallback,
    };
    from_path(&target, configured_identity(&target))
}

pub fn project_id_from_path(path: &str) -> Option<String> {
    let raw = checked_absolute(path)?;
    let normalized = physical_path(raw).unwrap_or_else(|_| normalize_workspace(raw));
    let displayed = nfc(normalized.to_str()?);
    let platform = if cfg!(windows) { "windows" } else { "posix" };
    let canonical = if cfg!(windows) {
        displayed.replace('\\', "/").to_lowercase()
    } else {
        displayed
    };
    let digest = Sha256::digest(format!("coding-lights/project-id/v1\0{platform}\0{canonical}"));
    let prefix = u128::from_be_bytes(digest[..16].try_into().ok()?);
    Some(format!("project-{prefix:032x}"))
}

fn default_support_dir_for_boundary() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("CODING_LIGHT_APP_SUPPORT_DIR")
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    if let Ok(dir) = std::env::var("CODING_LIGHT_SUPPORT_DIR")
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    #[cfg(target_os = "macos")]
    {
        account_home().map(|h| h.join(MACOS_SUPPORT_SUFFIX))
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn resolve_workspace_in(
    path: &str,
    support: Option<&Path>,
    account_allowed: impl Fn(&Path, &Path) -> bool,
) -> Option<ProjectIdentity> {
    let raw = checked_absolute(path)?;
    let normalized = normalize_workspace(raw);
    #[cfg(target_os = "macos")]
    let installed_home = support
        .filter(|s| s.ends_with(MACOS_SUPPORT_SUFFIX))
        .and_then(|s| s.ancestors().nth(3));
    let allowed = |candidate: &Path| {
        #[cfg(target_os = "macos")]
        if installed_home.is_some_and(|home| same_workspace_path(candidate, home))
            || (candidate.components().count() == 3
                && candidate
                    .parent()
                    .is_some_and(|parent| same_workspace_path(parent, Path::new("/Users"))))
        {
            return false;
        }
        candidate.file_name().is_some()
            && support.is_none_or(|sup| !workspace_within(candidate, sup))
    };

    if !allowed(&normalized) {
        return None;
    }
    let clean_raw = clean_slashes_preserving_dotdot(raw);
    match physical_path(&clean_raw) {
        Ok(physical) => {
            if !allowed(&physical) || !physical.is_dir() || !account_allowed(&normalized, &physical) {
                return None;
            }
            let is_forbidden =
                |candidate: &Path| !allowed(candidate) || !account_allowed(candidate, candidate);
            let target = find_enclosing_worktree_main_repo(&physical, is_forbidden, |c| {
                !is_forbidden(c)
            })
            .unwrap_or(physical);
            from_path(&target, configured_identity(&target))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            let (physical, parent_is_dir) = resolve_missing_physical(&clean_raw)?;
            if !parent_is_dir || !allowed(&physical) || !account_allowed(&normalized, &physical) {
                return None;
            }
            from_path(&physical, None)
        }
        Err(_) => None,
    }
}

fn resolve_missing_physical(raw: &Path) -> Option<(PathBuf, bool)> {
    let mut current = PathBuf::new();
    let mut existing_prefix = true;
    let mut deepest_existing_is_dir = false;
    for component in raw.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                if !existing_prefix || !current.pop() {
                    return None;
                }
                let phys = physical_path(&current).ok()?;
                deepest_existing_is_dir = phys.is_dir();
                current = phys;
            }
            _ => {
                current.push(component.as_os_str());
                if existing_prefix {
                    match fs::symlink_metadata(&current) {
                        Ok(_) => {
                            let phys = physical_path(&current).ok()?;
                            deepest_existing_is_dir = phys.is_dir();
                            current = phys;
                        }
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            existing_prefix = false;
                        }
                        Err(_) => return None,
                    }
                }
            }
        }
    }
    Some((current, deepest_existing_is_dir))
}

fn resolve_physical_preserving_symlinks(raw: &Path) -> Option<PathBuf> {
    if let Ok(physical) = physical_path(raw) {
        return Some(physical);
    }
    let mut current = PathBuf::new();
    let mut existing_prefix = true;
    for component in raw.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                if existing_prefix && let Ok(phys) = physical_path(&current) {
                    current = phys;
                }
                current.pop();
            }
            _ => {
                current.push(component.as_os_str());
                if existing_prefix {
                    match physical_path(&current) {
                        Ok(phys) => current = phys,
                        Err(error) if error.kind() == ErrorKind::NotFound => {
                            existing_prefix = false;
                        }
                        Err(_) => return None,
                    }
                }
            }
        }
    }
    Some(current)
}

pub fn path_is_within(candidate: &str, root: &str) -> bool {
    let (Some(candidate), Some(root)) = (checked_absolute(candidate), checked_absolute(root)) else {
        return false;
    };
    let lexical_candidate = normalize_workspace(candidate);
    let lexical_root = normalize_workspace(root);
    if workspace_within(&lexical_candidate, &lexical_root) {
        return true;
    }
    if let (Some(phys_candidate), Some(phys_root)) = (
        resolve_physical_preserving_symlinks(candidate),
        resolve_physical_preserving_symlinks(root),
    ) {
        return workspace_within(&phys_candidate, &phys_root);
    }
    false
}

pub fn workspace_within(candidate: &Path, root: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        let mut components = candidate.components();
        root.components().all(|expected| {
            components.next().is_some_and(|actual| {
                actual
                    .as_os_str()
                    .eq_ignore_ascii_case(expected.as_os_str())
            })
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        candidate.starts_with(root)
    }
}

pub fn same_workspace_path(left: &Path, right: &Path) -> bool {
    workspace_within(left, right) && workspace_within(right, left)
}

fn outside_account_paths(
    lexical: &Path,
    physical: &Path,
    lookup_home: impl FnOnce() -> Option<PathBuf>,
) -> bool {
    let Some(home) = lookup_home() else {
        return false;
    };
    let Ok(physical_home) = physical_path(&home) else {
        return false;
    };
    for candidate in [lexical, physical] {
        for root in [&home, &physical_home] {
            if same_workspace_path(candidate, root) {
                return false;
            }
            #[cfg(target_os = "macos")]
            if workspace_within(candidate, &root.join(MACOS_SUPPORT_SUFFIX)) {
                return false;
            }
        }
    }
    true
}

#[cfg(target_os = "macos")]
fn may_be_account_path(path: &Path, uid: u32) -> bool {
    use std::os::unix::fs::MetadataExt;
    uid == 0
        || path.components().count() <= 3
        || path
            .components()
            .any(|component| component.as_os_str().eq_ignore_ascii_case("CodingLights"))
        || path
            .parent()
            .and_then(|parent| fs::symlink_metadata(parent).ok())
            .is_none_or(|info| !info.is_dir() || info.uid() != uid)
}

pub fn checked_absolute(value: &str) -> Option<&Path> {
    if value.encode_utf16().count() > 4096 {
        return None;
    }
    let value = value.trim();
    let path = Path::new(value);
    (!value.chars().any(char::is_control) && path.is_absolute()).then_some(path)
}

fn clean_slashes_preserving_dotdot(path: &Path) -> PathBuf {
    let mut cleaned = PathBuf::new();
    for component in path.components() {
        if !matches!(component, Component::CurDir) {
            cleaned.push(component.as_os_str());
        }
    }
    cleaned
}

pub fn normalize_workspace(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => (),
            Component::ParentDir => {
                normalized.pop();
            }
            _ => normalized.push(component.as_os_str()),
        }
    }
    normalized
}

#[cfg(unix)]
pub fn account_home() -> Option<PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buffer = [0u8; 16 * 1024];
    let mut found = std::ptr::null_mut();
    // SAFETY: getpwuid_r writes into caller-owned storage.
    let result = unsafe {
        libc::getpwuid_r(
            libc::geteuid(),
            record.as_mut_ptr(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut found,
        )
    };
    if result != 0 || found.is_null() {
        return None;
    }
    // SAFETY: found is non-null on success.
    let directory = unsafe { (*found).pw_dir };
    if directory.is_null() {
        return None;
    }
    // SAFETY: pw_dir points into buffer which is alive.
    let home = PathBuf::from(OsStr::from_bytes(unsafe { CStr::from_ptr(directory) }.to_bytes()));
    home.is_absolute().then_some(home)
}

#[cfg(windows)]
pub fn account_home() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    #[repr(C)]
    struct Guid {
        a: u32,
        b: u16,
        c: u16,
        tail: [u8; 8],
    }

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHGetKnownFolderPath(
            id: *const Guid,
            flags: u32,
            token: isize,
            out: *mut *mut u16,
        ) -> i32;
    }

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoTaskMemFree(memory: *mut core::ffi::c_void);
    }

    const PROFILE: Guid = Guid {
        a: 0x5e6c858f,
        b: 0x0e22,
        c: 0x4760,
        tail: [0x9a, 0xfe, 0xea, 0x33, 0x17, 0xb6, 0x71, 0x73],
    };
    let mut result = std::ptr::null_mut();
    // SAFETY: The Windows API takes a fixed GUID and fills the output pointer.
    let status = unsafe { SHGetKnownFolderPath(&PROFILE, 0, 0, &mut result) };
    if result.is_null() {
        return None;
    }
    let home = if status >= 0 {
        // SAFETY: The API returned a null-terminated UTF-16 string on success.
        let wide = unsafe {
            (0..32768)
                .find(|&index| *result.add(index) == 0)
                .map(|length| std::slice::from_raw_parts(result, length))
        };
        wide.map(|value| PathBuf::from(OsString::from_wide(value)))
    } else {
        None
    };
    // SAFETY: The Windows API transfers this allocation to the caller.
    unsafe { CoTaskMemFree(result.cast()) };
    home.filter(|path| path.is_absolute())
}

pub fn physical_path(path: &Path) -> std::io::Result<PathBuf> {
    let physical = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let normal = physical.to_str().ok_or(std::io::ErrorKind::InvalidData)?;
        if let Some(unc) = normal.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{unc}")));
        }
        if let Some(drive) = normal.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(drive));
        }
    }
    Ok(physical)
}

fn from_path(path: &Path, configured: Option<(String, Option<String>)>) -> Option<ProjectIdentity> {
    let displayed = nfc(path.to_str()?);
    let platform = if cfg!(windows) { "windows" } else { "posix" };
    let canonical = if cfg!(windows) {
        displayed.replace('\\', "/").to_lowercase()
    } else {
        displayed.clone()
    };
    let digest = Sha256::digest(format!("coding-lights/project-id/v1\0{platform}\0{canonical}"));
    let default_id = format!(
        "project-{:032x}",
        u128::from_be_bytes(digest[..16].try_into().ok()?)
    );
    let basename = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("project");
    let default_name = nfc(basename).chars().take(128).collect::<String>();
    let (project_id, project_name, explicit_project_id) = match configured {
        Some((explicit_id, name)) => (explicit_id, name.unwrap_or(default_name), true),
        None => (default_id, default_name, false),
    };
    Some(ProjectIdentity {
        project_id,
        project_name,
        project_path: displayed,
        canonical_path: canonical,
        explicit_project_id,
    })
}

#[cfg(unix)]
fn physical_directory(path: &Path) -> Option<fs::File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: "/" is a static literal.
    let fd = unsafe { libc::open(c"/".as_ptr(), flags) };
    if fd < 0 {
        return None;
    }
    // SAFETY: fd is a fresh owned descriptor.
    let mut directory = unsafe { fs::File::from_raw_fd(fd) };
    for component in path.components() {
        let name = match component {
            Component::RootDir => continue,
            Component::Normal(name) => CString::new(name.as_bytes()).ok()?,
            _ => return None,
        };
        // SAFETY: directory is live and name is NUL-terminated.
        let fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return None;
        }
        directory = unsafe { fs::File::from_raw_fd(fd) };
    }
    Some(directory)
}

fn read_direct_file(directory: &Path, filename: &str, max_bytes: u64) -> Option<Vec<u8>> {
    if filename.is_empty() || filename.contains(['/', '\\', '\0']) {
        return None;
    }
    let path = directory.join(filename);
    let before = fs::symlink_metadata(&path).ok()?;
    if !direct_config(&before) || before.len() > max_bytes {
        return None;
    }

    #[cfg(unix)]
    let (file, pinned_dir) = {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd};
        let pinned_dir = physical_directory(directory)?;
        let leaf = CString::new(filename).ok()?;
        // SAFETY: pinned_dir is open and leaf is NUL-terminated.
        let fd = unsafe {
            libc::openat(
                pinned_dir.as_raw_fd(),
                leaf.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return None;
        }
        // SAFETY: fresh owned fd.
        (unsafe { fs::File::from_raw_fd(fd) }, pinned_dir)
    };

    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)
            .ok()?
    };

    let opened = file.metadata().ok()?;
    if !same_config(&before, &opened) {
        return None;
    }
    let mut bytes = Vec::new();
    (&file).take(max_bytes + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() != opened.len() as usize
        || !same_config(&opened, &file.metadata().ok()?)
        || !same_config(&opened, &fs::symlink_metadata(&path).ok()?)
    {
        return None;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let pinned = pinned_dir.metadata().ok()?;
        let visible = fs::symlink_metadata(directory).ok()?;
        if !visible.is_dir() || pinned.dev() != visible.dev() || pinned.ino() != visible.ino() {
            return None;
        }
    }

    Some(bytes)
}

fn is_direct_directory(path: &Path) -> bool {
    let Ok(info) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        info.is_dir() && (info.file_attributes() & 0x400) == 0
    }
    #[cfg(not(windows))]
    {
        info.is_dir()
    }
}

fn is_unc_path(value: &str) -> bool {
    value.starts_with(r"\\") || value.starts_with("//")
}

fn same_physical_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy().replace('\\', "/").to_lowercase()
            == right.to_string_lossy().replace('\\', "/").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn is_dot_git_name(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    if cfg!(windows) {
        name.eq_ignore_ascii_case(".git")
    } else {
        name == ".git"
    }
}

fn single_line_git_value(bytes: &[u8]) -> Option<&str> {
    let text = std::str::from_utf8(bytes).ok()?;
    let line = text.strip_suffix('\n').unwrap_or(text);
    let line = line.strip_suffix('\r').unwrap_or(line);
    let trimmed = line.trim();
    if trimmed.is_empty()
        || trimmed.encode_utf16().count() > 4096
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    Some(trimmed)
}

fn resolve_git_relative(base: &Path, target: &str) -> PathBuf {
    let candidate = Path::new(target);
    if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    }
}

fn has_plain_leaf_segment(raw: &str) -> bool {
    let last = raw.rsplit(['/', '\\']).next().unwrap_or("");
    !last.is_empty() && last != "." && last != ".."
}

fn resolve_git_worktree_main_repo(
    worktree: &Path,
    allow_target: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    const MAX_POINTER_BYTES: u64 = 4096;
    let dot_git = read_direct_file(worktree, ".git", MAX_POINTER_BYTES)?;
    let raw_gitdir = single_line_git_value(&dot_git)?.strip_prefix("gitdir:")?.trim();
    if raw_gitdir.is_empty()
        || is_unc_path(raw_gitdir)
        || !has_plain_leaf_segment(raw_gitdir)
        || raw_gitdir.chars().any(char::is_control)
    {
        return None;
    }
    let raw_gitdir_path = resolve_git_relative(worktree, raw_gitdir);
    if !is_direct_directory(&raw_gitdir_path) {
        return None;
    }
    let gitdir = physical_path(&raw_gitdir_path).ok()?;
    if !is_direct_directory(&gitdir) || !allow_target(&gitdir) {
        return None;
    }
    let commondir_bytes = read_direct_file(&gitdir, "commondir", MAX_POINTER_BYTES)?;
    let raw_common = single_line_git_value(&commondir_bytes)?;
    if is_unc_path(raw_common) {
        return None;
    }
    let common_git_dir = physical_path(&resolve_git_relative(&gitdir, raw_common)).ok()?;
    if !is_direct_directory(&common_git_dir) || !is_dot_git_name(&common_git_dir) {
        return None;
    }
    let main_repo_parent = common_git_dir.parent()?;
    if !is_direct_directory(main_repo_parent) {
        return None;
    }
    let main_repo = physical_path(main_repo_parent).ok()?;
    if !is_direct_directory(&main_repo)
        || same_physical_path(&main_repo, worktree)
        || !allow_target(&main_repo)
    {
        return None;
    }
    let direct_dot_git = main_repo.join(".git");
    if !is_direct_directory(&direct_dot_git)
        || !physical_path(&direct_dot_git).is_ok_and(|p| same_physical_path(&p, &common_git_dir))
    {
        return None;
    }
    let direct_worktrees = common_git_dir.join("worktrees");
    let gitdir_leaf = gitdir.file_name()?;
    let direct_gitdir = direct_worktrees.join(gitdir_leaf);
    if !is_direct_directory(&direct_worktrees)
        || !is_direct_directory(&direct_gitdir)
        || !gitdir
            .parent()
            .is_some_and(|parent| same_physical_path(parent, &direct_worktrees))
        || !physical_path(&direct_gitdir).is_ok_and(|p| same_physical_path(&p, &gitdir))
    {
        return None;
    }
    let back_bytes = read_direct_file(&gitdir, "gitdir", MAX_POINTER_BYTES)?;
    let raw_back = single_line_git_value(&back_bytes)?;
    if is_unc_path(raw_back) || !has_plain_leaf_segment(raw_back) {
        return None;
    }
    let back_path = resolve_git_relative(&gitdir, raw_back);
    if !is_dot_git_name(&back_path) {
        return None;
    }
    let back_meta = fs::symlink_metadata(&back_path).ok()?;
    if !direct_config(&back_meta) {
        return None;
    }
    let back_parent = physical_path(back_path.parent()?).ok()?;
    if !same_physical_path(&back_parent, worktree) {
        return None;
    }
    Some(main_repo)
}

fn find_enclosing_worktree_main_repo(
    directory: &Path,
    is_forbidden: impl Fn(&Path) -> bool,
    allow_target: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    for candidate in directory.ancestors() {
        if is_forbidden(candidate) {
            break;
        }
        let dot_git = candidate.join(".git");
        let meta = match fs::symlink_metadata(&dot_git) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        if direct_config(&meta) {
            return resolve_git_worktree_main_repo(candidate, allow_target);
        }
        break;
    }
    None
}

pub fn configured_identity(project: &Path) -> Option<(String, Option<String>)> {
    const MAX_BYTES: u64 = 64 * 1024;
    let bytes = read_direct_file(project, ".coding-light.json", MAX_BYTES)?;
    let text = std::str::from_utf8(&bytes).ok()?;
    let data = crate::private_files::parse_strict_json_with_depth(
        text,
        false,
        crate::private_files::THIRD_PARTY_JSON_MAX_DEPTH,
    )
    .ok()?;
    if !data.is_object() {
        return None;
    }
    Some((
        config_text(&data, "project_id", 256)?,
        config_text(&data, "project_name", 128),
    ))
}

#[cfg(unix)]
fn direct_config(info: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    info.is_file() && info.nlink() == 1
}

#[cfg(windows)]
fn direct_config(info: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    info.is_file() && (info.file_attributes() & 0x400) == 0
}

fn same_config(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    if !direct_config(after)
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.mode() == after.mode()
            && before.uid() == after.uid()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec()
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        before.creation_time() == after.creation_time()
            && before.file_attributes() == after.file_attributes()
    }
}

fn config_text(value: &Value, key: &str, limit: usize) -> Option<String> {
    let text = nfc(value.get(key)?.as_str()?.trim());
    (!text.is_empty()
        && text.encode_utf16().count() <= limit
        && !text.chars().any(char::is_control))
    .then_some(text)
}

pub fn nfc(value: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc()
        .normalize(value)
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let mut nonce = [0u8; 16];
            getrandom::getrandom(&mut nonce).expect("fixture randomness");
            let root = physical_path(&std::env::temp_dir())
                .expect("physical fixture temp path")
                .join(format!(
                    "coding-lights-os-lite-ws-{:032x}",
                    u128::from_le_bytes(nonce)
                ));
            fs::create_dir(&root).expect("unique fixture directory");
            Self { root }
        }

        fn directory(&self, name: &str) -> PathBuf {
            let path = name
                .split('/')
                .fold(self.root.clone(), |acc, part| acc.join(part));
            fs::create_dir_all(&path).expect("fixture directory");
            path
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn resolve_workspace_accepts_non_code_folders_and_keeps_ordinary_subdirs_distinct() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let novel = fixture.directory("writing/my-novel");
        let empty = fixture.directory("scratch-empty");
        let repo = fixture.directory("collection/project");
        let nested = fixture.directory("collection/project/packages/web");
        fs::create_dir(repo.join(".git")).unwrap();

        let resolve_ws = |path: &Path| {
            resolve_workspace_in(path.to_str().unwrap(), Some(&support), |_, _| true)
        };
        let novel_proj = resolve_ws(&novel).unwrap();
        assert_eq!(novel_proj.project_name, "my-novel");
        assert_eq!(novel_proj.project_path, novel.to_str().unwrap());

        let empty_proj = resolve_ws(&empty).unwrap();
        assert_eq!(empty_proj.project_name, "scratch-empty");
        assert_eq!(empty_proj.project_path, empty.to_str().unwrap());

        let repo_proj = resolve_ws(&repo).unwrap();
        let nested_proj = resolve_ws(&nested).unwrap();
        assert_eq!(nested_proj.project_name, "web");
        assert_eq!(nested_proj.project_path, nested.to_str().unwrap());
        assert_ne!(nested_proj.project_id, repo_proj.project_id);

        let file = novel.join("chapter1.txt");
        fs::write(&file, "chapter").unwrap();
        assert!(resolve_ws(&file).is_none());
        assert!(resolve_ws(Path::new("/")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn resolve_workspace_follows_cwd_aliases_rejects_dotdot_escapes_and_reads_only_direct_config() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new();
        let home = fixture.directory("home");
        let support = fixture.directory("home/Library/Application Support/CodingLights");
        let workspace = fixture.directory("home/writing/book");
        let alias = fixture.root.join("outside-alias");
        let config = workspace.join(".coding-light.json");
        symlink(&workspace, &alias).unwrap();
        fs::write(
            &config,
            br#"{"project_id":"fixture-override","project_name":"Fixture"}"#,
        )
        .unwrap();

        let resolve_ws = |path: &Path| {
            resolve_workspace_in(path.to_str().unwrap(), Some(&support), |lexical, physical| {
                outside_account_paths(lexical, physical, || Some(home.clone()))
            })
        };

        let direct = resolve_ws(&workspace).unwrap();
        let linked = resolve_ws(&alias).unwrap();
        assert_eq!(direct.project_id, "fixture-override");
        assert_eq!(direct.project_name, "Fixture");
        assert_eq!(linked.project_id, direct.project_id);
        assert_eq!(linked.project_path, direct.project_path);

        let support_child = fixture.directory("home/Library/Application Support/CodingLights/sub");
        let support_child_alias = fixture.root.join("safe-parent").join("child-alias");
        fixture.directory("safe-parent");
        symlink(&support_child, &support_child_alias).unwrap();
        assert!(resolve_ws(&support_child_alias.join("..")).is_none());
        assert!(resolve_ws(&support_child_alias.join("../missing-leaf")).is_none());

        let home_child_alias = fixture.root.join("safe-parent").join("book-alias");
        let top_child = fixture.directory("home/top-child");
        symlink(&top_child, &home_child_alias).unwrap();
        assert!(resolve_ws(&home_child_alias.join("..")).is_none());

        let temp_leaf = workspace.join("removed-subdir");
        fs::create_dir(&temp_leaf).unwrap();
        let before_delete = resolve_ws(&alias.join("removed-subdir")).unwrap();
        fs::remove_dir(&temp_leaf).unwrap();
        let after_delete = resolve_ws(&alias.join("removed-subdir")).unwrap();
        assert_eq!(after_delete.project_id, before_delete.project_id);
        assert_eq!(after_delete.project_path, before_delete.project_path);

        let linked_config = fixture.root.join("outside-config");
        fs::rename(&config, &linked_config).unwrap();
        symlink(&linked_config, &config).unwrap();
        let skipped = resolve_ws(&alias).unwrap();
        assert!(skipped.project_id.starts_with("project-"));
        assert_eq!(skipped.project_path, direct.project_path);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rejects_root_account_home_and_private_support_even_through_aliases() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new();
        let home = fixture.directory("home");
        let support = fixture.directory("native-hook-fixture");
        let support_child = fixture.directory("native-hook-fixture/child");
        let official = fixture.directory("home/Library/Application Support/CodingLights");
        let ordinary = fixture.directory("home/ordinary-project");
        let home_alias = fixture.root.join("home-alias");
        let support_alias = fixture.root.join("support-alias");
        let official_alias = fixture.root.join("official-alias");
        symlink(&home, &home_alias).unwrap();
        symlink(&support_child, &support_alias).unwrap();
        symlink(&official, &official_alias).unwrap();

        let resolve = |path: &Path| {
            resolve_workspace_in(path.to_str().unwrap(), Some(&support), |lexical, physical| {
                outside_account_paths(lexical, physical, || Some(home.clone()))
            })
        };
        for path in [
            Path::new("/"),
            &home,
            &home_alias,
            &support,
            &support_child,
            &support_alias,
            &official,
            &official_alias,
        ] {
            assert!(resolve(path).is_none(), "must not identify {}", path.display());
        }
        assert_eq!(resolve(&ordinary).unwrap().project_path, ordinary.to_str().unwrap());
        assert!(resolve(&support_alias.join("removed")).is_none());
        assert!(resolve(&official_alias.join("removed/deep")).is_none());
        assert!(resolve(&home.join("library/application support/cODINGlIGHTS/removed")).is_none());
        assert!(resolve(&fixture.root.join("NATIVE-HOOK-FIXTURE/removed")).is_none());

        let removed = ordinary.join("removed");
        fs::create_dir(&removed).unwrap();
        let prior = resolve(&removed).unwrap();
        fs::remove_dir(&removed).unwrap();
        let missing = resolve(&removed).unwrap();
        assert_eq!(missing.project_path, prior.project_path);
        assert_eq!(missing.project_id, prior.project_id);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_account_lookup_candidates_cover_case_aliases_and_uncertain_parents() {
        use std::os::unix::fs::{symlink, MetadataExt};

        let fixture = Fixture::new();
        let ordinary = fixture.directory("projects/ordinary");
        let official = fixture.directory("home/Library/Application Support/CodingLights");
        let alias = ordinary.join("looks-like-a-project");
        symlink(&official, &alias).unwrap();
        let uid = fs::metadata(&ordinary).unwrap().uid();
        assert!(may_be_account_path(Path::new("/Users/example"), 501));
        assert!(may_be_account_path(&ordinary, 0));
        assert!(may_be_account_path(&ordinary, uid.wrapping_add(1)));
        assert!(may_be_account_path(&ordinary.join("missing/leaf"), uid));
        assert!(may_be_account_path(&ordinary.join("cOdInGlIgHtS/leaf"), uid));
        if uid != 0 {
            assert!(!may_be_account_path(&ordinary, uid));
            assert!(!may_be_account_path(&alias, uid));
        }
        assert!(may_be_account_path(&physical_path(&alias).unwrap(), uid));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn authenticated_support_protects_a_deep_home_without_another_lookup() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new();
        let home = fixture.directory("custom/owned/account");
        let support =
            fixture.directory("custom/owned/account/Library/Application Support/CodingLights");
        let alias = fixture.root.join("workspaces").join("looks-like-project");
        fixture.directory("workspaces");
        symlink(&home, &alias).unwrap();
        for path in [&home, &alias] {
            assert!(resolve_workspace_in(path.to_str().unwrap(), Some(&support), |_, _| {
                panic!("authenticated Home should be rejected without another lookup")
            })
            .is_none());
        }
        let ordinary = fixture.directory("custom/owned/account/projects/ordinary");
        assert!(resolve_workspace_in(ordinary.to_str().unwrap(), Some(&support), |_, _| true).is_some());
    }

    #[test]
    fn linked_git_worktrees_resolve_to_main_repo_with_two_way_verification() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let main_repo = fixture.directory("projects/demo_repo");
        let git_wt_meta = fixture.directory("projects/demo_repo/.git/worktrees/feature_slug");
        let worktree = fixture.directory("external/worktrees/demo_repo/feature_slug");
        let worktree_nested =
            fixture.directory("external/worktrees/demo_repo/feature_slug/packages/app");
        fs::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", git_wt_meta.to_str().unwrap()),
        )
        .unwrap();
        fs::write(git_wt_meta.join("commondir"), "../..\n").unwrap();
        fs::write(
            git_wt_meta.join("gitdir"),
            format!("{}\n", worktree.join(".git").to_str().unwrap()),
        )
        .unwrap();

        let resolve_ws = |path: &Path| {
            resolve_workspace_in(path.to_str().unwrap(), Some(&support), |_, _| true)
        };
        let main_project = resolve_ws(&main_repo).unwrap();
        let wt_project = resolve_ws(&worktree).unwrap();
        assert_eq!(wt_project.project_id, main_project.project_id);
        assert_eq!(wt_project.project_name, "demo_repo");
        assert_eq!(wt_project.project_path, main_project.project_path);

        let rel_meta = fixture.directory("projects/demo_repo/.git/worktrees/rel_slug");
        let rel_wt = fixture.directory("projects/rel_slug");
        fs::write(
            rel_wt.join(".git"),
            "gitdir: ../demo_repo/.git/worktrees/rel_slug\n",
        )
        .unwrap();
        fs::write(rel_meta.join("commondir"), "../..\n").unwrap();
        fs::write(rel_meta.join("gitdir"), "../../../../rel_slug/.git\n").unwrap();
        let rel_project = resolve_ws(&rel_wt).unwrap();
        assert_eq!(rel_project.project_id, main_project.project_id);
        assert_eq!(rel_project.project_name, "demo_repo");

        let nested_wt = resolve_ws(&worktree_nested).unwrap();
        assert_eq!(nested_wt.project_id, main_project.project_id);
        assert_eq!(nested_wt.project_name, "demo_repo");
        assert_eq!(nested_wt.project_path, main_project.project_path);

        fs::write(
            main_repo.join(".coding-light.json"),
            br#"{"project_id":"demo-override","project_name":"Demo Override"}"#,
        )
        .unwrap();
        let overridden_wt = resolve_ws(&worktree).unwrap();
        let overridden_nested = resolve_ws(&worktree_nested).unwrap();
        assert_eq!(overridden_wt.project_id, "demo-override");
        assert_eq!(overridden_wt.project_name, "Demo Override");
        assert_eq!(overridden_nested.project_id, "demo-override");
        assert_eq!(overridden_nested.project_name, "Demo Override");
        fs::remove_file(main_repo.join(".coding-light.json")).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_wt = fixture.directory("external/sym_wt");
            let sym_meta = fixture.directory("projects/demo_repo/.git/worktrees/sym_wt");
            let real_pointer = fixture.root.join("external/real_dot_git");
            fs::write(
                &real_pointer,
                format!("gitdir: {}\n", sym_meta.to_str().unwrap()),
            )
            .unwrap();
            symlink(&real_pointer, sym_wt.join(".git")).unwrap();
            fs::write(sym_meta.join("commondir"), "../..\n").unwrap();
            fs::write(
                sym_meta.join("gitdir"),
                format!("{}\n", sym_wt.join(".git").to_str().unwrap()),
            )
            .unwrap();
            let sym_project = resolve_ws(&sym_wt).unwrap();
            assert_eq!(sym_project.project_name, "sym_wt");
            assert_ne!(sym_project.project_id, main_project.project_id);

            let linked_main = fixture.directory("projects/linked_main");
            let linked_dot_git = fixture.directory("projects/linked_main/.git");
            let outside_worktrees = fixture.directory("external/outside_worktrees");
            let outside_meta = fixture.directory("external/outside_worktrees/hijack");
            let hijack_wt = fixture.directory("external/hijack_wt");
            symlink(&outside_worktrees, linked_dot_git.join("worktrees")).unwrap();
            fs::write(
                hijack_wt.join(".git"),
                format!("gitdir: {}\n", outside_meta.to_str().unwrap()),
            )
            .unwrap();
            fs::write(
                outside_meta.join("commondir"),
                format!("{}\n", linked_dot_git.to_str().unwrap()),
            )
            .unwrap();
            fs::write(
                outside_meta.join("gitdir"),
                format!("{}\n", hijack_wt.join(".git").to_str().unwrap()),
            )
            .unwrap();
            let hijack_project = resolve_ws(&hijack_wt).unwrap();
            assert_eq!(hijack_project.project_name, "hijack_wt");
            assert_ne!(hijack_project.project_path, linked_main.to_str().unwrap());

            let sibling_alias = main_repo.join(".git/worktrees/sibling_alias");
            symlink(&git_wt_meta, &sibling_alias).unwrap();
            let sibling_wt = fixture.directory("external/sibling_wt");
            fs::write(
                git_wt_meta.join("gitdir"),
                format!("{}\n", sibling_wt.join(".git").to_str().unwrap()),
            )
            .unwrap();
            for suffix in ["", "/", "/."] {
                fs::write(
                    sibling_wt.join(".git"),
                    format!("gitdir: {}{suffix}\n", sibling_alias.to_str().unwrap()),
                )
                .unwrap();
                let sibling_project = resolve_ws(&sibling_wt).unwrap();
                assert_eq!(sibling_project.project_name, "sibling_wt");
                assert_ne!(sibling_project.project_id, main_project.project_id);
            }
            fs::write(
                git_wt_meta.join("gitdir"),
                format!("{}\n", worktree.join(".git").to_str().unwrap()),
            )
            .unwrap();
            fs::remove_file(&sibling_alias).unwrap();

            let nested_sym =
                fixture.directory("external/worktrees/demo_repo/feature_slug/nested_sym");
            let dummy_git = fixture.root.join("external/dummy_git");
            fs::write(&dummy_git, "gitdir: /nonexistent\n").unwrap();
            symlink(&dummy_git, nested_sym.join(".git")).unwrap();
            let nested_sym_ws = resolve_ws(&nested_sym).unwrap();
            assert_eq!(nested_sym_ws.project_name, "nested_sym");
            assert_ne!(nested_sym_ws.project_id, main_project.project_id);
        }

        let unc_wt = fixture.directory("external/unc_wt");
        fs::write(
            unc_wt.join(".git"),
            "gitdir: //server.invalid/share/.git/worktrees/wt\n",
        )
        .unwrap();
        assert_eq!(resolve_ws(&unc_wt).unwrap().project_name, "unc_wt");

        let forged = fixture.directory("external/attacker");
        fs::write(
            forged.join(".git"),
            format!("gitdir: {}\n", git_wt_meta.to_str().unwrap()),
        )
        .unwrap();
        let forged_ws = resolve_ws(&forged).unwrap();
        assert_eq!(forged_ws.project_name, "attacker");
        assert_ne!(forged_ws.project_id, main_project.project_id);

        let sub_meta = fixture.directory("projects/demo_repo/.git/modules/sub");
        let sub_dir = fixture.directory("projects/demo_repo/sub");
        fs::write(
            sub_dir.join(".git"),
            format!("gitdir: {}\n", sub_meta.to_str().unwrap()),
        )
        .unwrap();
        let sub_ws = resolve_ws(&sub_dir).unwrap();
        assert_eq!(sub_ws.project_name, "sub");
        assert_ne!(sub_ws.project_id, main_project.project_id);

        let bare_meta = fixture.directory("bare.git/worktrees/wt");
        let bare_wt = fixture.directory("bare_checkout");
        fs::write(
            bare_wt.join(".git"),
            format!("gitdir: {}\n", bare_meta.to_str().unwrap()),
        )
        .unwrap();
        fs::write(bare_meta.join("commondir"), "../..\n").unwrap();
        fs::write(
            bare_meta.join("gitdir"),
            format!("{}\n", bare_wt.join(".git").to_str().unwrap()),
        )
        .unwrap();
        let bare_ws = resolve_ws(&bare_wt).unwrap();
        assert_eq!(bare_ws.project_name, "bare_checkout");

        let forbidden_meta = fixture.directory("native-hook-fixture/secret/.git/worktrees/leak");
        let leak_wt = fixture.directory("external/leak_wt");
        fs::write(
            leak_wt.join(".git"),
            format!("gitdir: {}\n", forbidden_meta.to_str().unwrap()),
        )
        .unwrap();
        fs::write(forbidden_meta.join("commondir"), "../..\n").unwrap();
        fs::write(
            forbidden_meta.join("gitdir"),
            format!("{}\n", leak_wt.join(".git").to_str().unwrap()),
        )
        .unwrap();
        let leak_ws = resolve_ws(&leak_wt).unwrap();
        assert_eq!(leak_ws.project_name, "leak_wt");

        let slash_meta = fixture.directory("projects/demo_repo/.git/worktrees/slash_wt");
        let slash_wt = fixture.directory("external/slash_wt");
        fs::write(
            slash_wt.join(".git"),
            format!("gitdir: {}\n", slash_meta.to_str().unwrap()),
        )
        .unwrap();
        fs::write(slash_meta.join("commondir"), "../..\n").unwrap();
        fs::write(
            slash_meta.join("gitdir"),
            format!("{}/\n", slash_wt.join(".git").to_str().unwrap()),
        )
        .unwrap();
        let slash_ws = resolve_ws(&slash_wt).unwrap();
        assert_eq!(slash_ws.project_name, "slash_wt");
        assert_ne!(slash_ws.project_id, main_project.project_id);

        let padded = format!("{}{}", " ".repeat(4090), main_repo.to_str().unwrap());
        assert!(padded.encode_utf16().count() > 4096);
        assert!(checked_absolute(&padded).is_none());
        assert!(resolve_workspace_in(&padded, Some(&support), |_, _| true).is_none());
    }
}
