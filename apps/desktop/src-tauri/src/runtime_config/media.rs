use super::*;

pub(super) fn import_break_video_from(
    source: &Path,
    config_path: &Path,
    media_dir: &Path,
    expected_owner: Option<u32>,
) -> Result<(), String> {
    let break_path = break_config_path_for(config_path);
    prepare_private_write_locations(&break_path, media_dir, expected_owner)?;
    let (target_path, mut settings, revision) = break_settings_for_update(config_path, expected_owner)?;
    let previous_file_name = settings.break_config.video_file.clone();
    let imported_file_name = copy_private_media_atomically(source, media_dir, expected_owner)?;
    settings.break_config.video_file = Some(imported_file_name.clone());

    if let Err(error) =
        write_runtime_config_atomically(&target_path, &settings, revision.as_ref(), expected_owner)
    {
        let imported_path = media_dir.join(imported_file_name);
        let _ = fs::remove_file(imported_path);
        return Err(error);
    }
    cleanup_previous_managed_video(
        previous_file_name.as_deref(),
        Some(&imported_file_name),
        &target_path,
        media_dir,
        expected_owner,
    );
    Ok(())
}

pub(super) fn use_bundled_break_video_from(
    config_path: &Path,
    media_dir: &Path,
    expected_owner: Option<u32>,
) -> Result<(), String> {
    let break_path = break_config_path_for(config_path);
    prepare_private_write_locations(&break_path, media_dir, expected_owner)?;
    let (target_path, mut settings, revision) = break_settings_for_update(config_path, expected_owner)?;
    let previous_file_name = settings.break_config.video_file.clone();
    if revision.is_none() && previous_file_name.is_none() {
        return Ok(());
    }
    settings.break_config.video_file = None;
    write_runtime_config_atomically(&target_path, &settings, revision.as_ref(), expected_owner)?;
    cleanup_previous_managed_video(
        previous_file_name.as_deref(),
        None,
        &target_path,
        media_dir,
        expected_owner,
    );
    Ok(())
}

pub(super) fn cleanup_previous_managed_video(
    previous_file_name: Option<&str>,
    committed_file_name: Option<&str>,
    break_path: &Path,
    media_dir: &Path,
    expected_owner: Option<u32>,
) {
    let Some(previous_file_name) = previous_file_name else {
        return;
    };
    if Some(previous_file_name) == committed_file_name
        || !is_managed_private_media_file_name(previous_file_name)
        || !private_media_directory_is_safe(media_dir, expected_owner)
    {
        return;
    }
    let Ok(Some(content)) = read_private_config(break_path, expected_owner) else {
        return;
    };
    let Ok(current) = parse_break_settings(&content) else {
        return;
    };
    if current.video_file.as_deref() != committed_file_name {
        return;
    }

    let previous_path = media_dir.join(previous_file_name);
    let Ok(metadata) = fs::symlink_metadata(&previous_path) else {
        return;
    };
    if !private_imported_media_file_is_safe(&metadata, expected_owner) {
        return;
    }
    let _ = fs::remove_file(previous_path);
    sync_directory(media_dir);
}


pub(super) fn copy_private_media_atomically(
    source: &Path,
    media_dir: &Path,
    expected_owner: Option<u32>,
) -> Result<String, String> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|value| matches!(value.as_str(), "m4v" | "mov" | "mp4" | "webm"))
        .ok_or_else(|| "请选择 MOV、MP4、M4V 或 WebM 视频".to_string())?;

    let before = fs::symlink_metadata(source).map_err(|_| "无法读取所选视频".to_string())?;
    if !private_media_file_is_safe(&before, expected_owner) {
        return Err("所选视频必须是当前用户拥有的普通单一文件，且小于 4GB".to_string());
    }
    let mut input = File::open(source).map_err(|_| "无法打开所选视频".to_string())?;
    let opened = input
        .metadata()
        .map_err(|_| "无法验证所选视频".to_string())?;
    if !private_media_file_is_safe(&opened, expected_owner)
        || !same_file_snapshot(&before, &opened)
    {
        return Err("所选视频在打开前发生变化".to_string());
    }

    let unique = unique_file_suffix();
    let final_file_name = format!("custom-break-video-{unique}.{extension}");
    if !is_private_media_file_name(&final_file_name) {
        return Err("无法生成安全的私有视频文件名".to_string());
    }
    let final_path = media_dir.join(&final_file_name);
    if fs::symlink_metadata(&final_path).is_ok() {
        return Err("私有视频目标冲突，请重试".to_string());
    }

    let temp_path = media_dir.join(format!(".break-video-import-{unique}.tmp"));
    let mut pending = PendingPrivateFile::new(temp_path.clone());
    let mut output = open_new_private_file(&temp_path)?;
    let copied = std::io::copy(
        &mut Read::by_ref(&mut input).take(PRIVATE_MEDIA_MAX_BYTES + 1),
        &mut output,
    )
    .map_err(|_| "复制所选视频失败，原视频未修改".to_string())?;
    if copied == 0 || copied > PRIVATE_MEDIA_MAX_BYTES || copied != opened.len() {
        return Err("所选视频大小在复制时发生变化".to_string());
    }
    output
        .sync_all()
        .map_err(|_| "无法安全保存所选视频".to_string())?;
    let after = input
        .metadata()
        .map_err(|_| "无法再次验证所选视频".to_string())?;
    if !same_file_snapshot(&opened, &after) {
        return Err("所选视频在复制时发生变化".to_string());
    }
    drop(output);

    fs::rename(&temp_path, &final_path)
        .map_err(|_| "无法原子保存私有视频，原配置未修改".to_string())?;
    pending.commit();
    let final_metadata =
        fs::symlink_metadata(&final_path).map_err(|_| "无法验证已导入的视频".to_string())?;
    if !private_imported_media_file_is_safe(&final_metadata, expected_owner) {
        let _ = fs::remove_file(&final_path);
        return Err("已导入视频的权限验证失败，原配置未修改".to_string());
    }
    sync_directory(media_dir);
    Ok(final_file_name)
}


pub(super) fn is_private_media_file_name(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 128
        || value.trim() != value
        || value.starts_with('.')
        || value
            .chars()
            .any(|character| matches!(character, '/' | '\\' | '\0' | '\r' | '\n' | '\t'))
    {
        return false;
    }
    let Some((stem, extension)) = value.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && matches!(
            extension.to_ascii_lowercase().as_str(),
            "m4v" | "mov" | "mp4" | "webm"
        )
}

pub(super) fn is_managed_private_media_file_name(value: &str) -> bool {
    value.starts_with("custom-break-video-") && is_private_media_file_name(value)
}

pub(super) fn private_media_directory_is_safe(path: &Path, expected_owner: Option<u32>) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    private_media_directory_metadata_is_safe(&metadata, expected_owner)
}

pub(super) fn private_media_directory_metadata_is_safe(
    metadata: &fs::Metadata,
    expected_owner: Option<u32>,
) -> bool {
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return false;
    }

    #[cfg(unix)]
    {
        expected_owner == Some(metadata.uid()) && metadata.mode() & 0o077 == 0
    }

    #[cfg(not(unix))]
    {
        let _ = expected_owner;
        true
    }
}

pub(super) fn private_media_file_is_safe(metadata: &fs::Metadata, expected_owner: Option<u32>) -> bool {
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() == 0
        || metadata.len() > PRIVATE_MEDIA_MAX_BYTES
    {
        return false;
    }

    #[cfg(unix)]
    {
        expected_owner == Some(metadata.uid()) && metadata.nlink() == 1
    }

    #[cfg(not(unix))]
    {
        let _ = expected_owner;
        true
    }
}

pub(super) fn private_imported_media_file_is_safe(
    metadata: &fs::Metadata,
    expected_owner: Option<u32>,
) -> bool {
    if !private_media_file_is_safe(metadata, expected_owner) {
        return false;
    }

    #[cfg(unix)]
    {
        metadata.mode() & 0o777 == 0o600
    }

    #[cfg(not(unix))]
    {
        true
    }
}

