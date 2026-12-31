use crate::sqlite_open::{with_stable_snapshot, SnapshotOpenError};
use coding_lights_core::hosts::{is_hex_lower, is_uuid_lower, sha256_hex};
use coding_lights_os_lite::reader_protocol::{
    CodexColdBootUnread, CodexGlobalStateRequest, CodexGlobalStateResponse, CodexPresentationRow,
    CodexStateDbRequest, CodexStateDbResponse, CodexTurnReadReceipt,
};
use coding_lights_os_lite::sqlite_snapshot::SnapshotLimits;
use coding_lights_os_lite::workspace::nfc;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

const CODEX_STATE_DB_MAX_MAIN_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const CODEX_STATE_DB_MAX_COMPANION_BYTES: u64 = 128 * 1024 * 1024;
const CODEX_RECEIPT_QUERY_LIMIT: usize = 576;
const CODEX_COLD_BOOT_UNREAD_LIMIT: usize = 64;
const CODEX_COLD_BOOT_SCAN_LIMIT: usize = 512;
const CODEX_TITLE_QUERY_LIMIT: usize = 32;
const CODEX_GLOBAL_STATE_SELECTED_MAX_BYTES: i64 = 4 * 1024 * 1024;
const CODEX_GLOBAL_STATE_ACTIVE_THREAD_LIMIT: usize = 256;
const CODEX_GLOBAL_STATE_ROOT_PATH_LIMIT: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodexSourceClass {
    /// Explicitly known interactive desktop session.
    Interactive,
    /// Explicitly known background subagent or non-interactive execution thread.
    BackgroundOrNonInteractive,
    /// Unrecognized future value: never fabricate cold-boot sessions, and never clear
    /// already-tracked reliable sessions.
    Unknown,
}

fn classify_codex_thread_source(thread_source: Option<&str>) -> CodexSourceClass {
    match thread_source.map(str::trim).filter(|s| !s.is_empty()) {
        None => CodexSourceClass::Interactive,
        Some("user" | "automation" | "agent_created_thread" | "chatgpt_handoff") => {
            CodexSourceClass::Interactive
        }
        Some("subagent" | "guardian_review" | "guardian" | "computer_history") => {
            CodexSourceClass::BackgroundOrNonInteractive
        }
        Some(_) => CodexSourceClass::Unknown,
    }
}

fn classify_codex_source(source: Option<&str>) -> CodexSourceClass {
    match source.map(str::trim).filter(|s| !s.is_empty()) {
        None => CodexSourceClass::Unknown,
        Some("vscode") => CodexSourceClass::Interactive,
        Some("exec" | "subagent" | "guardian_review" | "guardian") => {
            CodexSourceClass::BackgroundOrNonInteractive
        }
        Some(_) => CodexSourceClass::Unknown,
    }
}

fn is_codex_proven_background_or_non_interactive(
    source: Option<&str>,
    thread_source: Option<&str>,
    archived: i64,
) -> bool {
    archived != 0
        || classify_codex_source(source) == CodexSourceClass::BackgroundOrNonInteractive
        || classify_codex_thread_source(thread_source) == CodexSourceClass::BackgroundOrNonInteractive
}

fn is_codex_proven_interactive(
    source: Option<&str>,
    thread_source: Option<&str>,
    archived: i64,
) -> bool {
    archived == 0
        && classify_codex_source(source) == CodexSourceClass::Interactive
        && classify_codex_thread_source(thread_source) == CodexSourceClass::Interactive
}

fn safe_non_empty_token(value: Option<&str>) -> Option<&str> {
    let s = value?;
    (!s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)).then_some(s)
}

fn safe_nullable_unread_token(value: Option<&str>) -> Option<&str> {
    let s = value?;
    (s.len() <= 256 && !s.chars().any(char::is_control)).then_some(s)
}

fn is_valid_local_project_id(id: &str) -> bool {
    is_uuid_lower(id)
        || id
            .strip_prefix("local-")
            .is_some_and(|hex| is_hex_lower(hex, 32))
}

fn owned_by_binding(account_id: Option<&str>, user_id: Option<&str>, expected_key: &str) -> bool {
    let (Some(acct), Some(user)) = (safe_non_empty_token(account_id), safe_non_empty_token(user_id))
    else {
        return false;
    };
    let encoded = serde_json::to_string(&("chatgpt", acct, user)).expect("tuple");
    sha256_hex(encoded.as_bytes()) == expected_key
}

fn format_codex_title(raw: Option<&str>) -> Option<String> {
    let s = raw?;
    if s.len() > 2048 || s.chars().any(char::is_control) {
        return None;
    }
    let norm = nfc(s.trim());
    let truncated: String = norm.chars().take(128).collect();
    let trimmed = truncated.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn table_columns_with_single_pk(
    conn: &Connection,
    table_name: &str,
    expected_pk: &str,
    required: &[&str],
) -> Result<Option<BTreeSet<String>>, SnapshotOpenError> {
    let sql = format!("PRAGMA table_info({table_name})");
    let mut stmt = conn.prepare(&sql).map_err(|_| SnapshotOpenError::Sqlite)?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(5)?)))
        .map_err(|_| SnapshotOpenError::Sqlite)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    let mut cols = BTreeSet::new();
    let mut pks = Vec::new();
    for (name, pk) in rows {
        if pk != 0 {
            pks.push((name.clone(), pk));
        }
        cols.insert(name);
    }
    if !required.iter().all(|c| cols.contains(*c))
        || pks.len() != 1
        || pks[0].0 != expected_pk
        || pks[0].1 != 1
    {
        return Ok(None);
    }
    Ok(Some(cols))
}

fn empty_state_response(error_code: Option<&str>) -> CodexStateDbResponse {
    CodexStateDbResponse {
        loaded: false,
        error_code: error_code.map(str::to_owned),
        receipts_table_available: false,
        cold_boot_available: false,
        receipts_by_thread: BTreeMap::new(),
        non_interactive_thread_ids: Vec::new(),
        cold_boot_unread: Vec::new(),
        presentations: None,
        presentations_failed: false,
    }
}

pub fn inspect_codex_state_db(req: &CodexStateDbRequest) -> CodexStateDbResponse {
    let receipt_ids: Vec<&str> = req
        .receipt_thread_ids
        .iter()
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let tracked_desktop_ids: Vec<&str> = req
        .tracked_desktop_thread_ids
        .iter()
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let title_ids: Vec<&str> = req
        .title_thread_ids
        .iter()
        .map(String::as_str)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if !is_hex_lower(&req.expected_identity_key, 64)
        || receipt_ids.len() > CODEX_RECEIPT_QUERY_LIMIT
        || tracked_desktop_ids.len() > CODEX_RECEIPT_QUERY_LIMIT
        || title_ids.len() > CODEX_TITLE_QUERY_LIMIT
        || receipt_ids.iter().any(|id| !is_uuid_lower(id))
        || tracked_desktop_ids.iter().any(|id| !is_uuid_lower(id))
        || title_ids.iter().any(|id| !is_uuid_lower(id))
    {
        return empty_state_response(Some("invalid_request"));
    }
    if receipt_ids.is_empty()
        && tracked_desktop_ids.is_empty()
        && !req.include_cold_boot_unread
        && title_ids.is_empty()
    {
        return CodexStateDbResponse {
            loaded: true,
            error_code: None,
            receipts_table_available: true,
            cold_boot_available: true,
            receipts_by_thread: BTreeMap::new(),
            non_interactive_thread_ids: Vec::new(),
            cold_boot_unread: Vec::new(),
            presentations: None,
            presentations_failed: false,
        };
    }

    let limits = SnapshotLimits {
        max_main_bytes: Some(CODEX_STATE_DB_MAX_MAIN_BYTES),
        max_companion_bytes: Some(CODEX_STATE_DB_MAX_COMPANION_BYTES),
        ..Default::default()
    };
    match with_stable_snapshot(Path::new(&req.database_path), "codex", limits, |conn| {
        run_codex_state_queries(conn, req, &receipt_ids, &tracked_desktop_ids, &title_ids)
    }) {
        Ok(resp) => resp,
        Err(err) => empty_state_response(Some(err.code())),
    }
}

fn run_codex_state_queries(
    conn: &Connection,
    req: &CodexStateDbRequest,
    receipt_ids: &[&str],
    tracked_desktop_ids: &[&str],
    title_ids: &[&str],
) -> Result<CodexStateDbResponse, SnapshotOpenError> {
    let Some(thread_cols) = table_columns_with_single_pk(
        conn,
        "threads",
        "id",
        &["id", "creator_account_id", "creator_user_id"],
    )?
    else {
        return Ok(empty_state_response(Some("schema_mismatch")));
    };
    let has_parent = thread_cols.contains("attached_thread_parent_id");
    let has_thread_source = thread_cols.contains("thread_source");
    let has_source = thread_cols.contains("source");
    let has_archived = thread_cols.contains("archived");
    let has_name = thread_cols.contains("name");
    let has_cold_boot = has_source && has_archived && thread_cols.contains("updated_at_ms");
    let has_retire_markers = has_source || has_archived || has_thread_source;

    let receipt_cols = table_columns_with_single_pk(
        conn,
        "thread_read_receipts",
        "thread_id",
        &["thread_id", "first_unread_turn", "revision", "last_published_turn"],
    )?;
    let receipts_table_available = receipt_cols.is_some();
    let cold_boot_available = receipts_table_available && has_cold_boot;

    let mut receipts_by_thread = BTreeMap::new();
    if receipts_table_available && !receipt_ids.is_empty() {
        let src_sel = if has_source {
            "CASE WHEN typeof(source)='text' THEN substr(source,1,129) END"
        } else {
            "NULL"
        };
        let tsrc_sel = if has_thread_source {
            "CASE WHEN typeof(thread_source)='text' THEN substr(thread_source,1,65) END"
        } else {
            "NULL"
        };
        let thread_sql = format!(
            "SELECT id, CASE WHEN typeof(creator_account_id)='text' THEN substr(creator_account_id,1,257) END, \
             CASE WHEN typeof(creator_user_id)='text' THEN substr(creator_user_id,1,257) END, \
             {src_sel}, {tsrc_sel} FROM threads WHERE id = ? LIMIT 1"
        );
        let receipt_sql = "SELECT CASE WHEN typeof(thread_id)='text' THEN substr(thread_id,1,37) END, \
            CASE WHEN first_unread_turn IS NULL THEN NULL WHEN typeof(first_unread_turn)='text' THEN substr(first_unread_turn,1,257) ELSE NULL END, \
            CASE WHEN first_unread_turn IS NULL THEN 0 WHEN typeof(first_unread_turn)='text' THEN 1 ELSE 2 END, \
            CASE WHEN typeof(last_published_turn)='text' THEN substr(last_published_turn,1,257) END, \
            CASE WHEN typeof(revision)='text' THEN substr(revision,1,257) END \
            FROM thread_read_receipts WHERE thread_id = ? LIMIT 1";
        let mut thread_stmt = conn.prepare(&thread_sql).map_err(|_| SnapshotOpenError::Sqlite)?;
        let mut receipt_stmt = conn.prepare(receipt_sql).map_err(|_| SnapshotOpenError::Sqlite)?;

        for &id in receipt_ids {
            let thread_row = thread_stmt
                .query_row([id], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                })
                .optional()
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            let Some((tid, acct, user, src, tsrc)) = thread_row else {
                receipts_by_thread.insert(id.to_owned(), CodexTurnReadReceipt::Unknown);
                continue;
            };
            if tid.as_deref() != Some(id)
                || !owned_by_binding(acct.as_deref(), user.as_deref(), &req.expected_identity_key)
                || is_codex_proven_background_or_non_interactive(src.as_deref(), tsrc.as_deref(), 0)
            {
                receipts_by_thread.insert(id.to_owned(), CodexTurnReadReceipt::Unknown);
                continue;
            }
            let rrow = receipt_stmt
                .query_row([id], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                })
                .optional()
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            let parsed = match rrow {
                Some((rtid, unread_val, unread_kind, last_pub, rev))
                    if rtid.as_deref() == Some(id) =>
                {
                    match (safe_non_empty_token(last_pub.as_deref()), safe_non_empty_token(rev.as_deref())) {
                        (Some(turn), Some(revision)) => {
                            let hash = sha256_hex(turn.as_bytes());
                            if unread_kind == 0 {
                                CodexTurnReadReceipt::Read {
                                    last_published_turn_hash: hash,
                                    revision: revision.to_owned(),
                                }
                            } else if unread_kind == 1
                                && safe_nullable_unread_token(unread_val.as_deref()).is_some()
                            {
                                CodexTurnReadReceipt::Unread {
                                    last_published_turn_hash: hash,
                                    revision: revision.to_owned(),
                                }
                            } else {
                                CodexTurnReadReceipt::Unknown
                            }
                        }
                        _ => CodexTurnReadReceipt::Unknown,
                    }
                }
                _ => CodexTurnReadReceipt::Unknown,
            };
            receipts_by_thread.insert(id.to_owned(), parsed);
        }
    } else {
        for &id in receipt_ids {
            receipts_by_thread.insert(id.to_owned(), CodexTurnReadReceipt::Unknown);
        }
    }

    let mut cold_boot_unread = Vec::new();
    if req.include_cold_boot_unread && cold_boot_available {
        let tsrc_sel = if has_thread_source {
            "CASE WHEN typeof(t.thread_source)='text' THEN substr(t.thread_source,1,65) END"
        } else {
            "NULL"
        };
        let cold_sql = format!(
            "SELECT CASE WHEN typeof(r.thread_id)='text' THEN substr(r.thread_id,1,37) END, \
             CASE WHEN typeof(r.first_unread_turn)='text' THEN substr(r.first_unread_turn,1,257) END, \
             CASE WHEN typeof(r.last_published_turn)='text' THEN substr(r.last_published_turn,1,257) END, \
             CASE WHEN typeof(r.revision)='text' THEN substr(r.revision,1,257) END, \
             CASE WHEN typeof(t.creator_account_id)='text' THEN substr(t.creator_account_id,1,257) END, \
             CASE WHEN typeof(t.creator_user_id)='text' THEN substr(t.creator_user_id,1,257) END, \
             CASE WHEN typeof(t.source)='text' THEN substr(t.source,1,129) END, \
             {tsrc_sel} \
             FROM thread_read_receipts r JOIN threads t ON t.id = r.thread_id \
             WHERE r.first_unread_turn IS NOT NULL AND t.archived = 0 AND t.source = 'vscode' \
             ORDER BY t.updated_at_ms DESC, r.thread_id DESC LIMIT {CODEX_COLD_BOOT_SCAN_LIMIT}"
        );
        let mut stmt = conn.prepare(&cold_sql).map_err(|_| SnapshotOpenError::Sqlite)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, Option<String>>(7)?,
                ))
            })
            .map_err(|_| SnapshotOpenError::Sqlite)?;
        for item in rows {
            if cold_boot_unread.len() >= CODEX_COLD_BOOT_UNREAD_LIMIT {
                break;
            }
            let Ok((tid, unread_tok, last_pub, rev, acct, user, src, tsrc)) = item else {
                continue;
            };
            let Some(thread_id) = tid.filter(|s| is_uuid_lower(s)) else {
                continue;
            };
            if !owned_by_binding(acct.as_deref(), user.as_deref(), &req.expected_identity_key)
                || !is_codex_proven_interactive(src.as_deref(), tsrc.as_deref(), 0)
            {
                continue;
            }
            if safe_nullable_unread_token(unread_tok.as_deref()).is_none() {
                continue;
            }
            let (Some(turn), Some(revision)) = (
                safe_non_empty_token(last_pub.as_deref()),
                safe_non_empty_token(rev.as_deref()),
            ) else {
                continue;
            };
            cold_boot_unread.push(CodexColdBootUnread {
                thread_id,
                last_published_turn_hash: sha256_hex(turn.as_bytes()),
                revision: revision.to_owned(),
            });
        }
    }

    let mut presentations = None;
    let mut presentations_failed = false;
    if !title_ids.is_empty() {
        let mut map: BTreeMap<String, Option<CodexPresentationRow>> = title_ids
            .iter()
            .map(|&id| (id.to_owned(), None))
            .collect();
        if !has_name {
            presentations_failed = true;
        } else {
            let parent_col = if has_parent {
                "CASE WHEN typeof(attached_thread_parent_id)='text' THEN substr(attached_thread_parent_id,1,37) END"
            } else {
                "NULL"
            };
            let src_col = if has_source {
                "CASE WHEN typeof(source)='text' THEN substr(source,1,129) END"
            } else {
                "NULL"
            };
            let tsrc_col = if has_thread_source {
                "CASE WHEN typeof(thread_source)='text' THEN substr(thread_source,1,65) END"
            } else {
                "NULL"
            };
            let title_sql = format!(
                "SELECT id, CASE WHEN typeof(name)='text' THEN substr(name,1,2049) END, \
                 CASE WHEN typeof(creator_account_id)='text' THEN substr(creator_account_id,1,257) END, \
                 CASE WHEN typeof(creator_user_id)='text' THEN substr(creator_user_id,1,257) END, \
                 {parent_col}, {src_col}, {tsrc_col} FROM threads WHERE id = ? LIMIT 1"
            );
            match conn.prepare(&title_sql) {
                Err(_) => presentations_failed = true,
                Ok(mut stmt) => {
                    let read_row = |stmt: &mut rusqlite::Statement<'_>, id: &str| {
                        stmt.query_row([id], |r| {
                            Ok((
                                r.get::<_, Option<String>>(0)?,
                                r.get::<_, Option<String>>(1)?,
                                r.get::<_, Option<String>>(2)?,
                                r.get::<_, Option<String>>(3)?,
                                r.get::<_, Option<String>>(4)?,
                                r.get::<_, Option<String>>(5)?,
                                r.get::<_, Option<String>>(6)?,
                            ))
                        })
                        .optional()
                        .ok()
                        .flatten()
                        .filter(|(rid, _, acct, user, _, src, tsrc)| {
                            rid.as_deref() == Some(id)
                                && owned_by_binding(
                                    acct.as_deref(),
                                    user.as_deref(),
                                    &req.expected_identity_key,
                                )
                                && !is_codex_proven_background_or_non_interactive(
                                    src.as_deref(),
                                    tsrc.as_deref(),
                                    0,
                                )
                        })
                    };
                    for &id in title_ids {
                        let Some((_, name, _, _, parent_id, _, _)) = read_row(&mut stmt, id) else {
                            continue;
                        };
                        let title = format_codex_title(name.as_deref());
                        let mut p_id = None;
                        let mut p_title = None;
                        let mut relation = None;
                        if let Some(pid) = parent_id.filter(|p| is_uuid_lower(p) && p != id)
                            && let Some((_, pname, _, _, _, _, _)) = read_row(&mut stmt, &pid)
                        {
                            p_id = Some(pid);
                            p_title = format_codex_title(pname.as_deref());
                            relation = Some("branch".to_owned());
                        }
                        if title.is_some() || p_id.is_some() {
                            map.insert(
                                id.to_owned(),
                                Some(CodexPresentationRow {
                                    id: id.to_owned(),
                                    title,
                                    parent_id: p_id,
                                    parent_title: p_title,
                                    relation,
                                }),
                            );
                        }
                    }
                }
            }
        }
        presentations = Some(map);
    }

    let mut non_interactive_thread_ids = Vec::new();
    let check_ids: BTreeSet<&str> = tracked_desktop_ids
        .iter()
        .chain(receipt_ids.iter())
        .copied()
        .collect();
    if has_retire_markers && !check_ids.is_empty() {
        let src_sel = if has_source {
            "CASE WHEN typeof(source)='text' THEN substr(source,1,129) END"
        } else {
            "NULL"
        };
        let archived_sel = if has_archived {
            "coalesce(archived, 0)"
        } else {
            "0"
        };
        let tsrc_sel = if has_thread_source {
            "CASE WHEN typeof(thread_source)='text' THEN substr(thread_source,1,65) END"
        } else {
            "NULL"
        };
        let check_sql = format!(
            "SELECT id, CASE WHEN typeof(creator_account_id)='text' THEN substr(creator_account_id,1,257) END, \
             CASE WHEN typeof(creator_user_id)='text' THEN substr(creator_user_id,1,257) END, \
             {src_sel}, {archived_sel}, {tsrc_sel} FROM threads WHERE id = ? LIMIT 1"
        );
        let mut stmt = conn.prepare(&check_sql).map_err(|_| SnapshotOpenError::Sqlite)?;
        for id in check_ids {
            let row = stmt
                .query_row([id], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, Option<String>>(5)?,
                    ))
                })
                .optional()
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            let Some((tid, acct, user, src, archived, tsrc)) = row else {
                continue;
            };
            if tid.as_deref() != Some(id)
                || !owned_by_binding(acct.as_deref(), user.as_deref(), &req.expected_identity_key)
            {
                continue;
            }
            if is_codex_proven_background_or_non_interactive(
                src.as_deref(),
                tsrc.as_deref(),
                archived,
            ) {
                non_interactive_thread_ids.push(id.to_owned());
            }
        }
    }

    Ok(CodexStateDbResponse {
        loaded: true,
        error_code: None,
        receipts_table_available,
        cold_boot_available,
        receipts_by_thread,
        non_interactive_thread_ids,
        cold_boot_unread,
        presentations,
        presentations_failed,
    })
}

fn empty_global_response(error_code: Option<&str>) -> CodexGlobalStateResponse {
    CodexGlobalStateResponse {
        loaded: false,
        error_code: error_code.map(str::to_owned),
        local_projects_loaded: false,
        thread_project_assignments_loaded: false,
        thread_project_mappings_complete: false,
        project_roots_by_id: BTreeMap::new(),
        thread_project_ids: BTreeMap::new(),
        projectless_thread_ids: Vec::new(),
    }
}

pub fn inspect_codex_global_state(req: &CodexGlobalStateRequest) -> CodexGlobalStateResponse {
    let ids: Vec<String> = req
        .requested_thread_ids
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if ids.is_empty() {
        return CodexGlobalStateResponse {
            loaded: true,
            error_code: None,
            local_projects_loaded: true,
            thread_project_assignments_loaded: true,
            thread_project_mappings_complete: true,
            project_roots_by_id: BTreeMap::new(),
            thread_project_ids: BTreeMap::new(),
            projectless_thread_ids: Vec::new(),
        };
    }
    if ids.len() > CODEX_GLOBAL_STATE_ACTIVE_THREAD_LIMIT || ids.iter().any(|id| !is_uuid_lower(id))
    {
        return empty_global_response(Some("invalid_request"));
    }
    let limits = SnapshotLimits {
        max_main_bytes: Some(CODEX_STATE_DB_MAX_MAIN_BYTES),
        max_companion_bytes: Some(CODEX_STATE_DB_MAX_COMPANION_BYTES),
        ..Default::default()
    };
    match with_stable_snapshot(Path::new(&req.database_path), "codex", limits, |conn| {
        run_codex_global_queries(conn, &ids)
    }) {
        Ok(resp) => resp,
        Err(err) => empty_global_response(Some(err.code())),
    }
}

fn run_codex_global_queries(
    conn: &Connection,
    requested_ids: &[String],
) -> Result<CodexGlobalStateResponse, SnapshotOpenError> {
    let mut pragma_stmt = conn
        .prepare("PRAGMA table_info(settings)")
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    let cols: BTreeSet<String> = pragma_stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|_| SnapshotOpenError::Sqlite)?
        .collect::<Result<_, _>>()
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    if !cols.contains("scope") || !cols.contains("key") || !cols.contains("value") {
        return Ok(empty_global_response(Some("schema_mismatch")));
    }

    let mut meta_stmt = conn
        .prepare(
            "SELECT key, typeof(value), length(CAST(value AS BLOB)), \
             CASE WHEN typeof(value)='text' AND length(CAST(value AS BLOB)) <= ? THEN json_valid(value) ELSE 0 END, \
             CASE WHEN typeof(value)='text' AND length(CAST(value AS BLOB)) <= ? AND json_valid(value)=1 THEN json_type(value) END \
             FROM settings WHERE scope='global' AND key IN ('local-projects','thread-project-assignments','projectless-thread-ids') LIMIT 4",
        )
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    let meta_rows = meta_stmt
        .query_map(
            [CODEX_GLOBAL_STATE_SELECTED_MAX_BYTES, CODEX_GLOBAL_STATE_SELECTED_MAX_BYTES],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .map_err(|_| SnapshotOpenError::Sqlite)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| SnapshotOpenError::Sqlite)?;

    if meta_rows.len() > 3 {
        return Ok(empty_global_response(Some("row_bound_exceeded")));
    }
    let mut present_keys = BTreeSet::new();
    let mut total_bytes: i64 = 0;
    for (key, val_type, byte_len, is_valid, root_type) in meta_rows {
        let expected_root = if key == "projectless-thread-ids" {
            "array"
        } else {
            "object"
        };
        if !present_keys.insert(key)
            || val_type != "text"
            || !(0..=CODEX_GLOBAL_STATE_SELECTED_MAX_BYTES).contains(&byte_len)
            || is_valid != 1
            || root_type.as_deref() != Some(expected_root)
        {
            return Ok(empty_global_response(Some("invalid_row")));
        }
        total_bytes = total_bytes.saturating_add(byte_len);
        if total_bytes > CODEX_GLOBAL_STATE_SELECTED_MAX_BYTES {
            return Ok(empty_global_response(Some("byte_bound_exceeded")));
        }
    }

    let placeholders = vec!["?"; requested_ids.len()].join(", ");
    let params: Vec<&dyn rusqlite::ToSql> = requested_ids
        .iter()
        .map(|s| s as &dyn rusqlite::ToSql)
        .collect();

    let mut thread_project_ids = BTreeMap::new();
    if present_keys.contains("thread-project-assignments") {
        let sql = format!(
            "SELECT a.key, a.type, \
             CASE WHEN a.type='object' THEN json_extract(a.value, '$.projectKind') END, \
             CASE WHEN a.type='object' THEN json_extract(a.value, '$.projectId') END \
             FROM settings AS s CROSS JOIN json_each(s.value) AS a \
             WHERE s.scope='global' AND s.key='thread-project-assignments' AND a.key IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql).map_err(|_| SnapshotOpenError::Sqlite)?;
        let rows = stmt
            .query_map(params.as_slice(), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|_| SnapshotOpenError::Sqlite)?;
        let mut seen = BTreeSet::new();
        for item in rows {
            let (tid, entry_type, kind, pid) = item.map_err(|_| SnapshotOpenError::Sqlite)?;
            if !is_uuid_lower(&tid) || !seen.insert(tid.clone()) || entry_type != "object" {
                return Ok(empty_global_response(Some("invalid_assignment")));
            }
            let (Some(k), Some(p)) = (kind, pid) else {
                return Ok(empty_global_response(Some("invalid_assignment")));
            };
            if k != "local" {
                continue;
            }
            if !is_valid_local_project_id(&p) {
                return Ok(empty_global_response(Some("invalid_project_id")));
            }
            thread_project_ids.insert(tid, p);
        }
    }

    let mut projectless_thread_ids = Vec::new();
    if present_keys.contains("projectless-thread-ids") {
        let limit = requested_ids.len() + 1;
        let sql = format!(
            "SELECT DISTINCT p.value, p.type FROM settings AS s CROSS JOIN json_each(s.value) AS p \
             WHERE s.scope='global' AND s.key='projectless-thread-ids' AND p.value IN ({placeholders}) LIMIT {limit}"
        );
        let mut stmt = conn.prepare(&sql).map_err(|_| SnapshotOpenError::Sqlite)?;
        let rows = stmt
            .query_map(params.as_slice(), |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|_| SnapshotOpenError::Sqlite)?;
        for item in rows {
            let (val, val_type) = item.map_err(|_| SnapshotOpenError::Sqlite)?;
            let Some(tid) = val.filter(|s| val_type == "text" && is_uuid_lower(s)) else {
                return Ok(empty_global_response(Some("invalid_projectless")));
            };
            if !thread_project_ids.contains_key(&tid) {
                projectless_thread_ids.push(tid);
            }
        }
    }

    let mut project_roots_by_id = BTreeMap::new();
    let referenced: Vec<String> = thread_project_ids
        .values()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if present_keys.contains("local-projects") && !referenced.is_empty() {
        let proj_placeholders = vec!["?"; referenced.len()].join(", ");
        let proj_params: Vec<&dyn rusqlite::ToSql> = referenced
            .iter()
            .map(|s| s as &dyn rusqlite::ToSql)
            .collect();
        let sql = format!(
            "SELECT lp.key, lp.type, \
             CASE WHEN lp.type='object' THEN json_extract(lp.value, '$.id') END, \
             CASE WHEN lp.type='object' THEN json_type(lp.value, '$.rootPaths') END, \
             CASE WHEN lp.type='object' THEN json_extract(lp.value, '$.rootPaths') END \
             FROM settings AS s CROSS JOIN json_each(s.value) AS lp \
             WHERE s.scope='global' AND s.key='local-projects' AND lp.key IN ({proj_placeholders})"
        );
        let mut stmt = conn.prepare(&sql).map_err(|_| SnapshotOpenError::Sqlite)?;
        let rows = stmt
            .query_map(proj_params.as_slice(), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })
            .map_err(|_| SnapshotOpenError::Sqlite)?;
        let mut seen = BTreeSet::new();
        for item in rows {
            let (pid, entry_type, inner_id, roots_type, roots_json) =
                item.map_err(|_| SnapshotOpenError::Sqlite)?;
            if !is_valid_local_project_id(&pid)
                || !seen.insert(pid.clone())
                || entry_type != "object"
                || inner_id.as_deref() != Some(pid.as_str())
                || roots_type.as_deref() != Some("array")
            {
                return Ok(empty_global_response(Some("invalid_local_project")));
            }
            let raw_roots: Value = roots_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .ok_or(SnapshotOpenError::Sqlite)?;
            let Some(arr) = raw_roots.as_array() else {
                return Ok(empty_global_response(Some("invalid_root_paths")));
            };
            if arr.is_empty() || arr.len() > CODEX_GLOBAL_STATE_ROOT_PATH_LIMIT {
                return Ok(empty_global_response(Some("invalid_root_paths")));
            }
            let mut roots = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Ok(empty_global_response(Some("invalid_root_paths")));
                };
                let trimmed = s.trim();
                if !trimmed.is_empty() && trimmed.len() <= 4096 {
                    roots.push(trimmed.to_owned());
                }
            }
            project_roots_by_id.insert(pid, roots);
        }
    }

    let mappings_complete = thread_project_ids
        .values()
        .all(|pid| project_roots_by_id.get(pid).is_some_and(|r| !r.is_empty()));
    let only_projectless = present_keys.contains("projectless-thread-ids")
        && !present_keys.contains("local-projects")
        && !present_keys.contains("thread-project-assignments");

    Ok(CodexGlobalStateResponse {
        loaded: true,
        error_code: None,
        local_projects_loaded: present_keys.contains("local-projects") || only_projectless,
        thread_project_assignments_loaded: present_keys.contains("thread-project-assignments")
            || only_projectless,
        thread_project_mappings_complete: mappings_complete,
        project_roots_by_id,
        thread_project_ids,
        projectless_thread_ids,
    })
}
