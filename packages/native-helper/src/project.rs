use icu_normalizer::ComposingNormalizerBorrowed;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Component, Path, PathBuf};

const MARKERS: &[&str] = &[
    ".git", "AGENTS.md", "CLAUDE.md", "PRD.md", "README.md", "docs/PRD.md",
    "docs/ARCHITECTURE.md", "package.json", "pyproject.toml",
];

pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
}

pub fn resolve(cwd: &str, roots: &[PathBuf]) -> Option<Project> {
    let cwd = checked_absolute(cwd)?;
    let directory = existing_directory(cwd)?;
    let home = account_home()?;
    let physical_home = physical_path(&home).ok();
    let is_forbidden = |candidate: &Path| {
        candidate.parent().is_none()
            || candidate == home
            || physical_home.as_deref() == Some(candidate)
    };
    if is_forbidden(&directory) {
        return None;
    }
    if let Some(main_repo) = find_enclosing_worktree_main_repo(
        &directory,
        is_forbidden,
        |target| !is_forbidden(target) && roots.iter().any(|root| target.starts_with(root)),
    ) {
        return from_path(&main_repo, configured_identity(&main_repo));
    }
    // Matching roots are nested by definition. Walk up to and including the
    // outermost allowed root so a root that is itself a project still resolves.
    let enclosing = roots.iter().filter(|root| directory.starts_with(root))
        .min_by_key(|root| root.components().count())?;
    let project = directory.ancestors()
        .take_while(|ancestor| ancestor.starts_with(enclosing))
        .filter(|candidate| !is_forbidden(candidate))
        .find(|candidate| MARKERS.iter().any(|marker| candidate.join(marker).exists()))?;
    from_path(project, configured_identity(project))
}

pub fn is_codex_projectless_workspace(path: &str, support: &Path) -> bool {
    is_codex_projectless_workspace_in(path, support, account_home)
}

fn is_codex_projectless_workspace_in(
    path: &str,
    support: &Path,
    lookup_home: impl FnOnce() -> Option<PathBuf>,
) -> bool {
    let Some(raw) = checked_absolute(path) else { return false };
    let normalized = normalize_workspace(raw);
    let physical = physical_path(&normalized).ok();
    // Explicit project identity (.git or .coding-light.json) always takes precedence.
    if let Some(dir) = physical.as_deref()
        && (dir.join(".git").exists() || configured_identity(dir).is_some())
    {
        return false;
    }
    let mut homes = Vec::new();
    #[cfg(target_os = "macos")]
    if let Some(installed) = support
        .ends_with(crate::support::MACOS_SUPPORT_SUFFIX)
        .then(|| support.ancestors().nth(3))
        .flatten()
    {
        homes.push(installed.to_path_buf());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = support;
    if let Some(home) = lookup_home() {
        if let Ok(phys_home) = physical_path(&home) {
            homes.push(phys_home);
        }
        homes.push(home);
    }
    let candidates = [Some(normalized.as_path()), physical.as_deref()];
    for candidate in candidates.into_iter().flatten() {
        for home in &homes {
            if path_within_codex_projectless_dir(candidate, home) {
                return true;
            }
        }
    }
    false
}

fn path_within_codex_projectless_dir(candidate: &Path, home: &Path) -> bool {
    let codex_docs = home.join("Documents").join("Codex");
    if !workspace_within(candidate, &codex_docs) {
        return false;
    }
    let mut rest = candidate.components().skip(codex_docs.components().count());
    let Some(Component::Normal(date_dir)) = rest.next() else { return false };
    let Some(date_str) = date_dir.to_str() else { return false };
    let bytes = date_str.as_bytes();
    let is_iso_date = bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes.iter().enumerate().all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit());
    is_iso_date && matches!(rest.next(), Some(Component::Normal(_)))
}

pub fn resolve_workspace(path: &str, support: &Path) -> Option<Project> {
    resolve_workspace_in(path, support, |lexical, physical| {
        #[cfg(target_os = "macos")]
        {
            // SAFETY: geteuid has no preconditions and reads the effective UID.
            let uid = unsafe { libc::geteuid() };
            if !may_be_account_path(lexical, uid) && !may_be_account_path(physical, uid) {
                return true;
            }
        }
        outside_account_paths(lexical, physical, account_home)
    })
}

fn resolve_workspace_in(
    path: &str,
    support: &Path,
    account_allowed: impl Fn(&Path, &Path) -> bool,
) -> Option<Project> {
    let normalized = normalize_workspace(checked_absolute(path)?);
    #[cfg(target_os = "macos")]
    // Production support is already authenticated. Its Home also covers
    // custom account layouts whose parent is owned by the effective UID.
    let installed_home = support.ends_with(crate::support::MACOS_SUPPORT_SUFFIX)
        .then(|| support.ancestors().nth(3)).flatten();
    let allowed = |candidate: &Path| {
        #[cfg(target_os = "macos")]
        if installed_home.is_some_and(|home| same_workspace_path(candidate, home))
            || (candidate.components().count() == 3
                && candidate.parent().is_some_and(|parent| same_workspace_path(parent, Path::new("/Users")))) {
            return false;
        }
        candidate.file_name().is_some() && !workspace_within(candidate, support)
    };

    // Direct private paths can be refused without probing them. Compare the
    // resolved directory too, so an alias cannot cross this boundary.
    if !allowed(&normalized) {
        return None;
    }
    match physical_path(&normalized) {
        Ok(physical) => {
            if !allowed(&physical) || !physical.is_dir() || !account_allowed(&normalized, &physical) {
                return None;
            }
            let target = resolve_git_worktree_main_repo(&physical, |candidate| {
                allowed(candidate) && account_allowed(candidate, candidate)
            }).unwrap_or(physical);
            from_path(&target, configured_identity(&target))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {
            // A session can end after its directory is removed. Keep the
            // explicit lexical identity, after checking where its parent leads.
            for ancestor in normalized.ancestors() {
                match fs::symlink_metadata(ancestor) {
                    Ok(_) => {
                        let parent = physical_path(ancestor).ok()?;
                        let suffix = normalized.strip_prefix(ancestor).ok()?;
                        let physical = parent.join(suffix);
                        if !parent.is_dir() || !allowed(&physical)
                            || !account_allowed(&normalized, &physical)
                        {
                            return None;
                        }
                        return from_path(&normalized, None);
                    }
                    Err(error) if error.kind() == ErrorKind::NotFound => (),
                    Err(_) => return None,
                }
            }
            None
        }
        Err(_) => None,
    }
}

#[cfg(target_os = "macos")]
pub fn resolve_workspace_batch(support: &str, bytes: &[u8]) -> std::io::Result<Vec<Option<[String; 3]>>> {
    let invalid = || std::io::Error::from(ErrorKind::InvalidInput);
    let support = checked_absolute(support).ok_or_else(invalid)?;
    let physical_support = physical_path(support).ok();
    let roots: Vec<String> = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if roots.len() > 32 {
        return Err(invalid());
    }
    Ok(roots.into_iter().map(|root| {
        resolve_workspace(&root, physical_support.as_deref().unwrap_or(support))
            .map(|project| [project.id, project.name, project.path])
    }).collect())
}

fn workspace_within(candidate: &Path, root: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        let mut components = candidate.components();
        root.components().all(|expected| components.next().is_some_and(|actual| {
            actual.as_os_str().eq_ignore_ascii_case(expected.as_os_str())
        }))
    }
    #[cfg(not(target_os = "macos"))]
    {
        candidate.starts_with(root)
    }
}

fn same_workspace_path(left: &Path, right: &Path) -> bool {
    workspace_within(left, right) && workspace_within(right, left)
}

fn outside_account_paths(
    lexical: &Path,
    physical: &Path,
    lookup_home: impl FnOnce() -> Option<PathBuf>,
) -> bool {
    let Some(home) = lookup_home() else { return false };
    let Ok(physical_home) = physical_path(&home) else { return false };
    for candidate in [lexical, physical] {
        for root in [&home, &physical_home] {
            if same_workspace_path(candidate, root) {
                return false;
            }
            #[cfg(target_os = "macos")]
            if workspace_within(candidate, &root.join(crate::support::MACOS_SUPPORT_SUFFIX)) {
                return false;
            }
        }
    }
    true
}

#[cfg(target_os = "macos")]
fn may_be_account_path(path: &Path, uid: u32) -> bool {
    use std::os::unix::fs::MetadataExt;

    // A standard Home is shallow. Check nonstandard account layouts whose
    // parent is system-owned as well, and fall back when metadata is uncertain.
    uid == 0
        || path.components().count() <= 3
        || path.components().any(|component| {
            component.as_os_str().eq_ignore_ascii_case("CodingLights")
        })
        || path.parent().and_then(|parent| fs::symlink_metadata(parent).ok())
            .is_none_or(|info| !info.is_dir() || info.uid() != uid)
}

fn checked_absolute(value: &str) -> Option<&Path> {
    let value = value.trim();
    let path = Path::new(value);
    (value.encode_utf16().count() <= 4096
        && !value.chars().any(char::is_control)
        && path.is_absolute()).then_some(path)
}

fn normalize_workspace(path: &Path) -> PathBuf {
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

fn existing_directory(path: &Path) -> Option<PathBuf> {
    let physical = physical_path(path).ok()?;
    physical.is_dir().then_some(physical)
}

#[cfg(unix)]
pub(super) fn account_home() -> Option<PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buffer = [0u8; 16 * 1024];
    let mut found = std::ptr::null_mut();
    // SAFETY: The account lookup writes its result and associated strings
    // into live caller-provided storage. No user configuration is consulted.
    let result = unsafe {
        libc::getpwuid_r(
            libc::geteuid(), record.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut found,
        )
    };
    if result != 0 || found.is_null() {
        return None;
    }
    // SAFETY: A successful lookup provided an initialized account record.
    let directory = unsafe { (*found).pw_dir };
    if directory.is_null() {
        return None;
    }
    // SAFETY: The null-terminated account home is valid while buffer is live.
    let home = PathBuf::from(OsStr::from_bytes(unsafe { CStr::from_ptr(directory) }.to_bytes()));
    home.is_absolute().then_some(home)
}

#[cfg(windows)]
fn account_home() -> Option<PathBuf> {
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
        fn SHGetKnownFolderPath(id: *const Guid, flags: u32, token: isize, out: *mut *mut u16) -> i32;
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
            (0..32768).find(|&index| *result.add(index) == 0)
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

fn from_path(path: &Path, configured: Option<(String, Option<String>)>) -> Option<Project> {
    let displayed = nfc(path.to_str()?);
    let platform = if cfg!(windows) { "windows" } else { "posix" };
    let canonical = if cfg!(windows) {
        displayed.replace('\\', "/").to_lowercase()
    } else {
        displayed.clone()
    };
    let digest = Sha256::digest(format!("coding-lights/project-id/v1\0{platform}\0{canonical}"));
    // The fixed-width prefix retains leading zeroes in a SHA digest.
    let id = format!("project-{:032x}", u128::from_be_bytes(digest[..16].try_into().ok()?));
    let basename = path.file_name().and_then(|value| value.to_str()).unwrap_or("project");
    let default_name = nfc(basename).chars().take(128).collect::<String>();
    let (id, name) = configured.map_or_else(
        || (id, default_name.clone()),
        |(explicit_id, name)| (explicit_id, name.unwrap_or_else(|| default_name.clone())),
    );
    Some(Project { id, name, path: displayed })
}

#[cfg(unix)]
fn physical_directory(path: &Path) -> Option<fs::File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;

    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    // SAFETY: The root pathname is NUL-terminated and no creation flags are used.
    let fd = unsafe { libc::open(c"/".as_ptr(), flags) };
    if fd < 0 { return None }
    // SAFETY: A successful open returned a fresh, owned descriptor.
    let mut directory = unsafe { fs::File::from_raw_fd(fd) };
    for component in path.components() {
        let name = match component {
            Component::RootDir => continue,
            Component::Normal(name) => CString::new(name.as_bytes()).ok()?,
            _ => return None,
        };
        // SAFETY: The directory FD and the NUL-terminated path component are live.
        let fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 { return None }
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
        // Open the one allowed basename beneath the verified physical directory.
        // SAFETY: The directory FD and the fixed, NUL-terminated leaf are valid.
        let fd = unsafe {
            libc::openat(
                pinned_dir.as_raw_fd(),
                leaf.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        };
        if fd < 0 { return None }
        // SAFETY: A successful openat returned a fresh, owned descriptor.
        (unsafe { fs::File::from_raw_fd(fd) }, pinned_dir)
    };

    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        fs::OpenOptions::new().read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(&path).ok()?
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
    #[cfg(windows)]
    {
        name.eq_ignore_ascii_case(".git")
    }
    #[cfg(not(windows))]
    {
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

/// Resolve a standard Git linked worktree back to its main repository root using
/// two-way structural verification (`worktree/.git` -> `gitdir` -> `commondir` & back-pointer `gitdir`).
/// Only reads the three bounded pointer files (never `.git/config`, which may hold remote credentials).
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
    if !is_direct_directory(&main_repo) || same_physical_path(&main_repo, worktree) || !allow_target(&main_repo) {
        return None;
    }
    // Verify `.git`, `.git/worktrees`, and `.git/worktrees/<entry>` are direct non-symlink directories.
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
        || !gitdir.parent().is_some_and(|parent| same_physical_path(parent, &direct_worktrees))
        || !physical_path(&direct_gitdir).is_ok_and(|p| same_physical_path(&p, &gitdir))
    {
        return None;
    }
    // Two-way anti-spoofing check: the main repo's worktree metadata must point back to this worktree's `.git`.
    let back_bytes = read_direct_file(&gitdir, "gitdir", MAX_POINTER_BYTES)?;
    let raw_back = single_line_git_value(&back_bytes)?;
    if is_unc_path(raw_back) {
        return None;
    }
    let back_path = resolve_git_relative(&gitdir, raw_back);
    if !is_dot_git_name(&back_path) {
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
        let Ok(meta) = fs::symlink_metadata(&dot_git) else {
            continue;
        };
        // Stop at the nearest `.git` entry of any kind so symlinks/hardlinks never fall through to an outer worktree.
        if direct_config(&meta) {
            return resolve_git_worktree_main_repo(candidate, allow_target);
        }
        break;
    }
    None
}

fn configured_identity(project: &Path) -> Option<(String, Option<String>)> {
    const MAX_BYTES: u64 = 64 * 1024;
    let bytes = read_direct_file(project, ".coding-light.json", MAX_BYTES)?;
    let data = crate::input::json(&bytes).ok()?;
    Some((config_text(&data, "project_id", 256)?, config_text(&data, "project_name", 128)))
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
    if !direct_config(after) || before.len() != after.len() || before.modified().ok() != after.modified().ok() {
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
    (!text.is_empty() && text.encode_utf16().count() <= limit && !text.chars().any(char::is_control))
        .then_some(text)
}

fn nfc(value: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc().normalize(value).into_owned()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) struct Fixture {
        pub(crate) root: PathBuf,
    }

    impl Fixture {
        pub(crate) fn new() -> Self {
            let mut nonce = [0u8; 16];
            getrandom::getrandom(&mut nonce).expect("fixture randomness");
            let root = physical_path(&std::env::temp_dir()).expect("physical fixture temp path")
                .join(format!("coding-lights-project-{:032x}", u128::from_le_bytes(nonce)));
            fs::create_dir(&root).expect("unique fixture directory");
            Self { root }
        }

        pub(crate) fn directory(&self, name: &str) -> PathBuf {
            let path = name.split('/').fold(self.root.clone(), |acc, part| acc.join(part));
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
    fn claude_searches_an_outer_matching_root_after_a_nested_root() {
        let fixture = Fixture::new();
        let outer = fixture.directory("collection");
        let workspace = fixture.directory("collection/project");
        let inner = fixture.directory("collection/project/inner");
        let current = fixture.directory("collection/project/inner/folder");
        fs::create_dir(workspace.join(".git")).unwrap();

        for roots in [[inner.clone(), outer.clone()], [outer, inner.clone()]] {
            let project = resolve(current.to_str().unwrap(), &roots).unwrap();
            assert_eq!(project.path, workspace.to_str().unwrap());
        }
        assert!(resolve(current.to_str().unwrap(), &[inner]).is_none());
    }

    #[test]
    fn claude_matches_when_the_search_root_itself_is_a_project() {
        let fixture = Fixture::new();
        let repo = fixture.directory("single-repo");
        let nested = fixture.directory("single-repo/src/deep");
        fs::create_dir(repo.join(".git")).unwrap();

        let from_root = resolve(repo.to_str().unwrap(), std::slice::from_ref(&repo)).unwrap();
        let from_nested = resolve(nested.to_str().unwrap(), std::slice::from_ref(&repo)).unwrap();
        assert_eq!(from_root.path, repo.to_str().unwrap());
        assert_eq!(from_nested.path, repo.to_str().unwrap());
        assert_eq!(from_root.id, from_nested.id);

        // System root and account home remain forbidden even if listed as a search root.
        assert!(resolve("/", &[PathBuf::from("/")]).is_none());
        if let Some(home) = account_home() {
            assert!(resolve(home.to_str().unwrap(), std::slice::from_ref(&home)).is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn claude_follows_cwd_aliases_but_reads_only_direct_config() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::new();
        let allowed = fixture.directory("allowed");
        let workspace = fixture.directory("allowed/physical-project");
        let alias = fixture.root.join("outside-alias");
        let config = workspace.join(".coding-light.json");
        fs::create_dir(workspace.join(".git")).unwrap();
        symlink(&workspace, &alias).unwrap();
        fs::write(&config, br#"{"project_id":"fixture-override","project_name":"Fixture"}"#).unwrap();

        let direct = resolve(workspace.to_str().unwrap(), std::slice::from_ref(&allowed)).unwrap();
        let linked = resolve(alias.to_str().unwrap(), std::slice::from_ref(&allowed)).unwrap();
        assert_eq!(direct.id, "fixture-override");
        assert_eq!(linked.id, direct.id);
        assert_eq!(linked.path, direct.path);

        let unrelated = fixture.directory("unrelated");
        fs::create_dir(unrelated.join(".git")).unwrap();
        let escaping_alias = allowed.join("escaping-alias");
        symlink(&unrelated, &escaping_alias).unwrap();
        assert!(resolve(escaping_alias.to_str().unwrap(), std::slice::from_ref(&allowed)).is_none());

        let linked_config = fixture.root.join("outside-config");
        fs::rename(&config, &linked_config).unwrap();
        symlink(&linked_config, &config).unwrap();
        let skipped = resolve(alias.to_str().unwrap(), &[allowed]).unwrap();
        assert!(skipped.id.starts_with("project-"));
        assert_eq!(skipped.path, direct.path);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn cursor_rejects_root_account_home_and_private_support_even_through_aliases() {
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
            resolve_workspace_in(path.to_str().unwrap(), &support, |lexical, physical| {
                outside_account_paths(lexical, physical, || Some(home.clone()))
            })
        };
        for path in [Path::new("/"), &home, &home_alias, &support, &support_child,
            &support_alias, &official, &official_alias] {
            assert!(resolve(path).is_none(), "must not identify {}", path.display());
        }
        assert_eq!(resolve(&ordinary).unwrap().path, ordinary.to_str().unwrap());
        assert!(resolve(&support_alias.join("removed")).is_none());
        assert!(resolve(&official_alias.join("removed/deep")).is_none());
        assert!(resolve(&home.join("library/application support/cODINGlIGHTS/removed")).is_none());
        assert!(resolve(&fixture.root.join("NATIVE-HOOK-FIXTURE/removed")).is_none());

        let removed = ordinary.join("removed");
        fs::create_dir(&removed).unwrap();
        let prior = resolve(&removed).unwrap();
        fs::remove_dir(&removed).unwrap();
        let missing = resolve(&removed).unwrap();
        assert_eq!(missing.path, prior.path);
        assert_eq!(missing.id, prior.id);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_account_lookup_candidates_cover_case_aliases_and_uncertain_parents() {
        use std::os::unix::fs::{MetadataExt, symlink};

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
        let support = fixture.directory("custom/owned/account/Library/Application Support/CodingLights");
        let alias = fixture.root.join("workspaces").join("looks-like-project");
        fixture.directory("workspaces");
        symlink(&home, &alias).unwrap();
        for path in [&home, &alias] {
            assert!(resolve_workspace_in(path.to_str().unwrap(), &support, |_, _| {
                panic!("authenticated Home should be rejected without another lookup")
            }).is_none());
        }
        let ordinary = fixture.directory("custom/owned/account/projects/ordinary");
        assert!(resolve_workspace_in(ordinary.to_str().unwrap(), &support, |_, _| true).is_some());
    }

    #[test]
    fn linked_git_worktrees_resolve_to_main_repo_with_two_way_verification() {
        let fixture = Fixture::new();
        let support = fixture.directory("native-hook-fixture");
        let roots_dir = fixture.directory("projects");
        let main_repo = fixture.directory("projects/demo_repo");
        let git_wt_meta = fixture.directory("projects/demo_repo/.git/worktrees/feature_slug");
        let worktree = fixture.directory("external/worktrees/demo_repo/feature_slug");
        let worktree_nested = fixture.directory("external/worktrees/demo_repo/feature_slug/packages/app");
        fs::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", git_wt_meta.to_str().unwrap()),
        ).unwrap();
        fs::write(git_wt_meta.join("commondir"), "../..\n").unwrap();
        fs::write(
            git_wt_meta.join("gitdir"),
            format!("{}\n", worktree.join(".git").to_str().unwrap()),
        ).unwrap();

        let resolve_ws = |path: &Path| {
            resolve_workspace_in(path.to_str().unwrap(), &support, |_, _| true)
        };
        let main_project = resolve_ws(&main_repo).unwrap();
        let wt_project = resolve_ws(&worktree).unwrap();
        assert_eq!(wt_project.id, main_project.id);
        assert_eq!(wt_project.name, "demo_repo");
        assert_eq!(wt_project.path, main_project.path);

        // Relative gitdir and relative back-pointer also resolve cleanly.
        let rel_meta = fixture.directory("projects/demo_repo/.git/worktrees/rel_slug");
        let rel_wt = fixture.directory("projects/rel_slug");
        fs::write(rel_wt.join(".git"), "gitdir: ../demo_repo/.git/worktrees/rel_slug\n").unwrap();
        fs::write(rel_meta.join("commondir"), "../..\n").unwrap();
        fs::write(rel_meta.join("gitdir"), "../../../../rel_slug/.git\n").unwrap();
        let rel_project = resolve_ws(&rel_wt).unwrap();
        assert_eq!(rel_project.id, main_project.id);
        assert_eq!(rel_project.name, "demo_repo");

        // Claude root-scoped resolve follows a verified worktree even from outside search roots
        // as long as the main repository is inside search roots.
        let claude_wt = resolve(worktree_nested.to_str().unwrap(), std::slice::from_ref(&roots_dir)).unwrap();
        assert_eq!(claude_wt.id, main_project.id);
        assert_eq!(claude_wt.name, "demo_repo");
        assert_eq!(claude_wt.path, main_project.path);

        // Claude root-scoped resolve must NEVER adopt a main repository outside search roots.
        let outside_repo = fixture.directory("outside/secret_repo");
        let outside_meta = fixture.directory("outside/secret_repo/.git/worktrees/in_root");
        let in_root_wt = fixture.directory("projects/in_root");
        fs::write(in_root_wt.join(".git"), format!("gitdir: {}\n", outside_meta.to_str().unwrap())).unwrap();
        fs::write(outside_meta.join("commondir"), "../..\n").unwrap();
        fs::write(outside_meta.join("gitdir"), format!("{}\n", in_root_wt.join(".git").to_str().unwrap())).unwrap();
        let claude_in_root = resolve(in_root_wt.to_str().unwrap(), std::slice::from_ref(&roots_dir)).unwrap();
        assert_eq!(claude_in_root.name, "in_root");
        assert_ne!(claude_in_root.path, outside_repo.to_str().unwrap());

        // Main repository `.coding-light.json` override applies to its linked worktrees.
        fs::write(
            main_repo.join(".coding-light.json"),
            br#"{"project_id":"demo-override","project_name":"Demo Override"}"#,
        ).unwrap();
        let overridden_wt = resolve_ws(&worktree).unwrap();
        assert_eq!(overridden_wt.id, "demo-override");
        assert_eq!(overridden_wt.name, "Demo Override");
        fs::remove_file(main_repo.join(".coding-light.json")).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let sym_wt = fixture.directory("external/sym_wt");
            let sym_meta = fixture.directory("projects/demo_repo/.git/worktrees/sym_wt");
            let real_pointer = fixture.root.join("external/real_dot_git");
            fs::write(&real_pointer, format!("gitdir: {}\n", sym_meta.to_str().unwrap())).unwrap();
            symlink(&real_pointer, sym_wt.join(".git")).unwrap();
            fs::write(sym_meta.join("commondir"), "../..\n").unwrap();
            fs::write(sym_meta.join("gitdir"), format!("{}\n", sym_wt.join(".git").to_str().unwrap())).unwrap();
            let sym_project = resolve_ws(&sym_wt).unwrap();
            assert_eq!(sym_project.name, "sym_wt");
            assert_ne!(sym_project.id, main_project.id);

            // Symlinked `.git/worktrees` directory redirecting outside the repo must be rejected.
            let linked_main = fixture.directory("projects/linked_main");
            let linked_dot_git = fixture.directory("projects/linked_main/.git");
            let outside_worktrees = fixture.directory("external/outside_worktrees");
            let outside_meta = fixture.directory("external/outside_worktrees/hijack");
            let hijack_wt = fixture.directory("external/hijack_wt");
            symlink(&outside_worktrees, linked_dot_git.join("worktrees")).unwrap();
            fs::write(hijack_wt.join(".git"), format!("gitdir: {}\n", outside_meta.to_str().unwrap())).unwrap();
            fs::write(outside_meta.join("commondir"), format!("{}\n", linked_dot_git.to_str().unwrap())).unwrap();
            fs::write(outside_meta.join("gitdir"), format!("{}\n", hijack_wt.join(".git").to_str().unwrap())).unwrap();
            let hijack_project = resolve_ws(&hijack_wt).unwrap();
            assert_eq!(hijack_project.name, "hijack_wt");
            assert_ne!(hijack_project.path, linked_main.to_str().unwrap());

            // Sibling symlink `.git/worktrees/alias -> .git/worktrees/feature_slug` (including trailing `/.` or `/`) must be rejected.
            let sibling_alias = main_repo.join(".git/worktrees/sibling_alias");
            symlink(&git_wt_meta, &sibling_alias).unwrap();
            let sibling_wt = fixture.directory("external/sibling_wt");
            fs::write(git_wt_meta.join("gitdir"), format!("{}\n", sibling_wt.join(".git").to_str().unwrap())).unwrap();
            for suffix in ["", "/", "/."] {
                fs::write(sibling_wt.join(".git"), format!("gitdir: {}{suffix}\n", sibling_alias.to_str().unwrap())).unwrap();
                let sibling_project = resolve_ws(&sibling_wt).unwrap();
                assert_eq!(sibling_project.name, "sibling_wt");
                assert_ne!(sibling_project.id, main_project.id);
            }
            // Restore original back-pointer for subsequent assertions.
            fs::write(git_wt_meta.join("gitdir"), format!("{}\n", worktree.join(".git").to_str().unwrap())).unwrap();
            fs::remove_file(&sibling_alias).unwrap();

            // A nested symlinked `.git` inside a worktree stops Claude's ancestor walk rather than falling through.
            let nested_sym = fixture.directory("external/worktrees/demo_repo/feature_slug/nested_sym");
            let dummy_git = fixture.root.join("external/dummy_git");
            fs::write(&dummy_git, "gitdir: /nonexistent\n").unwrap();
            symlink(&dummy_git, nested_sym.join(".git")).unwrap();
            assert!(resolve(nested_sym.to_str().unwrap(), std::slice::from_ref(&roots_dir)).is_none());
        }

        // UNC gitdir targets are rejected before probing remote paths.
        let unc_wt = fixture.directory("external/unc_wt");
        fs::write(unc_wt.join(".git"), "gitdir: //server.invalid/share/.git/worktrees/wt\n").unwrap();
        assert_eq!(resolve_ws(&unc_wt).unwrap().name, "unc_wt");

        // Forged one-way `.git` file cannot hijack `demo_repo` because `gitdir/gitdir` points to `worktree/.git`.
        let forged = fixture.directory("external/attacker");
        fs::write(
            forged.join(".git"),
            format!("gitdir: {}\n", git_wt_meta.to_str().unwrap()),
        ).unwrap();
        let forged_ws = resolve_ws(&forged).unwrap();
        assert_eq!(forged_ws.name, "attacker");
        assert_ne!(forged_ws.id, main_project.id);
        assert!(resolve(forged.to_str().unwrap(), std::slice::from_ref(&roots_dir)).is_none());

        // Submodule `.git` file (`.git/modules/sub`) stays its own project.
        let sub_meta = fixture.directory("projects/demo_repo/.git/modules/sub");
        let sub_dir = fixture.directory("projects/demo_repo/sub");
        fs::write(sub_dir.join(".git"), format!("gitdir: {}\n", sub_meta.to_str().unwrap())).unwrap();
        let sub_ws = resolve_ws(&sub_dir).unwrap();
        assert_eq!(sub_ws.name, "sub");
        assert_ne!(sub_ws.id, main_project.id);

        // Bare repo worktree (`commondir` basename is `bare.git`, not `.git`) stays on its worktree directory.
        let bare_meta = fixture.directory("bare.git/worktrees/wt");
        let bare_wt = fixture.directory("bare_checkout");
        fs::write(bare_wt.join(".git"), format!("gitdir: {}\n", bare_meta.to_str().unwrap())).unwrap();
        fs::write(bare_meta.join("commondir"), "../..\n").unwrap();
        fs::write(bare_meta.join("gitdir"), format!("{}\n", bare_wt.join(".git").to_str().unwrap())).unwrap();
        let bare_ws = resolve_ws(&bare_wt).unwrap();
        assert_eq!(bare_ws.name, "bare_checkout");

        // Worktree whose main repo is inside private support dir must never adopt the forbidden main repo.
        let forbidden_meta = fixture.directory("native-hook-fixture/secret/.git/worktrees/leak");
        let leak_wt = fixture.directory("external/leak_wt");
        fs::write(leak_wt.join(".git"), format!("gitdir: {}\n", forbidden_meta.to_str().unwrap())).unwrap();
        fs::write(forbidden_meta.join("commondir"), "../..\n").unwrap();
        fs::write(forbidden_meta.join("gitdir"), format!("{}\n", leak_wt.join(".git").to_str().unwrap())).unwrap();
        let leak_ws = resolve_ws(&leak_wt).unwrap();
        assert_eq!(leak_ws.name, "leak_wt");
    }

    #[test]
    fn recognizes_codex_desktop_dated_projectless_workspaces_only() {
        let fixture = Fixture::new();
        let home = fixture.directory("home");
        let support = fixture.directory("support");
        let standalone = fixture.directory("home/Documents/Codex/2026-12-17/example-standalone-chat");
        let outputs = fixture.directory("home/Documents/Codex/2026-12-17/example-standalone-chat/outputs");
        let real_doc_project = fixture.directory("home/Documents/real-project");
        let non_dated = fixture.directory("home/Documents/Codex/custom-folder/repo");
        let date_root = fixture.directory("home/Documents/Codex/2026-12-17");
        let git_inside_dated = fixture.directory("home/Documents/Codex/2026-12-17/real-git-repo");
        let _ = fixture.directory("home/Documents/Codex/2026-12-17/real-git-repo/.git");
        let configured_inside_dated = fixture.directory("home/Documents/Codex/2026-12-17/configured-repo");
        fs::write(configured_inside_dated.join(".coding-light.json"), r#"{"project_id":"explicit-proj","project_name":"Explicit"}"#).unwrap();

        assert!(is_codex_projectless_workspace_in(standalone.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(is_codex_projectless_workspace_in(outputs.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_codex_projectless_workspace_in(real_doc_project.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_codex_projectless_workspace_in(non_dated.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_codex_projectless_workspace_in(date_root.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_codex_projectless_workspace_in(git_inside_dated.to_str().unwrap(), &support, || Some(home.clone())));
        assert!(!is_codex_projectless_workspace_in(configured_inside_dated.to_str().unwrap(), &support, || Some(home)));
    }
}
