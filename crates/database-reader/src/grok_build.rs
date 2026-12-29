use crate::sqlite_open::{with_stable_snapshot, SnapshotOpenError};
use coding_lights_core::hosts::is_uuid_lower;
use coding_lights_os_lite::reader_protocol::{
    GrokBuildMetadataRequest, GrokBuildMetadataResponse, GrokBuildPresentationRow,
    GrokBuildViewState,
};
use coding_lights_os_lite::sqlite_snapshot::{sqlite_family_is_bounded, SnapshotLimits};
use coding_lights_os_lite::workspace::nfc;
use rusqlite::{Connection, OptionalExtension};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const MAX_CURRENT_IDS: usize = 32;
const MAX_FAMILY_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const MAX_GROK_SESSION_BYTES: u64 = 512 * 1024 * 1024;
const MAX_HEADER_BYTES: i64 = 64 * 1024;

const SELECT_GROK_VIEW_STATE: &str = "SELECT \
  CASE WHEN json_type(CAST(value AS TEXT), '$.isUnread') IN ('integer', 'true', 'false') \
    THEN json_extract(CAST(value AS TEXT), '$.isUnread') END AS unread, \
  CASE WHEN json_type(CAST(value AS TEXT), '$.isArchived') IN ('integer', 'true', 'false') \
    THEN json_extract(CAST(value AS TEXT), '$.isArchived') END AS archived, \
  CASE WHEN json_type(CAST(value AS TEXT), '$.updatedAtMs') = 'integer' \
    THEN json_extract(CAST(value AS TEXT), '$.updatedAtMs') END AS updated, \
  CASE WHEN json_type(CAST(value AS TEXT), '$.marksAtMs') = 'integer' \
    THEN json_extract(CAST(value AS TEXT), '$.marksAtMs') END AS marks \
FROM ItemTable \
WHERE key = 'agentHost:listingProjection' AND length(CAST(value AS BLOB)) <= ? \
  AND json_valid(CAST(value AS TEXT)) \
  AND NOT EXISTS (SELECT 1 FROM json_each(CAST(value AS TEXT)) \
    WHERE key IN ('isUnread', 'isArchived', 'updatedAtMs', 'marksAtMs') GROUP BY key HAVING count(*) > 1) \
LIMIT 1";

const SELECT_GROK_PRESENTATION: &str = "SELECT \
  CASE WHEN json_type(CAST(value AS TEXT), '$.title') = 'text' \
    THEN json_extract(CAST(value AS TEXT), '$.title') END AS title \
FROM ItemTable \
WHERE key = 'agentHost:listingProjection' AND length(CAST(value AS BLOB)) <= ? \
  AND json_valid(CAST(value AS TEXT)) \
  AND NOT EXISTS (SELECT 1 FROM json_each(CAST(value AS TEXT)) \
    WHERE key = 'title' GROUP BY key HAVING count(*) > 1) \
LIMIT 1";

const SELECT_CURRENT_LEGACY: &str = "SELECT \
  json_extract(headers.value, '$.composerId') AS id, \
  json_extract(headers.value, '$.name') AS title, \
  json_extract(headers.value, '$.subagentInfo.parentComposerId') AS parent, \
  json_extract(headers.value, '$.subagentInfo.subagentTypeName') AS kind \
FROM composerHeaders AS headers WHERE headers.composerId = ? AND length(CAST(headers.value AS BLOB)) <= ? \
  AND json_valid(headers.value) \
  AND NOT EXISTS (SELECT 1 FROM json_each(headers.value) \
    WHERE key IN ('composerId', 'name', 'subagentInfo') GROUP BY key HAVING count(*) > 1) \
  AND NOT EXISTS (SELECT 1 FROM json_each(headers.value, '$.subagentInfo') \
    WHERE key IN ('parentComposerId', 'subagentTypeName', 'forkedFromComposerId') \
    GROUP BY key HAVING count(*) > 1) LIMIT 1";

const SELECT_VIEW_STATE_LEGACY: &str = "SELECT \
  CASE WHEN json_type(headers.value, '$.hasUnreadMessages') IN ('integer', 'true', 'false') \
    THEN json_extract(headers.value, '$.hasUnreadMessages') END AS unread, \
  CASE WHEN json_type(headers.value, '$.lastUpdatedAt') = 'integer' \
    THEN json_extract(headers.value, '$.lastUpdatedAt') END AS updated, \
  CASE WHEN json_type(headers.value, '$.isArchived') IN ('integer', 'true', 'false') \
    THEN json_extract(headers.value, '$.isArchived') END AS archived \
FROM composerHeaders AS headers WHERE headers.composerId = ? AND length(CAST(headers.value AS BLOB)) <= ? \
  AND json_valid(headers.value) \
  AND NOT EXISTS (SELECT 1 FROM json_each(headers.value) \
    WHERE key IN ('hasUnreadMessages', 'lastUpdatedAt', 'isArchived') GROUP BY key HAVING count(*) > 1) \
LIMIT 1";

const SELECT_AGENT_LEGACY: &str = "SELECT CAST(value AS TEXT) AS value FROM ItemTable \
WHERE key = 'cursor/glass.selectedAgent' AND length(CAST(value AS BLOB)) IN (36, 38) LIMIT 1";

fn safe_title(raw: Option<&str>) -> Option<String> {
    let s = raw?;
    let norm = nfc(s).trim().to_owned();
    if norm.is_empty() || norm.chars().any(char::is_control) {
        return None;
    }
    let truncated: String = norm.chars().take(128).collect();
    let trimmed = truncated.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn grok_session_path(home: &Path, id: &str) -> PathBuf {
    home.join(".grok")
        .join("agent-host-daemon")
        .join("sessions")
        .join(id)
        .join("session.sqlite")
}

fn legacy_state_vscdb_path(home: &Path) -> PathBuf {
    home.join("Library")
        .join("Application Support")
        .join("Cursor")
        .join("User")
        .join("globalStorage")
        .join("state.vscdb")
}

/// Checks if a modern `session.sqlite` exists on disk for `id`.
/// CRITICAL: Any file existence (even corrupt, symlink, or oversized) returns `exists = true`
/// so we NEVER downgrade to stale legacy `state.vscdb`!
fn probe_grok_session_path(home: &Path, id: &str) -> (bool, Option<PathBuf>) {
    if !is_uuid_lower(id) {
        return (false, None);
    }
    let db_path = grok_session_path(home, id);
    if !db_path.is_absolute() {
        return (true, None);
    }
    match fs::symlink_metadata(&db_path) {
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            (false, None)
        }
        Err(_) => (true, None),
        Ok(_) => {
            let limits = SnapshotLimits {
                max_family_bytes: Some(MAX_GROK_SESSION_BYTES),
                ..Default::default()
            };
            if sqlite_family_is_bounded(&db_path, limits) {
                (true, Some(db_path))
            } else {
                (true, None)
            }
        }
    }
}

fn has_item_table_schema(conn: &Connection) -> bool {
    let Ok(mut stmt) = conn.prepare("PRAGMA table_info(ItemTable)") else {
        return false;
    };
    let Ok(cols) = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .and_then(|iter| iter.collect::<Result<Vec<_>, _>>())
    else {
        return false;
    };
    cols.len() <= 16 && cols.iter().any(|c| c == "key") && cols.iter().any(|c| c == "value")
}

fn has_composer_header_key(conn: &Connection) -> bool {
    let Ok(mut stmt) = conn.prepare("PRAGMA table_info(composerHeaders)") else {
        return false;
    };
    let Ok(cols) = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(5)?)))
        .and_then(|iter| iter.collect::<Result<Vec<_>, _>>())
    else {
        return false;
    };
    let pk_count = cols.iter().filter(|(_, pk)| *pk > 0).count();
    cols.len() <= 32
        && pk_count == 1
        && cols.iter().any(|(name, pk)| name == "composerId" && *pk == 1)
        && cols.iter().any(|(name, _)| name == "value")
}

fn bool_i64(val: Option<i64>) -> Option<i64> {
    val.filter(|&v| v == 0 || v == 1)
}

/// Inspects Grok Build SQLite metadata with zero `molten.log` reads and strict non-fallback from
/// corrupt modern `session.sqlite` to legacy `state.vscdb`.
pub fn inspect_grok_build_metadata(req: &GrokBuildMetadataRequest) -> GrokBuildMetadataResponse {
    let empty = GrokBuildMetadataResponse {
        selected_agent_id: None,
        states: BTreeMap::new(),
        presentations: BTreeMap::new(),
        modern_session_ids: Vec::new(),
    };
    let home = Path::new(&req.home_dir);
    if !home.is_absolute() {
        return empty;
    }

    let view_set: BTreeSet<&str> = req.view_ids.iter().map(String::as_str).collect();
    let pres_set: BTreeSet<&str> = req.presentation_ids.iter().map(String::as_str).collect();
    if view_set.iter().any(|id| !is_uuid_lower(id)) || pres_set.iter().any(|id| !is_uuid_lower(id)) {
        return empty;
    }
    let union_ids: BTreeSet<&str> = view_set.union(&pres_set).copied().collect();
    if union_ids.is_empty() || union_ids.len() > MAX_CURRENT_IDS {
        return empty;
    }

    let mut states = BTreeMap::new();
    let mut presentations: BTreeMap<String, Option<GrokBuildPresentationRow>> = pres_set
        .iter()
        .map(|&id| (id.to_owned(), None))
        .collect();
    let mut modern_session_ids = Vec::new();
    let mut legacy_view_ids = Vec::new();
    let mut legacy_pres_ids = Vec::new();

    for &id in &union_ids {
        let want_view = view_set.contains(id);
        let want_pres = pres_set.contains(id);
        let (exists, bounded_path) = probe_grok_session_path(home, id);
        if exists {
            modern_session_ids.push(id.to_owned());
            if let Some(db_path) = bounded_path {
                let limits = SnapshotLimits {
                    max_family_bytes: Some(MAX_GROK_SESSION_BYTES),
                    ..Default::default()
                };
                // Return local values from the closure and merge ONLY after `with_stable_snapshot`
                // finishes cleanly against the verified APFS CoW snapshot.
                let stable = with_stable_snapshot(&db_path, "grok-build", limits, |conn| {
                    if !has_item_table_schema(conn) {
                        return Ok((None, None));
                    }
                    let mut local_view = None;
                    let mut local_pres = None;
                    if want_view
                        && let Ok(Some((unread, archived, updated, marks))) = conn
                            .query_row(SELECT_GROK_VIEW_STATE, [MAX_HEADER_BYTES], |r| {
                                Ok((
                                    r.get::<_, Option<i64>>(0)?,
                                    r.get::<_, Option<i64>>(1)?,
                                    r.get::<_, Option<i64>>(2)?,
                                    r.get::<_, Option<i64>>(3)?,
                                ))
                            })
                            .optional()
                    {
                        local_view = Some(GrokBuildViewState {
                            has_unread_messages: bool_i64(unread),
                            last_updated_at_ms: updated,
                            is_archived: bool_i64(archived),
                            marks_at_ms: marks,
                        });
                    }
                    if want_pres
                        && let Ok(Some(title_raw)) = conn
                            .query_row(SELECT_GROK_PRESENTATION, [MAX_HEADER_BYTES], |r| {
                                r.get::<_, Option<String>>(0)
                            })
                            .optional()
                        && let Some(title) = safe_title(title_raw.as_deref())
                    {
                        local_pres = Some(GrokBuildPresentationRow {
                            id: id.to_owned(),
                            title: Some(title),
                            parent_id: None,
                            parent_title: None,
                            relation: None,
                        });
                    }
                    Ok((local_view, local_pres))
                });
                if let Ok((local_view, local_pres)) = stable {
                    if let Some(vs) = local_view {
                        states.insert(id.to_owned(), vs);
                    }
                    if let Some(pr) = local_pres {
                        presentations.insert(id.to_owned(), Some(pr));
                    }
                }
            }
            // NEVER fall back to legacy state.vscdb when session.sqlite exists!
            continue;
        }
        if want_view {
            legacy_view_ids.push(id.to_owned());
        }
        if want_pres {
            legacy_pres_ids.push(id.to_owned());
        }
    }

    let mut selected_agent_id = None;
    if !legacy_view_ids.is_empty() || !legacy_pres_ids.is_empty() {
        let legacy_path = legacy_state_vscdb_path(home);
        let limits = SnapshotLimits {
            max_family_bytes: Some(MAX_FAMILY_BYTES),
            ..Default::default()
        };
        if sqlite_family_is_bounded(&legacy_path, limits) {
            let stable_legacy = with_stable_snapshot(&legacy_path, "grok-build", limits, |conn| {
                if !has_composer_header_key(conn) {
                    return Ok((BTreeMap::new(), BTreeMap::new(), None));
                }
                let mut local_states = BTreeMap::new();
                let mut local_pres = BTreeMap::new();
                let mut local_selected = None;

                let mut view_stmt = conn
                    .prepare(SELECT_VIEW_STATE_LEGACY)
                    .map_err(|_| SnapshotOpenError::Sqlite)?;
                for id in &legacy_view_ids {
                    if let Ok(Some((unread, updated, archived))) = view_stmt
                        .query_row((id.as_str(), MAX_HEADER_BYTES), |r| {
                            Ok((
                                r.get::<_, Option<i64>>(0)?,
                                r.get::<_, Option<i64>>(1)?,
                                r.get::<_, Option<i64>>(2)?,
                            ))
                        })
                        .optional()
                    {
                        local_states.insert(
                            id.clone(),
                            GrokBuildViewState {
                                has_unread_messages: bool_i64(unread),
                                last_updated_at_ms: updated,
                                is_archived: bool_i64(archived),
                                marks_at_ms: None,
                            },
                        );
                    }
                }

                let mut pres_stmt = conn
                    .prepare(SELECT_CURRENT_LEGACY)
                    .map_err(|_| SnapshotOpenError::Sqlite)?;
                for id in &legacy_pres_ids {
                    if let Ok(Some((rid, title_raw, parent, kind))) = pres_stmt
                        .query_row((id.as_str(), MAX_HEADER_BYTES), |r| {
                            Ok((
                                r.get::<_, Option<String>>(0)?,
                                r.get::<_, Option<String>>(1)?,
                                r.get::<_, Option<String>>(2)?,
                                r.get::<_, Option<String>>(3)?,
                            ))
                        })
                        .optional()
                        && rid.as_deref() == Some(id.as_str())
                    {
                        let title = safe_title(title_raw.as_deref());
                        let mut parent_id = None;
                        let mut parent_title = None;
                        let mut relation = None;
                        if kind.as_deref() == Some("side-chat")
                            && let Some(pid) = parent.filter(|p| is_uuid_lower(p) && p != id)
                            && !probe_grok_session_path(home, &pid).0
                            && let Ok(Some((prid, ptitle, _, _))) = pres_stmt
                                .query_row((pid.as_str(), MAX_HEADER_BYTES), |r| {
                                    Ok((
                                        r.get::<_, Option<String>>(0)?,
                                        r.get::<_, Option<String>>(1)?,
                                        r.get::<_, Option<String>>(2)?,
                                        r.get::<_, Option<String>>(3)?,
                                    ))
                                })
                                .optional()
                            && prid.as_deref() == Some(pid.as_str())
                        {
                            parent_id = Some(pid);
                            parent_title = safe_title(ptitle.as_deref());
                            relation = Some("side_session".to_owned());
                        }
                        if title.is_some() || parent_id.is_some() {
                            local_pres.insert(
                                id.clone(),
                                Some(GrokBuildPresentationRow {
                                    id: id.clone(),
                                    title,
                                    parent_id,
                                    parent_title,
                                    relation,
                                }),
                            );
                        }
                    }
                }

                if !legacy_view_ids.is_empty()
                    && let Ok(Some(raw)) = conn
                        .query_row(SELECT_AGENT_LEGACY, [], |r| r.get::<_, String>(0))
                        .optional()
                {
                    let trimmed = raw
                        .strip_prefix('"')
                        .and_then(|s| s.strip_suffix('"'))
                        .unwrap_or(&raw);
                    if is_uuid_lower(trimmed) {
                        local_selected = Some(trimmed.to_owned());
                    }
                }
                Ok((local_states, local_pres, local_selected))
            });

            if let Ok((local_states, local_pres, local_selected)) = stable_legacy {
                // Re-verify no modern session.sqlite appeared during the legacy read!
                for (id, vs) in local_states {
                    if !probe_grok_session_path(home, &id).0 {
                        states.insert(id, vs);
                    }
                }
                for (id, pr) in local_pres {
                    if !probe_grok_session_path(home, &id).0 {
                        presentations.insert(id, pr);
                    }
                }
                selected_agent_id = local_selected;
            }
        }
    }

    GrokBuildMetadataResponse {
        selected_agent_id,
        states,
        presentations,
        modern_session_ids,
    }
}
