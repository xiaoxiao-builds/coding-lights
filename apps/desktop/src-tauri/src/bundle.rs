//! Bundled runtime integrity checks, access-token lifecycle (for local hooks, `connect`, and
//! hardware lamps — NEVER exposed to desktop WebViews), and isolated `database-reader` resolution.

use crate::runtime_config;
use std::{
    env, fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

const DAEMON_ACCESS_TOKEN_FILE: &str = "daemon-access-token";
const DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES: u64 = 130;

pub(crate) fn daemon_port(official: bool) -> u16 {
    if !official {
        if let Some(raw) = env::var_os("CODING_LIGHT_DAEMON_PORT") {
            if let Ok(port) = raw.to_string_lossy().trim().parse::<u16>() {
                if port > 0 {
                    return port;
                }
            }
        }
    }
    if official {
        8765
    } else {
        18765
    }
}

pub(crate) fn daemon_access_token_path() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("CODING_LIGHT_ACCESS_TOKEN_FILE") {
        if !path.is_empty() {
            return Ok(PathBuf::from(path));
        }
    }
    #[cfg(windows)]
    let support = windows_support_dir(env::var_os("LOCALAPPDATA"), env::var_os("APPDATA"))?;
    #[cfg(not(windows))]
    let support = runtime_config::fixed_private_support_dir()?;
    Ok(support.join(DAEMON_ACCESS_TOKEN_FILE))
}

#[cfg(any(windows, test))]
pub(crate) fn windows_support_dir(
    local: Option<std::ffi::OsString>,
    roaming: Option<std::ffi::OsString>,
) -> Result<PathBuf, String> {
    let root = local
        .filter(|value| !value.is_empty())
        .or(roaming)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "Windows app data directory is unavailable".to_string())?;
    Ok(root.join(runtime_config::DEFAULT_APP_SUPPORT_DIR_NAME))
}

/// Verifies a bundled `Contents/Resources/runtime` directory contains a valid
/// `native-helper.sha256` binding and `coding-lights-native-helper` binary.
/// Note: Does NOT require a bundled Node runtime (`bin/node` is retired).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn validate_bundled_runtime_dir(
    runtime_root: &Path,
) -> Result<(PathBuf, String), String> {
    if !runtime_root.is_absolute() || !runtime_root.is_dir() {
        return Err("bundled application runtime is missing".into());
    }
    let binding = runtime_root.join("config/native-helper.sha256");
    if binding.canonicalize().ok().as_ref() != Some(&binding)
        || !binding
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == 65)
    {
        return Err("bundled native helper binding is invalid".into());
    }
    let digest = fs::read_to_string(binding)
        .map_err(|_| "bundled native helper binding is unreadable")?;
    let digest = digest
        .strip_suffix('\n')
        .ok_or("bundled native helper binding is invalid")?;
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("bundled native helper digest is invalid".into());
    }
    let helper = runtime_root.join("native-helper/coding-lights-native-helper");
    if !helper.is_file() {
        return Err("bundled native helper is missing".into());
    }
    Ok((helper, digest.to_owned()))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn validate_backend_env_and_paths(
    support: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let token = daemon_access_token_path()?;
    let config = env::var_os("CODING_LIGHT_RUNTIME_CONFIG_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| support.join(runtime_config::RUNTIME_CONFIG_FILE));
    if !config.is_absolute()
        || config
            .components()
            .any(|component| matches!(component, Component::CurDir | Component::ParentDir))
        || token != support.join(DAEMON_ACCESS_TOKEN_FILE)
        || env::var_os("CODING_LIGHT_ACCESS_TOKEN").is_some_and(|value| !value.is_empty())
    {
        return Err("backend runtime environment configuration is unsafe".into());
    }
    validate_existing_token_file_if_present(&token)?;
    Ok((token, config))
}

#[cfg(unix)]
fn is_safe_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.nlink() != 1 {
        return false;
    }
    let mode = meta.mode();
    if (mode & 0o100) == 0 || (mode & 0o022) != 0 {
        return false;
    }
    let uid = unsafe { libc::geteuid() };
    if meta.uid() != uid && meta.uid() != 0 {
        return false;
    }
    path.canonicalize().ok().as_deref() == Some(path)
}

#[cfg(not(unix))]
fn is_safe_executable_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file())
}

/// Locates the isolated `database-reader` binary (zero-state SQLite reader).
/// Searches: explicit env override (dev only) -> bundled `Resources/runtime/database-reader`
/// -> sibling executable in Cargo target directory.
pub(crate) fn resolve_database_reader_binary(official: bool) -> Option<PathBuf> {
    let bin_name = if cfg!(windows) {
        "database-reader.exe"
    } else {
        "database-reader"
    };
    if !official {
        if let Some(explicit) =
            env::var_os("CODING_LIGHT_DATABASE_READER_BIN").filter(|v| !v.is_empty())
        {
            let p = PathBuf::from(explicit);
            if let Ok(canonical) = p.canonicalize() {
                if is_safe_executable_file(&canonical) {
                    return Some(canonical);
                }
            }
        }
    }
    if let Ok(raw_exe) = env::current_exe() {
        let exe = raw_exe.canonicalize().unwrap_or(raw_exe);
        // 1. Inside macOS `.app/Contents/MacOS/<exe>` -> ONLY `../Resources/runtime/database-reader`
        if let Some(macos_dir) = exe.parent().filter(|p| p.ends_with("Contents/MacOS")) {
            let bundled = macos_dir
                .parent()?
                .join("Resources/runtime")
                .join(bin_name);
            return is_safe_executable_file(&bundled).then_some(bundled);
        }
        // 2. Sibling binary next to executable (Windows bundle or Cargo target/debug|release)
        if let Some(dir) = exe.parent() {
            let sibling = dir.join(bin_name);
            if is_safe_executable_file(&sibling) {
                return Some(sibling);
            }
            // Cargo integration tests live in `target/debug/deps/<test>`
            if !official {
                if let Some(parent_dir) = dir.parent() {
                    let parent_sibling = parent_dir.join(bin_name);
                    if is_safe_executable_file(&parent_sibling) {
                        return Some(parent_sibling);
                    }
                }
            }
        }
    }
    None
}

fn valid_daemon_access_token(token: &str) -> bool {
    (43..=128).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn normalize_daemon_access_token(raw: &str) -> Result<String, String> {
    let token = raw
        .strip_suffix("\r\n")
        .or_else(|| raw.strip_suffix('\n'))
        .unwrap_or(raw);
    if !valid_daemon_access_token(token) {
        return Err("Daemon access token is invalid".to_string());
    }
    Ok(token.to_string())
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TokenFileIdentity {
    device: u64,
    inode: u64,
    size: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
    mode: u32,
    owner: u32,
    links: u64,
}

#[cfg(unix)]
fn token_file_identity(metadata: &fs::Metadata) -> Result<TokenFileIdentity, String> {
    use std::os::unix::fs::MetadataExt;
    let uid = unsafe { libc::geteuid() };
    if !metadata.file_type().is_file()
        || metadata.len() > DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES
        || metadata.nlink() != 1
    {
        return Err("Daemon access token must be a small single-link regular file".to_string());
    }
    if metadata.uid() != uid {
        return Err("Daemon access token must be owned by the current user".to_string());
    }
    if metadata.mode() & 0o7777 != 0o600 {
        return Err("Daemon access token permissions must be 0600".to_string());
    }
    Ok(TokenFileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
        size: metadata.size(),
        mtime: metadata.mtime(),
        mtime_nsec: metadata.mtime_nsec(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
        mode: metadata.mode(),
        owner: metadata.uid(),
        links: metadata.nlink(),
    })
}

pub(crate) fn read_daemon_access_token_file(path: &Path) -> Result<String, String> {
    let before_meta =
        fs::symlink_metadata(path).map_err(|_| "Daemon access token is unavailable".to_string())?;
    if before_meta.file_type().is_symlink() {
        return Err("Daemon access token path must not be a symbolic link".to_string());
    }
    #[cfg(unix)]
    let before_id = token_file_identity(&before_meta)?;

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options
        .open(path)
        .map_err(|_| "Daemon access token is unavailable".to_string())?;
    #[cfg(unix)]
    {
        let fd_meta = file
            .metadata()
            .map_err(|_| "Daemon access token metadata is unavailable".to_string())?;
        if token_file_identity(&fd_meta)? != before_id {
            return Err("Daemon access token changed before it could be read".to_string());
        }
    }

    let mut bytes = Vec::with_capacity(DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES as usize + 1);
    (&mut file)
        .take(DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Daemon access token is unavailable".to_string())?;
    if bytes.len() as u64 > DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES {
        return Err("Daemon access token file exceeds 130 bytes".to_string());
    }

    #[cfg(unix)]
    {
        let after_meta = fs::symlink_metadata(path)
            .map_err(|_| "Daemon access token changed while reading".to_string())?;
        if after_meta.file_type().is_symlink() || token_file_identity(&after_meta)? != before_id {
            return Err("Daemon access token changed while it was being read".to_string());
        }
    }
    let raw = String::from_utf8(bytes).map_err(|_| "Daemon access token is invalid".to_string())?;
    normalize_daemon_access_token(&raw)
}

pub(crate) fn validate_existing_token_file_if_present(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Daemon access token metadata is unavailable".to_string()),
        Ok(_) => read_daemon_access_token_file(path).map(|_| ()),
    }
}

/// Reads an existing valid `0600` token or atomically creates a fresh 64-hex random token
/// for loopback hook / `connect` / hardware clients. Never exposed to WebViews.
pub(crate) fn ensure_access_token_file(path: &Path) -> Result<String, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => read_daemon_access_token_file(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|_| "Failed to create support directory for access token".to_string())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
                }
            }
            let mut raw_bytes = [0u8; 32];
            getrandom::getrandom(&mut raw_bytes)
                .map_err(|_| "System CSPRNG unavailable".to_string())?;
            let mut token = String::with_capacity(64);
            for b in raw_bytes {
                use std::fmt::Write as _;
                let _ = write!(&mut token, "{b:02x}");
            }
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(path) {
                Ok(mut f) => {
                    writeln!(f, "{token}")
                        .map_err(|_| "Failed to write daemon access token".to_string())?;
                    let _ = f.sync_all();
                    Ok(token)
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    read_daemon_access_token_file(path)
                }
                Err(_) => Err("Failed to create daemon access token".to_string()),
            }
        }
        Err(_) => Err("Daemon access token metadata is unavailable".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ensure_access_token_creates_and_reads_valid_0600_token() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cl-bundle-tok-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("daemon-access-token");
        let created = ensure_access_token_file(&path).unwrap();
        assert_eq!(created.len(), 64);
        assert!(valid_daemon_access_token(&created));
        assert_eq!(ensure_access_token_file(&path).unwrap(), created);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_symlink_and_oversized_token_files() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cl-bundle-bad-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("daemon-access-token");
        fs::write(&path, format!("{}\n", "F".repeat(130))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert!(read_daemon_access_token_file(&path).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let real_tok = dir.join("real-token");
            fs::write(&real_tok, format!("{}\n", "a".repeat(64))).unwrap();
            fs::set_permissions(&real_tok, fs::Permissions::from_mode(0o600)).unwrap();
            let link_tok = dir.join("symlink-token");
            symlink(&real_tok, &link_tok).unwrap();
            assert!(
                read_daemon_access_token_file(&link_tok).is_err(),
                "symlinked access token file must be rejected"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_support_dir_rejects_relative_roots() {
        let base = std::env::temp_dir();
        assert_eq!(
            windows_support_dir(Some(base.clone().into()), None).unwrap(),
            base.join(runtime_config::DEFAULT_APP_SUPPORT_DIR_NAME)
        );
        assert!(windows_support_dir(Some("relative".into()), None).is_err());
    }
}
