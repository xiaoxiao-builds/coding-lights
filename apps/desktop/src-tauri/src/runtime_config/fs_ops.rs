use super::*;

#[derive(Debug)]
pub(super) struct FileRevision {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

pub(super) struct PendingPrivateFile {
    path: PathBuf,
    committed: bool,
}

impl PendingPrivateFile {
    pub(super) fn new(path: PathBuf) -> Self {
        Self {
            path,
            committed: false,
        }
    }

    pub(super) fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for PendingPrivateFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}


pub(super) fn prepare_private_write_locations(
    config_path: &Path,
    media_dir: &Path,
    expected_owner: Option<u32>,
) -> Result<(), String> {
    let support_dir = media_dir
        .parent()
        .ok_or_else(|| "私有媒体目录无效".to_string())?;
    prepare_config_directory(config_path, support_dir, expected_owner)?;
    if config_path.parent() != Some(support_dir) {
        prepare_private_directory(support_dir, expected_owner, || {})?;
    }
    prepare_private_directory(media_dir, expected_owner, || {})
}

pub(super) fn prepare_config_directory(config_path: &Path, support_dir: &Path, expected_owner: Option<u32>) -> Result<(), String> {
    let config_parent = config_path
        .parent()
        .ok_or_else(|| "私有配置目录无效".to_string())?;
    if config_parent == support_dir {
        return prepare_private_directory(support_dir, expected_owner, || {});
    }
    let metadata = fs::symlink_metadata(config_parent)
        .map_err(|_| "私有配置所在目录不存在或不可访问".to_string())?;
    if !private_config_parent_is_safe(&metadata, expected_owner) {
        return Err("私有配置所在目录权限不安全".to_string());
    }
    Ok(())
}

pub(super) fn read_private_config_with_revision(
    config_path: &Path,
    expected_owner: Option<u32>,
) -> Result<Option<(String, FileRevision)>, String> {
    let before = match fs::symlink_metadata(config_path) {
        Ok(metadata) => Some(metadata),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err("无法检查现有私有配置".to_string()),
    };
    let content = read_private_config(config_path, expected_owner)?;
    let Some(content) = content else {
        if before.is_some() {
            return Err("私有配置在读取时发生变化".to_string());
        }
        return Ok(None);
    };
    let before = before.ok_or_else(|| "私有配置在读取时发生变化".to_string())?;
    let after =
        fs::symlink_metadata(config_path).map_err(|_| "私有配置在读取后发生变化".to_string())?;
    if !same_file_snapshot(&before, &after) {
        return Err("私有配置在读取时发生变化".to_string());
    }
    Ok(Some((content, file_revision(&after))))
}


pub(super) fn write_runtime_config_atomically(
    config_path: &Path,
    config: &impl Serialize,
    revision: Option<&FileRevision>,
    expected_owner: Option<u32>,
) -> Result<(), String> {
    let mut bytes =
        serde_json::to_vec_pretty(config).map_err(|_| "无法序列化私有配置".to_string())?;
    bytes.push(b'\n');
    if bytes.len() as u64 > RUNTIME_CONFIG_MAX_BYTES {
        return Err("私有配置过大，未做任何修改".to_string());
    }
    let parent = config_path
        .parent()
        .ok_or_else(|| "私有配置目录无效".to_string())?;
    let temp_path = parent.join(format!(".runtime-config-{}.tmp", unique_file_suffix()));
    let mut pending = PendingPrivateFile::new(temp_path.clone());
    let mut output = open_new_private_file(&temp_path)?;
    output
        .write_all(&bytes)
        .and_then(|_| output.sync_all())
        .map_err(|_| "无法安全写入私有配置".to_string())?;
    drop(output);
    let temp_metadata =
        fs::symlink_metadata(&temp_path).map_err(|_| "无法验证私有配置临时文件".to_string())?;
    if !private_config_metadata_is_safe(&temp_metadata, expected_owner)
        || temp_metadata.len() != bytes.len() as u64
    {
        return Err("私有配置临时文件验证失败，旧配置未修改".to_string());
    }

    match revision {
        Some(expected) => {
            let current = fs::symlink_metadata(config_path)
                .map_err(|_| "私有配置在保存前发生变化".to_string())?;
            if !private_config_metadata_is_safe(&current, expected_owner)
                || !file_revision_matches(expected, &current)
            {
                return Err("私有配置在保存前发生变化，未覆盖".to_string());
            }
        }
        None => {
            if fs::symlink_metadata(config_path).is_ok() {
                return Err("私有配置在保存前已出现，未覆盖".to_string());
            }
        }
    }

    if revision.is_some() {
        fs::rename(&temp_path, config_path)
            .map_err(|_| "无法原子更新私有配置，旧配置未修改".to_string())?;
        pending.commit();
    } else {
        fs::hard_link(&temp_path, config_path)
            .map_err(|_| "私有配置已出现或无法安全创建，未覆盖".to_string())?;
        if fs::remove_file(&temp_path).is_err() {
            if fs::symlink_metadata(config_path)
                .map(|target| same_file_identity(&temp_metadata, &target))
                .unwrap_or(false)
            {
                let _ = fs::remove_file(config_path);
            }
            return Err("私有配置临时链接清理失败，已尝试回滚".to_string());
        }
        pending.commit();
    }
    sync_directory(parent);
    Ok(())
}

pub(super) fn open_new_private_file(path: &Path) -> Result<File, String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    options
        .open(path)
        .map_err(|_| "无法创建私有临时文件".to_string())
}

pub(super) fn unique_file_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!("{}-{nanos}", std::process::id())
}

pub(super) fn sync_directory(path: &Path) {
    if let Ok(directory) = File::open(path) {
        let _ = directory.sync_all();
    }
}

pub(super) fn file_revision(metadata: &fs::Metadata) -> FileRevision {
    FileRevision {
        len: metadata.len(),
        modified: metadata.modified().ok(),
        #[cfg(unix)]
        device: metadata.dev(),
        #[cfg(unix)]
        inode: metadata.ino(),
    }
}

pub(super) fn file_revision_matches(revision: &FileRevision, metadata: &fs::Metadata) -> bool {
    revision.len == metadata.len() && revision.modified == metadata.modified().ok() && {
        #[cfg(unix)]
        {
            revision.device == metadata.dev() && revision.inode == metadata.ino()
        }
        #[cfg(not(unix))]
        {
            true
        }
    }
}

pub(super) fn same_file_snapshot(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    same_file_identity(left, right)
        && left.len() == right.len()
        && left.modified().ok() == right.modified().ok()
}


#[cfg(target_os = "macos")]
pub(super) fn is_lexically_normalized_macos_root(p: &Path) -> bool {
    let Some(s) = p.to_str() else { return false };
    if !s.starts_with('/')
        || s == "/"
        || s.ends_with('/')
        || s.len() > 4096
        || s.contains(':')
        || s.contains("//")
        || s.chars().any(char::is_control)
    {
        return false;
    }
    !s[1..].split('/').any(|segment| segment == "." || segment == "..")
}

#[cfg(target_os = "macos")]
pub(super) fn verify_physical_root_ancestors(p: &Path) -> Result<(), String> {
    let mut cursor = p.parent();
    while let Some(ancestor) = cursor {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if meta.file_type().is_symlink()
                    || !meta.is_dir()
                    || ancestor.canonicalize().ok().as_deref() != Some(ancestor)
                {
                    return Err("invalid managed project roots".into());
                }
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                cursor = ancestor.parent();
            }
            Err(_) => return Err("invalid managed project roots".into()),
        }
    }
    Err("invalid managed project roots".into())
}

#[cfg(target_os = "macos")]
pub(crate) fn installed_search_roots(support: &Path) -> Result<std::ffi::OsString, String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Roots { schema_version: u8, project_search_roots: Vec<PathBuf> }
    let raw = read_private_config(&support.join("native-hook-roots.json"), private_owner_id()?)?
        .ok_or("managed project roots are unavailable")?;
    let roots: Roots = serde_json::from_str(&raw).map_err(|_| "invalid managed project roots")?;
    let paths = roots.project_search_roots;
    if roots.schema_version != 1 || paths.is_empty() || paths.len() > 32 {
        return Err("invalid managed project roots".into());
    }
    let mut seen = std::collections::HashSet::with_capacity(paths.len());
    let mut available = Vec::with_capacity(paths.len());
    for p in paths {
        if !is_lexically_normalized_macos_root(&p) || !seen.insert(p.clone()) {
            return Err("invalid managed project roots".into());
        }
        match fs::symlink_metadata(&p) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !meta.is_dir() || p.canonicalize().as_ref().ok() != Some(&p) {
                    return Err("invalid managed project roots".into());
                }
                available.push(p);
            }
            // A moved, renamed, or unmounted project folder must not block startup for other tools,
            // provided every existing ancestor is a real physical directory (never a symlink).
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                verify_physical_root_ancestors(&p)?;
                continue;
            }
            Err(_) => return Err("invalid managed project roots".into()),
        }
    }
    std::env::join_paths(available).map_err(|_| "invalid managed project roots".into())
}

pub(super) fn read_private_config(path: &Path, expected_owner: Option<u32>) -> Result<Option<String>, String> {
    let before = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("runtime config metadata is unavailable".to_string()),
    };
    if !private_config_metadata_is_safe(&before, expected_owner) {
        return Err("runtime config permissions are unsafe".to_string());
    }

    let mut file =
        File::open(path).map_err(|_| "runtime config could not be opened".to_string())?;
    let opened = file
        .metadata()
        .map_err(|_| "runtime config descriptor metadata is unavailable".to_string())?;
    if !private_config_metadata_is_safe(&opened, expected_owner)
        || !same_file_identity(&before, &opened)
    {
        return Err("runtime config changed before it was opened".to_string());
    }

    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(RUNTIME_CONFIG_MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "runtime config could not be read".to_string())?;
    if bytes.len() as u64 > RUNTIME_CONFIG_MAX_BYTES {
        return Err("runtime config is too large".to_string());
    }
    let after = file
        .metadata()
        .map_err(|_| "runtime config descriptor changed".to_string())?;
    if !private_config_metadata_is_safe(&after, expected_owner)
        || !same_file_identity(&opened, &after)
        || opened.len() != after.len()
    {
        return Err("runtime config changed while it was read".to_string());
    }
    let live = fs::symlink_metadata(path)
        .map_err(|_| "runtime config path changed while it was read".to_string())?;
    if !private_config_metadata_is_safe(&live, expected_owner) || !same_file_snapshot(&after, &live)
    {
        return Err("runtime config path changed while it was read".to_string());
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| "runtime config must be UTF-8".to_string())
}

pub(super) fn private_config_metadata_is_safe(metadata: &fs::Metadata, expected_owner: Option<u32>) -> bool {
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > RUNTIME_CONFIG_MAX_BYTES
    {
        return false;
    }

    #[cfg(unix)]
    {
        expected_owner == Some(metadata.uid())
            && metadata.nlink() == 1
            && metadata.mode() & 0o077 == 0
    }

    #[cfg(not(unix))]
    {
        let _ = expected_owner;
        true
    }
}

pub(super) fn private_config_parent_is_safe(metadata: &fs::Metadata, expected_owner: Option<u32>) -> bool {
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return false;
    }

    #[cfg(unix)]
    {
        expected_owner == Some(metadata.uid()) && metadata.mode() & 0o022 == 0
    }

    #[cfg(not(unix))]
    {
        let _ = expected_owner;
        true
    }
}


#[cfg(unix)]
pub(super) fn same_file_identity(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    left.dev() == right.dev() && left.ino() == right.ino()
}

#[cfg(not(unix))]
pub(super) fn same_file_identity(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    left.len() == right.len()
}

#[cfg(unix)]
pub(super) fn private_owner_id() -> Result<Option<u32>, String> {
    let home = std::env::var_os("HOME").ok_or_else(|| "HOME is not available".to_string())?;
    let metadata = fs::symlink_metadata(PathBuf::from(home))
        .map_err(|_| "HOME metadata is unavailable".to_string())?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("HOME must be a direct directory".to_string());
    }
    Ok(Some(metadata.uid()))
}

#[cfg(not(unix))]
pub(super) fn private_owner_id() -> Result<Option<u32>, String> {
    Ok(None)
}

