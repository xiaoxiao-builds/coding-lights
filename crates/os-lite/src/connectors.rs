//! Single-source on-disk connector parsing, private-directory scanning, and fail-closed checks.
use crate::private_files::{
    parse_strict_json, read_private_text_file_status, PrivateReadStatus,
};
use coding_lights_core::connector::{
    is_valid_tool_id, validate_connector_manifest_value, ConnectorManifest, CONNECTOR_INPUT_LIMIT,
    CONNECTOR_LIMIT, CONNECTOR_SUFFIX,
};
use icu_normalizer::ComposingNormalizerBorrowed;
use std::collections::BTreeSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedConnector {
    pub manifest: ConnectorManifest,
    pub raw_bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectorScanReport {
    pub connectors: Vec<VerifiedConnector>,
    /// Total directory entries whose name ends with `.connector.json` (including invalid or
    /// unreadable files), shared with `connect approve` so limit checks match loading.
    pub raw_connector_entry_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectorScanError {
    InvalidSupportPath,
    UnsafeDirectory,
    ReadFailed,
    LimitExceeded,
}

impl ConnectorScanError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidSupportPath => "support path must be an absolute physical path without symlink ancestors",
            Self::UnsafeDirectory => "support or connectors directory has unsafe ownership or permissions",
            Self::ReadFailed => "failed to enumerate connectors directory",
            Self::LimitExceeded => "connector limit exceeded",
        }
    }
}

/// Canonical NFC + Unicode lowercase comparison key so canonically equivalent labels
/// (e.g. precomposed `Éclair` vs `E\u{0301}clair` vs `éclair`) collide consistently.
pub fn normalize_connector_label_key(label: &str) -> String {
    let nfc = ComposingNormalizerBorrowed::new_nfc();
    let composed = nfc.normalize(label);
    let lowered = composed.to_lowercase();
    nfc.normalize(&lowered).into_owned()
}

/// Strictly parses a connector manifest (rejecting BOM, duplicate keys, float/exp `version`,
/// unknown fields, reserved built-in labels, and invalid event mappings).
pub fn parse_connector(text: &str) -> Result<ConnectorManifest, &'static str> {
    let val = parse_strict_json(text, true)?;
    validate_connector_manifest_value(&val)
}

pub fn is_strict_private_dir(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.file_type().is_dir()
            && meta.uid() == unsafe { libc::geteuid() }
            && (meta.mode() & 0o7777) == 0o700
    }
    #[cfg(not(unix))]
    {
        meta.file_type().is_dir()
    }
}

/// Verifies every existing ancestor prefix of `path` is a direct physical directory (no symlinks,
/// including dangling symlink parents above a nonexistent leaf).
fn verify_physical_ancestors(path: &Path) -> Result<(), ConnectorScanError> {
    let mut prefix = std::path::PathBuf::new();
    for component in path.components() {
        use std::path::Component;
        match component {
            Component::Prefix(p) => prefix.push(p.as_os_str()),
            Component::RootDir => prefix.push(component.as_os_str()),
            Component::Normal(part) => {
                prefix.push(part);
                match fs::symlink_metadata(&prefix) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                            return Err(ConnectorScanError::InvalidSupportPath);
                        }
                    }
                    Err(err) if err.kind() == ErrorKind::NotFound => break,
                    Err(_) => return Err(ConnectorScanError::ReadFailed),
                }
            }
            Component::CurDir | Component::ParentDir => {
                return Err(ConnectorScanError::InvalidSupportPath);
            }
        }
    }
    Ok(())
}

/// Strict checked scan of `support/connectors` returning structured scan errors on invalid/relative
/// paths, symlinked ancestors, unsafe permissions, directory read failures, or limit overflow.
/// Missing `support` (under physical ancestors) or missing `support/connectors` returns `Ok` empty.
pub fn scan_verified_custom_connectors_strict(
    support: &Path,
) -> Result<ConnectorScanReport, ConnectorScanError> {
    if !support.is_absolute() {
        return Err(ConnectorScanError::InvalidSupportPath);
    }
    verify_physical_ancestors(support)?;
    match fs::symlink_metadata(support) {
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(ConnectorScanReport {
                connectors: Vec::new(),
                raw_connector_entry_count: 0,
            });
        }
        Err(_) => return Err(ConnectorScanError::ReadFailed),
        Ok(_) => {}
    }
    if !is_strict_private_dir(support) {
        return Err(ConnectorScanError::UnsafeDirectory);
    }
    if fs::canonicalize(support).ok().as_deref() != Some(support) {
        return Err(ConnectorScanError::InvalidSupportPath);
    }
    let connectors_dir = support.join("connectors");
    match fs::symlink_metadata(&connectors_dir) {
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(ConnectorScanReport {
                connectors: Vec::new(),
                raw_connector_entry_count: 0,
            });
        }
        Err(_) => return Err(ConnectorScanError::ReadFailed),
        Ok(_) => {}
    }
    if !is_strict_private_dir(&connectors_dir) {
        return Err(ConnectorScanError::UnsafeDirectory);
    }
    let entries = fs::read_dir(&connectors_dir).map_err(|_| ConnectorScanError::ReadFailed)?;
    let mut ids = Vec::new();
    let mut raw_connector_entry_count = 0usize;
    for entry_res in entries {
        let entry = entry_res.map_err(|_| ConnectorScanError::ReadFailed)?;
        let file_type = entry
            .file_type()
            .map_err(|_| ConnectorScanError::ReadFailed)?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(id) = name_str.strip_suffix(CONNECTOR_SUFFIX) else {
            continue;
        };
        raw_connector_entry_count += 1;
        if raw_connector_entry_count > CONNECTOR_LIMIT {
            return Err(ConnectorScanError::LimitExceeded);
        }
        if !file_type.is_file() {
            continue;
        }
        ids.push(id.to_owned());
    }
    ids.sort();
    let mut seen_labels = BTreeSet::new();
    let mut found = Vec::new();
    for id in ids {
        if !is_valid_tool_id(&id) {
            continue;
        }
        let path = connectors_dir.join(format!("{id}{CONNECTOR_SUFFIX}"));
        let PrivateReadStatus::Read(raw) =
            read_private_text_file_status(&path, CONNECTOR_INPUT_LIMIT)
        else {
            continue;
        };
        let Ok(manifest) = parse_connector(&raw) else {
            continue;
        };
        if manifest.id != id {
            continue;
        }
        let id_key = normalize_connector_label_key(&manifest.id);
        let name_key = normalize_connector_label_key(&manifest.name);
        if seen_labels.contains(&id_key) || seen_labels.contains(&name_key) {
            continue;
        }
        seen_labels.insert(id_key);
        seen_labels.insert(name_key);
        found.push(VerifiedConnector {
            manifest,
            raw_bytes: raw.into_bytes(),
        });
    }
    Ok(ConnectorScanReport {
        connectors: found,
        raw_connector_entry_count,
    })
}

/// Scans `support/connectors` under strict ownership & `0700`/`0600` rules, returning verified
/// connectors in sorted ID order with unified Unicode NFC case-folded label deduplication.
/// Returns an empty list on any scan error (conservative authorization for runtime callers).
pub fn scan_verified_custom_connectors(support: &Path) -> Vec<VerifiedConnector> {
    scan_verified_custom_connectors_strict(support)
        .map(|report| report.connectors)
        .unwrap_or_default()
}

/// Fail-closed check used by uninstall preview/reporting and dev-mode gating: returns `true`
/// whenever `support/connectors` holds any entry, has unsafe permissions, or cannot be verified empty.
pub fn has_any_custom_connector_entries(support: &Path) -> bool {
    let connectors_dir = support.join("connectors");
    let meta = match fs::symlink_metadata(&connectors_dir) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    if !meta.file_type().is_dir() || !is_strict_private_dir(&connectors_dir) {
        return true;
    }
    match fs::read_dir(&connectors_dir) {
        Ok(mut entries) => entries.next().is_some(),
        Err(_) => true,
    }
}
