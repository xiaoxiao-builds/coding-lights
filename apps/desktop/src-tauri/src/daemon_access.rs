use super::runtime_config;
#[cfg(windows)]
use super::{get_file_information_by_handle, WindowsByHandleFileInformation};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const DAEMON_ACCESS_TOKEN_FILE: &str = "daemon-access-token";
const DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES: u64 = 130;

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

pub(super) fn daemon_access_token_path() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("CODING_LIGHT_ACCESS_TOKEN_FILE") {
        if !path.is_empty() {
            return Ok(PathBuf::from(path));
        }
    }

    #[cfg(windows)]
    let support = windows_support_dir(std::env::var_os("LOCALAPPDATA"), std::env::var_os("APPDATA"))?;
    #[cfg(not(windows))]
    let support = runtime_config::fixed_private_support_dir()?;
    Ok(support.join(DAEMON_ACCESS_TOKEN_FILE))
}

#[cfg(any(windows, test))]
fn windows_support_dir(
    local: Option<std::ffi::OsString>,
    roaming: Option<std::ffi::OsString>,
) -> Result<PathBuf, String> {
    let root = local.filter(|value| !value.is_empty()).or(roaming)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| "Windows app data directory is unavailable".to_string())?;
    Ok(root.join(runtime_config::DEFAULT_APP_SUPPORT_DIR_NAME))
}

#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DaemonAccessTokenFileIdentity {
    device: u64,
    inode: u64,
    size: u64,
    modified_seconds: i64,
    modified_nanoseconds: i64,
    changed_seconds: i64,
    changed_nanoseconds: i64,
    mode: u32,
    owner: u32,
    links: u64,
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DaemonAccessTokenFileIdentity {
    volume_serial_number: u32,
    file_index: u64,
    size: u64,
    creation_time: u64,
    last_write_time: u64,
    attributes: u32,
    links: u32,
}

#[cfg(unix)]
fn daemon_access_token_file_identity(
    metadata: &fs::Metadata,
) -> Result<DaemonAccessTokenFileIdentity, String> {
    // SAFETY: geteuid takes no arguments and has no memory contract.
    daemon_access_token_file_identity_for_owner(metadata, unsafe { libc::geteuid() })
}

#[cfg(unix)]
fn daemon_access_token_file_identity_for_owner(
    metadata: &fs::Metadata,
    expected_owner: u32,
) -> Result<DaemonAccessTokenFileIdentity, String> {
    use std::os::unix::fs::MetadataExt;

    if !metadata.file_type().is_file()
        || metadata.len() > DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES
        || metadata.nlink() != 1
    {
        return Err("Daemon access token must be a small single-link regular file".to_string());
    }
    if metadata.uid() != expected_owner {
        return Err("Daemon access token must be owned by the current user".to_string());
    }
    if metadata.mode() & 0o777 != 0o600 {
        return Err("Daemon access token permissions must be 0600".to_string());
    }
    Ok(DaemonAccessTokenFileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
        size: metadata.size(),
        modified_seconds: metadata.mtime(),
        modified_nanoseconds: metadata.mtime_nsec(),
        changed_seconds: metadata.ctime(),
        changed_nanoseconds: metadata.ctime_nsec(),
        mode: metadata.mode(),
        owner: metadata.uid(),
        links: metadata.nlink(),
    })
}

#[cfg(windows)]
fn validate_windows_daemon_access_token_metadata(metadata: &fs::Metadata) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    let attributes = metadata.file_attributes();
    if !metadata.file_type().is_file()
        || attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || metadata.file_size() > DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES
    {
        return Err("Daemon access token must be a small regular file".to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn daemon_access_token_file_identity(
    file: &fs::File,
) -> Result<DaemonAccessTokenFileIdentity, String> {
    use std::mem::MaybeUninit;
    use std::os::windows::io::AsRawHandle;

    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    let mut information = MaybeUninit::<WindowsByHandleFileInformation>::uninit();
    // SAFETY: the handle remains valid for the call and the API initializes
    // the complete output structure on success.
    let status =
        unsafe { get_file_information_by_handle(file.as_raw_handle(), information.as_mut_ptr()) };
    if status == 0 {
        return Err(format!(
            "Daemon access token file identity is unavailable: {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: a nonzero result means the API initialized the output structure.
    let information = unsafe { information.assume_init() };
    let size = ((information.file_size_high as u64) << 32) | information.file_size_low as u64;
    if information.attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || size > DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES
        || information.number_of_links != 1
    {
        return Err("Daemon access token must be a small single-link regular file".to_string());
    }
    Ok(DaemonAccessTokenFileIdentity {
        volume_serial_number: information.volume_serial_number,
        file_index: ((information.file_index_high as u64) << 32)
            | information.file_index_low as u64,
        size,
        creation_time: ((information.creation_time.high as u64) << 32)
            | information.creation_time.low as u64,
        last_write_time: ((information.last_write_time.high as u64) << 32)
            | information.last_write_time.low as u64,
        attributes: information.attributes,
        links: information.number_of_links,
    })
}

pub(super) fn read_daemon_access_token_file(path: &Path) -> Result<String, String> {
    read_daemon_access_token_file_with_hook(path, || {})
}

fn read_daemon_access_token_file_with_hook<F>(path: &Path, after_read: F) -> Result<String, String>
where
    F: FnOnce(),
{
    let path_before_metadata =
        fs::symlink_metadata(path).map_err(|_| "Daemon access token is unavailable".to_string())?;
    if path_before_metadata.file_type().is_symlink() {
        return Err("Daemon access token path must not be a symbolic link".to_string());
    }
    #[cfg(unix)]
    let path_before = daemon_access_token_file_identity(&path_before_metadata)?;
    #[cfg(windows)]
    validate_windows_daemon_access_token_metadata(&path_before_metadata)?;

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(all(
        unix,
        not(any(target_os = "macos", target_os = "linux", target_os = "android"))
    ))]
    {
        return Err("Daemon access token no-follow reads are unavailable".to_string());
    }

    let mut file = options
        .open(path)
        .map_err(|_| "Daemon access token is unavailable".to_string())?;
    #[cfg(unix)]
    let descriptor_before = {
        let identity = daemon_access_token_file_identity(
            &file
                .metadata()
                .map_err(|_| "Daemon access token metadata is unavailable".to_string())?,
        )?;
        if identity != path_before {
            return Err("Daemon access token changed before it could be read".to_string());
        }
        identity
    };
    #[cfg(windows)]
    let descriptor_before = daemon_access_token_file_identity(&file)?;

    let mut bytes = Vec::with_capacity(DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES as usize + 1);
    (&mut file)
        .take(DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Daemon access token is unavailable".to_string())?;
    if bytes.len() as u64 > DAEMON_ACCESS_TOKEN_FILE_MAX_BYTES {
        return Err("Daemon access token file exceeds 130 bytes".to_string());
    }
    after_read();

    #[cfg(unix)]
    let descriptor_after = daemon_access_token_file_identity(
        &file
            .metadata()
            .map_err(|_| "Daemon access token metadata is unavailable".to_string())?,
    )
    .map_err(|_| "Daemon access token changed while it was being read".to_string())?;
    #[cfg(windows)]
    let descriptor_after = daemon_access_token_file_identity(&file)
        .map_err(|_| "Daemon access token changed while it was being read".to_string())?;
    let path_after_metadata =
        fs::symlink_metadata(path).map_err(|_| "Daemon access token is unavailable".to_string())?;
    if path_after_metadata.file_type().is_symlink() {
        return Err("Daemon access token path must not be a symbolic link".to_string());
    }
    #[cfg(unix)]
    let path_after = daemon_access_token_file_identity(&path_after_metadata)
        .map_err(|_| "Daemon access token changed while it was being read".to_string())?;
    #[cfg(windows)]
    let path_after = {
        validate_windows_daemon_access_token_metadata(&path_after_metadata)
            .map_err(|_| "Daemon access token changed while it was being read".to_string())?;
        let path_after_file = options
            .open(path)
            .map_err(|_| "Daemon access token changed while it was being read".to_string())?;
        daemon_access_token_file_identity(&path_after_file)
            .map_err(|_| "Daemon access token changed while it was being read".to_string())?
    };
    if descriptor_before != descriptor_after || descriptor_after != path_after {
        return Err("Daemon access token changed while it was being read".to_string());
    }
    let raw = String::from_utf8(bytes).map_err(|_| "Daemon access token is invalid".to_string())?;
    normalize_daemon_access_token(&raw)
}

#[tauri::command]
pub(super) fn daemon_access_token() -> Result<String, String> {
    match std::env::var("CODING_LIGHT_ACCESS_TOKEN") {
        Ok(token) if token.is_empty() => {}
        Ok(token) => return normalize_daemon_access_token(&token),
        Err(std::env::VarError::NotPresent) => {}
        Err(std::env::VarError::NotUnicode(_)) => {
            return Err("CODING_LIGHT_ACCESS_TOKEN is invalid".to_string())
        }
    }

    read_daemon_access_token_file(&daemon_access_token_path()?)
}

#[cfg(test)]
mod daemon_access_token_tests {
    #[cfg(unix)]
    use super::daemon_access_token_file_identity_for_owner;
    use super::{
        normalize_daemon_access_token,
        read_daemon_access_token_file, read_daemon_access_token_file_with_hook,
        valid_daemon_access_token,
    };
    use std::fs;
    #[test]
    fn accepts_generated_base64url_tokens_and_one_line_ending() {
        let token = "A".repeat(43);
        assert!(valid_daemon_access_token(&token));
        assert_eq!(
            normalize_daemon_access_token(&format!("{token}\n")).unwrap(),
            token
        );
        assert_eq!(
            normalize_daemon_access_token(&format!("{token}\r\n")).unwrap(),
            token
        );
    }

    #[test]
    fn rejects_weak_or_whitespace_modified_tokens() {
        assert!(!valid_daemon_access_token("weak-token"));
        assert!(normalize_daemon_access_token(&format!(" {} ", "B".repeat(43))).is_err());
        assert!(normalize_daemon_access_token(&format!("{}\n\n", "C".repeat(43))).is_err());
    }

    #[test]
    fn windows_data_dir_uses_roaming_for_empty_local_and_rejects_relative_roots() {
        let base = std::env::temp_dir();
        let resolve = super::windows_support_dir;
        let expected = base.join(super::runtime_config::DEFAULT_APP_SUPPORT_DIR_NAME);
        assert_eq!(resolve(Some(base.clone().into()), Some(base.join("other").into())).unwrap(), expected);
        assert_eq!(resolve(Some("".into()), Some(base.into())).unwrap(), expected);
        assert!(resolve(None, Some("".into())).is_err());
        assert!(resolve(Some("relative".into()), None).is_err());
    }

    fn write_secure_token(path: &std::path::Path, token: &str) {
        use std::io::Write;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        writeln!(options.open(path).unwrap(), "{token}").unwrap();
    }

    #[test]
    fn reads_a_bounded_secure_token_without_rewriting_it() {
        let root = std::env::temp_dir().join(format!(
            "coding-lights-token-read-test-{}",
            std::process::id(),
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir(&root).unwrap();
        let path = root.join("daemon-access-token");
        let token = "D".repeat(43);
        write_secure_token(&path, &token);
        let before = fs::metadata(&path).unwrap();

        assert_eq!(read_daemon_access_token_file(&path).unwrap(), token);
        assert_eq!(read_daemon_access_token_file(&path).unwrap(), token);

        let after = fs::metadata(&path).unwrap();
        assert_eq!(before.modified().unwrap(), after.modified().unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(before.mtime(), after.mtime());
            assert_eq!(before.mtime_nsec(), after.mtime_nsec());
            assert_eq!(before.ctime(), after.ctime());
            assert_eq!(before.ctime_nsec(), after.ctime_nsec());
            assert_eq!(before.mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_unsafe_links_oversize_and_wrong_permissions() {
        let root = std::env::temp_dir().join(format!(
            "coding-lights-token-metadata-test-{}",
            std::process::id(),
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir(&root).unwrap();
        let target = root.join("target");
        let path = root.join("daemon-access-token");
        write_secure_token(&target, &"E".repeat(43));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, &path).unwrap();
            assert!(read_daemon_access_token_file(&path).is_err());
            fs::remove_file(&path).unwrap();
        }
        fs::hard_link(&target, &path).unwrap();
        assert!(read_daemon_access_token_file(&path).is_err());
        fs::remove_file(&path).unwrap();
        fs::remove_file(&target).unwrap();

        write_secure_token(&path, &"F".repeat(130));
        assert!(read_daemon_access_token_file(&path).is_err());
        fs::remove_file(&path).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            write_secure_token(&path, &"G".repeat(43));
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_daemon_access_token_file(&path).is_err());
            assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o644);

            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            let metadata = fs::metadata(&path).unwrap();
            assert!(daemon_access_token_file_identity_for_owner(
                &metadata,
                metadata.uid().wrapping_add(1),
            )
            .is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_a_token_path_replaced_during_descriptor_read() {
        let root = std::env::temp_dir().join(format!(
            "coding-lights-token-race-test-{}",
            std::process::id(),
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir(&root).unwrap();
        let path = root.join("daemon-access-token");
        let replacement = root.join("replacement");
        write_secure_token(&path, &"H".repeat(43));
        write_secure_token(&replacement, &"I".repeat(43));

        let result = read_daemon_access_token_file_with_hook(&path, || {
            fs::rename(&path, root.join("retired")).unwrap();
            fs::rename(&replacement, &path).unwrap();
        });

        assert!(result.unwrap_err().contains("changed"));
        fs::remove_dir_all(root).unwrap();
    }
}
