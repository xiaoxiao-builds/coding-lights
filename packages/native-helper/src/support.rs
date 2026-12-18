use serde::Deserialize;
use std::collections::HashSet;
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

const OFFICIAL_PORT: u16 = 8765;
const DEVELOPMENT_PORT: u16 = 18765;
#[cfg(target_os = "macos")]
pub const MACOS_SUPPORT_SUFFIX: &str = "Library/Application Support/CodingLights";

#[derive(Clone, Copy)]
pub enum HookUse {
    Verify,
    StatusLine,
    Claude,
    Codex,
    Antigravity,
    GrokBuildState,
    GrokBuildWake,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchRoots {
    schema_version: u8,
    project_search_roots: Vec<PathBuf>,
}

pub struct HookConfig {
    pub support: PathBuf,
    pub roots: Vec<PathBuf>,
    pub port: u16,
    directory: File,
    generation: Metadata,
}

impl HookConfig {
    pub fn load(fixture: bool, usage: HookUse) -> io::Result<Self> {
        let executable = fs::canonicalize(std::env::current_exe()?)?;
        let binary_dir = executable.parent().ok_or(io::ErrorKind::InvalidData)?;
        let support = binary_dir.parent().ok_or(io::ErrorKind::InvalidData)?.to_path_buf();

        if !executable.file_name().is_some_and(|name| {
            name == if cfg!(windows) { "coding-lights-native-helper.exe" } else { "coding-lights-native-helper" }
        }) || binary_dir.file_name().and_then(|name| name.to_str()) != Some("native-hook-bin") {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        if fixture {
            if support.file_name().and_then(|name| name.to_str()) != Some("native-hook-fixture") {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        } else if !production_support_path(&support, usage) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        private_directory(&support)?;
        private_directory(binary_dir)?;
        executable_identity(&executable)?;

        let directory = open_support(&support)?;
        let generation = directory.metadata()?;
        let roots = if matches!(usage, HookUse::Verify | HookUse::Claude) {
            read_search_roots(&directory, &generation, &support)?
        } else {
            Vec::new()
        };
        let port = if fixture && !matches!(usage, HookUse::GrokBuildWake) {
            let value = read_private(&directory, &generation, &support, "fixture-port", 6)?;
            let port: u16 = std::str::from_utf8(&value)
                .ok().and_then(|text| text.strip_suffix('\n').unwrap_or(text).parse().ok())
                .ok_or(io::ErrorKind::InvalidData)?;
            if port < 1024 || [OFFICIAL_PORT, DEVELOPMENT_PORT].contains(&port) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            port
        } else {
            OFFICIAL_PORT
        };
        Ok(Self { support, roots, port, directory, generation })
    }

    pub fn quota_enabled(&self, host: &str) -> io::Result<bool> {
        let raw = read_private(&self.directory, &self.generation, &self.support, "runtime.json", 64 * 1024)?;
        let settings = coding_lights_native_helper::strict_json_object(&raw)?;
        let key = if host == "claude" { "statusLineQuotaAccessEnabled" } else { "cliStatusLineQuotaAccessEnabled" };
        Ok(settings["schemaVersion"] == 1 && settings[host][key].as_bool() == Some(true))
    }

    pub fn token(&self) -> io::Result<String> {
        let raw = read_private(&self.directory, &self.generation, &self.support, "daemon-access-token", 130)?;
        let token = std::str::from_utf8(&raw).map_err(|_| io::ErrorKind::InvalidData)?;
        let token = token.strip_suffix("\r\n").or_else(|| token.strip_suffix('\n')).unwrap_or(token);
        if !(43..=128).contains(&token.len())
            || !token.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(token.to_owned())
    }
}

fn is_lexically_normalized_root(root: &Path) -> bool {
    let Some(text) = root.to_str() else { return false };
    if root.parent().is_none() || !root.is_absolute()
        || text.len() > 4096
        || text.chars().any(char::is_control)
        || root.components().any(|component| matches!(
            component,
            std::path::Component::CurDir | std::path::Component::ParentDir
        ))
    {
        return false;
    }
    #[cfg(unix)]
    {
        if !text.starts_with('/') || text == "/" || text.ends_with('/') || text.contains("//") {
            return false;
        }
        if text[1..].split('/').any(|segment| segment == "." || segment == "..") {
            return false;
        }
    }
    true
}

fn verify_physical_ancestors(root: &Path) -> io::Result<()> {
    let mut cursor = root.parent();
    while let Some(ancestor) = cursor {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if meta.file_type().is_symlink()
                    || !meta.is_dir()
                    || crate::project::physical_path(ancestor)? != *ancestor
                {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                return Ok(());
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                cursor = ancestor.parent();
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::ErrorKind::InvalidData.into())
}

fn read_search_roots(directory: &File, generation: &Metadata, support: &Path) -> io::Result<Vec<PathBuf>> {
    let raw = read_private(directory, generation, support, "native-hook-roots.json", 32 * 1024)?;
    let config: SearchRoots = serde_json::from_slice(&raw)?;
    if config.schema_version != 1 || config.project_search_roots.is_empty()
        || config.project_search_roots.len() > 32
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut distinct = HashSet::new();
    let mut available = Vec::with_capacity(config.project_search_roots.len());
    for root in &config.project_search_roots {
        if !is_lexically_normalized_root(root) || !distinct.insert(root) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        match fs::symlink_metadata(root) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() || crate::project::physical_path(root)? != *root {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                available.push(root.clone());
            }
            // A moved, deleted, or unmounted search root must not break the rest of the roots,
            // provided every existing ancestor is a real physical directory (never a symlink).
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                verify_physical_ancestors(root)?;
                continue;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(available)
}

#[cfg(target_os = "macos")]
fn production_support_path(path: &Path, usage: HookUse) -> bool {
    // SAFETY: geteuid has no preconditions and reads the effective UID.
    let uid = unsafe { libc::geteuid() };
    production_support_path_with(path, usage, uid, owned_directory, crate::project::account_home)
}

#[cfg(target_os = "macos")]
fn production_support_path_with(
    path: &Path,
    usage: HookUse,
    uid: u32,
    check_directory: impl Fn(&Path, u32, u32) -> bool,
    lookup_home: impl FnOnce() -> Option<PathBuf>,
) -> bool {
    if !matches!(usage, HookUse::Verify) && uid != 0 && standard_support_path(path, uid, check_directory) {
        return true;
    }
    lookup_home().is_some_and(|home| home.join(MACOS_SUPPORT_SUFFIX) == path)
}

#[cfg(target_os = "macos")]
fn standard_support_path(path: &Path, uid: u32, check_directory: impl Fn(&Path, u32, u32) -> bool) -> bool {
    use std::path::Component;

    let users = Path::new("/Users");
    let Ok(relative) = path.strip_prefix(users) else { return false };
    let Some(Component::Normal(name)) = relative.components().next() else { return false };
    let home = users.join(name);
    path == home.join(MACOS_SUPPORT_SUFFIX)
        && check_directory(Path::new("/"), 0, 0o022)
        && check_directory(users, 0, 0o022)
        && check_directory(&home, uid, 0)
}

#[cfg(target_os = "macos")]
fn owned_directory(path: &Path, uid: u32, forbidden_mode: u32) -> bool {
    use std::os::unix::fs::MetadataExt;

    fs::symlink_metadata(path).is_ok_and(|info| {
        info.is_dir() && info.uid() == uid && info.mode() & forbidden_mode == 0
    })
}

#[cfg(not(target_os = "macos"))]
fn production_support_path(_path: &Path, _usage: HookUse) -> bool {
    false
}

#[cfg(unix)]
fn private_directory(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let info = fs::symlink_metadata(path)?;
    if !info.is_dir() || info.uid() != unsafe { libc::geteuid() }
        || info.mode() & 0o7777 != 0o700
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

#[cfg(unix)]
fn executable_identity(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || info.uid() != unsafe { libc::geteuid() } || info.nlink() != 1
        || info.mode() & 0o7777 != 0o500
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

fn read_private(directory: &File, generation: &Metadata, support: &Path, name: &str, maximum: usize) -> io::Result<Vec<u8>> {
    let parent = directory.metadata()?;
    if !same_file(&parent, generation) || !same_file(&parent, &fs::symlink_metadata(support)?) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let file = open_private(directory, support, name)?;
    let before = file.metadata()?;
    if !secure_file(&before) || before.len() > maximum as u64 || before.len() == 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let mut bytes = Vec::with_capacity(before.len() as usize);
    (&file).take(maximum as u64 + 1).read_to_end(&mut bytes)?;

    let after = file.metadata()?;
    let visible = fs::symlink_metadata(support.join(name))?;
    if bytes.len() != before.len() as usize || !same_file(&before, &after)
        || !same_file(&before, &visible) || !same_file(&parent, &fs::symlink_metadata(support)?)
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

#[cfg(unix)]
fn open_support(support: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(support)
}

#[cfg(unix)]
fn open_private(directory: &File, _support: &Path, name: &str) -> io::Result<File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};

    let name = CString::new(name)?;
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;
    // One basename beneath the authenticated directory, never cwd-relative.
    let descriptor = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(descriptor) })
}

#[cfg(unix)]
fn same_file(left: &Metadata, right: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
        && left.mode() == right.mode() && left.uid() == right.uid()
        && left.nlink() == right.nlink() && left.size() == right.size()
        && left.mtime() == right.mtime() && left.mtime_nsec() == right.mtime_nsec()
        && left.ctime() == right.ctime() && left.ctime_nsec() == right.ctime_nsec()
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use crate::project::tests::Fixture;
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

    #[test]
    fn only_hooks_can_skip_the_authoritative_lookup_for_standard_support() {
        let home = Path::new("/Users/fixture");
        let support = home.join(MACOS_SUPPORT_SUFFIX);
        let expected = [(Path::new("/"), 0, 0o022), (Path::new("/Users"), 0, 0o022), (home, 501, 0)];
        let checks = std::cell::Cell::new(0);
        assert!(production_support_path_with(&support, HookUse::GrokBuildState, 501, |path, uid, mask| {
            assert_eq!((path, uid, mask), expected[checks.get()]);
            checks.set(checks.get() + 1);
            true
        }, || panic!("standard Hook path must not look up the user directory")));
        assert_eq!(checks.get(), expected.len());
        assert!(!production_support_path_with(&support, HookUse::Verify, 501,
            |_, _, _| panic!("verification must use the account lookup"),
            || Some(PathBuf::from("/nonstandard/other")),
        ));
        assert!(production_support_path_with(&support, HookUse::Verify, 501,
            |_, _, _| panic!("verification must use the account lookup"),
            || Some(home.to_owned()),
        ));
        assert!(!production_support_path_with(&support, HookUse::Claude, 501,
            |path, _, _| path != Path::new("/Users"), || None,
        ));
        let custom_home = Path::new("/nonstandard/home");
        assert!(production_support_path_with(&custom_home.join(MACOS_SUPPORT_SUFFIX), HookUse::GrokBuildWake, 501,
            |_, _, _| panic!("lookalike layout cannot use the fast path"), || Some(custom_home.to_owned()),
        ));
    }

    #[test]
    fn directory_metadata_rejects_aliases_wrong_owners_and_writable_ancestors() {
        let fixture = Fixture::new();
        let directory = fixture.directory("account");
        let alias = fixture.root.join("alias");
        symlink(&directory, &alias).unwrap();
        let uid = fs::symlink_metadata(&directory).unwrap().uid();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(owned_directory(&directory, uid, 0o022));
        assert!(!owned_directory(&alias, uid, 0));
        assert!(!owned_directory(&directory, uid.wrapping_add(1), 0));
        for mode in [0o775, 0o757] {
            fs::set_permissions(&directory, fs::Permissions::from_mode(mode)).unwrap();
            assert!(!owned_directory(&directory, uid, 0o022));
        }
    }

    #[test]
    fn search_roots_skip_missing_directories_and_reject_symlinks() {
        let fixture = Fixture::new();
        let support = fixture.directory("support");
        fs::set_permissions(&support, fs::Permissions::from_mode(0o700)).unwrap();
        let existing = fixture.directory("existing-repo");
        let missing = fixture.root.join("removed-repo");
        let roots_path = support.join("native-hook-roots.json");
        fs::write(
            &roots_path,
            serde_json::json!({
                "schema_version": 1,
                "project_search_roots": [existing, missing],
            })
            .to_string(),
        )
        .unwrap();
        fs::set_permissions(&roots_path, fs::Permissions::from_mode(0o600)).unwrap();

        let dir = open_support(&support).unwrap();
        let generation = dir.metadata().unwrap();
        assert_eq!(read_search_roots(&dir, &generation, &support).unwrap(), vec![existing.clone()]);

        // Symlinks (including intermediate/dangling) and non-normalized missing paths remain fail-closed.
        let alias = fixture.root.join("alias-repo");
        symlink(&existing, &alias).unwrap();
        let dangling = fixture.root.join("dangling-repo");
        symlink(fixture.root.join("nonexistent-target"), &dangling).unwrap();
        let base = fixture.root.to_str().unwrap();
        for bad in [
            alias.to_str().unwrap().to_string(),
            alias.join("missing-child").to_str().unwrap().to_string(),
            dangling.join("missing-child").to_str().unwrap().to_string(),
            format!("{base}//missing-child"),
            format!("{base}/./missing-child"),
            format!("{base}/missing-child/"),
        ] {
            fs::write(
                &roots_path,
                serde_json::json!({
                    "schema_version": 1,
                    "project_search_roots": [bad],
                })
                .to_string(),
            )
            .unwrap();
            fs::set_permissions(&roots_path, fs::Permissions::from_mode(0o600)).unwrap();
            assert!(read_search_roots(&dir, &generation, &support).is_err(), "expected rejection for {bad}");
        }
    }
}

#[cfg(unix)]
fn secure_file(meta: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.nlink() == 1
        && matches!(meta.mode() & 0o7777, 0o600 | 0o400)
}

// This branch permits only the isolated Windows fixture. Installed Windows Hook authorization
// requires native ownership/ACL and client evidence in the separate host acceptance stage.
#[cfg(windows)]
fn private_directory(path: &Path) -> io::Result<()> {
    let info = fs::symlink_metadata(path)?;
    if info.is_dir() && !is_reparse(&info) { Ok(()) } else { Err(io::ErrorKind::PermissionDenied.into()) }
}

#[cfg(windows)]
fn executable_identity(path: &Path) -> io::Result<()> {
    if secure_file(&fs::symlink_metadata(path)?) { Ok(()) } else { Err(io::ErrorKind::PermissionDenied.into()) }
}

#[cfg(windows)]
fn open_support(support: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).custom_flags(0x02200000).open(support)
}

#[cfg(windows)]
fn open_private(_directory: &File, support: &Path, name: &str) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).custom_flags(0x00200000).open(support.join(name))
}

#[cfg(windows)]
fn is_reparse(meta: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}

#[cfg(windows)]
fn secure_file(meta: &Metadata) -> bool {
    meta.is_file() && !is_reparse(meta)
}

#[cfg(windows)]
fn same_file(left: &Metadata, right: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    !is_reparse(left) && !is_reparse(right)
        && left.creation_time() == right.creation_time()
        && left.last_write_time() == right.last_write_time()
        && left.file_attributes() == right.file_attributes()
        && left.file_size() == right.file_size()
}
