use crate::sqlite_open::{with_stable_snapshot, SnapshotOpenError};
use coding_lights_core::health::SampleCoverage;
use coding_lights_core::hosts::{is_antigravity_conversation_id, is_uuid_lower, sha256_hex};
use coding_lights_core::types::{
    is_actionable_attention_status, is_completion_status, ANTIGRAVITY_DB_LAG_MS,
    ANTIGRAVITY_RUNNING_SETTLE_MS,
};
use coding_lights_os_lite::reader_protocol::{
    AntigravityAttentionFinding, AntigravityAttentionKind, AntigravityAttentionRequest,
    AntigravityAttentionResponse, AntigravityNewRunning, AntigravityPartialReasons,
    AntigravityTrackedTask, AntigravityUnreadItem,
};
use coding_lights_os_lite::sqlite_snapshot::SnapshotLimits;
use coding_lights_os_lite::workspace::nfc;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

const ASK_QUESTION_STEP_TYPE: u64 = 138;
const PERMISSION_INTERACTION_FIELDS: [u32; 10] = [2, 3, 4, 5, 7, 8, 9, 13, 14, 21];
const MAX_SUMMARY_BYTES: usize = 64 * 1024;
const MAX_FAMILY_BYTES: u64 = 512 * 1024 * 1024;
const MISSING_ROW_GRACE_MS: i64 = 30_000;
const CLI_TRAJECTORY_SOURCE: &str = "CORTEX_TRAJECTORY_SOURCE_CLI";
const ACTIVE_ROW_LIMIT: usize = 32;
const DESCENDANT_LIMIT: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedSummaryState {
    pub view_ms: Option<i64>,
    pub archived: bool,
    pub unknown_waiting_wire: bool,
    pub attention: Option<AntigravityAttentionKind>,
}

/// Pure Rust protobuf wire decoder for Antigravity conversation summary blobs.
pub fn decode_raw_summary(buffer: &[u8]) -> Option<DecodedSummaryState> {
    if buffer.len() > MAX_SUMMARY_BYTES {
        return None;
    }
    let mut decoder = ProtoDecoder { buf: buffer, pos: 0 };
    let mut found_annotations = false;
    let mut found_timestamp = false;
    let mut found_open_cards = false;
    let mut archived: Option<bool> = None;
    let mut has_waiting_approval = false;
    let mut has_waiting_input = false;
    let mut unknown_waiting_wire = false;
    let mut seconds: i64 = 0;
    let mut nanos: u64 = 0;
    let mut ts_fields = BTreeSet::new();

    let ok = decoder.scan(buffer.len(), 0, 0, &mut |dec, field, wire| {
        if field == 8 && wire != 2 {
            unknown_waiting_wire = true;
            return Ok(true);
        }
        if field == 8 {
            let len = dec.varint(buffer.len())? as usize;
            let end = dec.pos.checked_add(len).ok_or(())?;
            if end > buffer.len() {
                return Err(());
            }
            let mut step_type: u64 = 0;
            let mut question_interaction = false;
            let mut permission_interaction = false;
            let mut saw_interaction_field = false;
            dec.scan(end, 0, 1, &mut |dec2, member, member_wire| {
                if member != 1 {
                    return Ok(true);
                }
                if member_wire != 2 {
                    return Err(());
                }
                let step_len = dec2.varint(end)? as usize;
                let step_end = dec2.pos.checked_add(step_len).ok_or(())?;
                if step_end > end {
                    return Err(());
                }
                dec2.scan(step_end, 0, 2, &mut |dec3, step_field, step_wire| {
                    if step_field == 1 {
                        if step_wire != 0 {
                            return Err(());
                        }
                        step_type = dec3.varint(step_end)?;
                        return Ok(false);
                    }
                    if step_field == 56 {
                        if step_wire != 2 {
                            return Err(());
                        }
                        let int_len = dec3.varint(step_end)? as usize;
                        let int_end = dec3.pos.checked_add(int_len).ok_or(())?;
                        if int_end > step_end {
                            return Err(());
                        }
                        dec3.scan(int_end, 0, 3, &mut |_dec4, int_field, _int_wire| {
                            saw_interaction_field = true;
                            if int_field == 20 || int_field == 22 {
                                question_interaction = true;
                            } else if PERMISSION_INTERACTION_FIELDS.contains(&int_field) {
                                permission_interaction = true;
                            }
                            Ok(true)
                        })?;
                        return Ok(false);
                    }
                    Ok(true)
                })?;
                Ok(false)
            })?;
            if permission_interaction {
                has_waiting_approval = true;
            } else if step_type == ASK_QUESTION_STEP_TYPE || question_interaction {
                has_waiting_input = true;
            } else if saw_interaction_field {
                // Unknown waiting interaction subtype inside field 56: fail closed to Partial!
                unknown_waiting_wire = true;
            }
            return Ok(false);
        }
        if field == 32 {
            if wire != 0 || found_open_cards {
                return Err(());
            }
            found_open_cards = true;
            let val = dec.varint(buffer.len())?;
            if val > 0 {
                has_waiting_input = true;
            }
            return Ok(false);
        }
        if field == 15 {
            if wire != 2 || found_annotations {
                return Err(());
            }
            found_annotations = true;
            let ann_len = dec.varint(buffer.len())? as usize;
            let ann_end = dec.pos.checked_add(ann_len).ok_or(())?;
            if ann_end > buffer.len() {
                return Err(());
            }
            dec.scan(ann_end, 0, 1, &mut |dec2, ann_field, ann_wire| {
                if ann_field == 4 {
                    if ann_wire != 0 || archived.is_some() {
                        return Err(());
                    }
                    let val = dec2.varint(ann_end)?;
                    if val > 1 {
                        return Err(());
                    }
                    archived = Some(val == 1);
                    return Ok(false);
                }
                if ann_field == 7 {
                    if ann_wire != 2 || found_timestamp {
                        return Err(());
                    }
                    found_timestamp = true;
                    let ts_len = dec2.varint(ann_end)? as usize;
                    let ts_end = dec2.pos.checked_add(ts_len).ok_or(())?;
                    if ts_end > ann_end {
                        return Err(());
                    }
                    dec2.scan(ts_end, 0, 2, &mut |dec3, ts_member, ts_wire| {
                        if ts_member != 1 && ts_member != 2 {
                            return Ok(true);
                        }
                        if ts_wire != 0 || !ts_fields.insert(ts_member) {
                            return Err(());
                        }
                        let val = dec3.varint(ts_end)?;
                        if ts_member == 1 {
                            seconds = val as i64;
                        } else {
                            nanos = val;
                        }
                        Ok(false)
                    })?;
                    return Ok(false);
                }
                Ok(true)
            })?;
            return Ok(false);
        }
        Ok(true)
    });

    if ok.is_err() {
        return None;
    }
    if !(-62_135_596_800..=253_402_300_799).contains(&seconds) || nanos > 999_999_999 {
        return None;
    }
    let attention = if has_waiting_approval {
        Some(AntigravityAttentionKind::WaitingApproval)
    } else if has_waiting_input {
        Some(AntigravityAttentionKind::WaitingInput)
    } else {
        None
    };
    let view_ms = found_timestamp.then_some(seconds.saturating_mul(1000) + (nanos / 1_000_000) as i64);
    Some(DecodedSummaryState {
        view_ms,
        archived: archived == Some(true),
        unknown_waiting_wire,
        attention,
    })
}

struct ProtoDecoder<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> ProtoDecoder<'a> {
    fn varint(&mut self, end: usize) -> Result<u64, ()> {
        let mut result: u64 = 0;
        for index in 0..10 {
            if self.pos >= end {
                return Err(());
            }
            let byte = self.buf[self.pos];
            self.pos += 1;
            if index == 9 && byte > 1 {
                return Err(());
            }
            result |= u64::from(byte & 0x7f) << (index * 7);
            if byte < 0x80 {
                return Ok(result);
            }
        }
        Err(())
    }

    fn skip_field(&mut self, end: usize, field: u32, wire: u32, depth: usize) -> Result<(), ()> {
        match wire {
            0 => {
                self.varint(end)?;
            }
            1 => {
                self.pos = self.pos.checked_add(8).ok_or(())?;
            }
            2 => {
                let len = self.varint(end)? as usize;
                self.pos = self.pos.checked_add(len).ok_or(())?;
            }
            3 => {
                self.scan(end, field, depth + 1, &mut |_, _, _| Ok(true))?;
            }
            5 => {
                self.pos = self.pos.checked_add(4).ok_or(())?;
            }
            _ => return Err(()),
        }
        if self.pos > end {
            return Err(());
        }
        Ok(())
    }

    /// Callback returns `Ok(true)` if the decoder should skip the field value itself, or `Ok(false)`
    /// if the callback already consumed the field's wire payload.
    fn scan<F>(&mut self, end: usize, group: u32, depth: usize, f: &mut F) -> Result<(), ()>
    where
        F: FnMut(&mut Self, u32, u32) -> Result<bool, ()>,
    {
        if depth > 32 {
            return Err(());
        }
        while self.pos < end {
            let tag = self.varint(end)?;
            let field = (tag >> 3) as u32;
            let wire = (tag & 7) as u32;
            if field == 0 || field > 0x1fff_ffff {
                return Err(());
            }
            if wire == 4 {
                if field != group {
                    return Err(());
                }
                return Ok(());
            }
            let should_skip = f(self, field, wire)?;
            if should_skip {
                self.skip_field(end, field, wire, depth)?;
            }
            if self.pos > end {
                return Err(());
            }
        }
        if group != 0 {
            return Err(());
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct SummaryRow {
    conversation_id: String,
    parent_conversation_id: String,
    nesting_depth: i64,
    status: String,
    not_fully_idle: i64,
    killed: i64,
    last_user_input_step_index: i64,
    last_modified_time: Option<String>,
    source: Option<String>,
    has_summary: bool,
    summary_bytes: i64,
    raw_summary: Option<Vec<u8>>,
    workspace_uris: Option<String>,
    project_id: Option<String>,
}

fn empty_partial_reasons(batch_overflow: bool) -> AntigravityPartialReasons {
    AntigravityPartialReasons {
        active_rows_overflow: false,
        summary_truncated: false,
        descendant_overflow: false,
        unknown_waiting_field: false,
        missing_lifecycle_column: false,
        batch_overflow,
    }
}

fn failed_response(code: &str) -> AntigravityAttentionResponse {
    AntigravityAttentionResponse {
        coverage: SampleCoverage::Failed,
        error_code: Some(code.to_owned()),
        partial_reasons: empty_partial_reasons(false),
        attention_findings: Vec::new(),
        cleared_waiting_ids: Vec::new(),
        resumed_running_ids: Vec::new(),
        idle_ids: Vec::new(),
        retired_ids: Vec::new(),
        archived_ids: Vec::new(),
        viewed_ids: Vec::new(),
        new_running: Vec::new(),
        unread: Vec::new(),
        titles: BTreeMap::new(),
        sidebar_projects: BTreeMap::new(),
        workspace_assignments: BTreeMap::new(),
    }
}

pub fn inspect_antigravity_attention(
    req: &AntigravityAttentionRequest,
) -> AntigravityAttentionResponse {
    let db_path = Path::new(&req.database_path);
    let limits = SnapshotLimits {
        max_family_bytes: Some(MAX_FAMILY_BYTES),
        ..Default::default()
    };
    match with_stable_snapshot(db_path, "antigravity", limits, |conn| {
        run_antigravity_queries(conn, req)
    }) {
        Ok(resp) => resp,
        Err(err) => failed_response(err.code()),
    }
}

fn table_columns(conn: &Connection) -> Result<BTreeSet<String>, SnapshotOpenError> {
    let mut stmt = conn
        .prepare("PRAGMA table_info(conversation_summaries)")
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|_| SnapshotOpenError::Sqlite)?
        .collect::<Result<BTreeSet<_>, _>>()
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    if cols.is_empty() || !cols.contains("conversation_id") || !cols.contains("raw_summary") {
        return Err(SnapshotOpenError::Sqlite);
    }
    Ok(cols)
}

fn run_antigravity_queries(
    conn: &Connection,
    req: &AntigravityAttentionRequest,
) -> Result<AntigravityAttentionResponse, SnapshotOpenError> {
    let cols = table_columns(conn)?;
    let has_source = cols.contains("source");
    let has_project_id = cols.contains("project_id");
    let has_title = cols.contains("title");
    let has_lifecycle = [
        "parent_conversation_id",
        "nesting_depth",
        "status",
        "not_fully_idle",
        "killed",
        "last_user_input_step_index",
        "last_modified_time",
    ]
    .iter()
    .all(|c| cols.contains(*c));

    let mut reasons = empty_partial_reasons(req.batch_overflow);
    if !has_lifecycle {
        reasons.missing_lifecycle_column = true;
    }

    let tracked_map: BTreeMap<&str, &AntigravityTrackedTask> = req
        .tracked_tasks
        .iter()
        .map(|t| (t.task_id.as_str(), t))
        .collect();

    let source_col = if has_source { "source" } else { "NULL AS source" };
    let project_col = if has_project_id {
        "project_id"
    } else {
        "NULL AS project_id"
    };
    let ws_col = if cols.contains("workspace_uris") {
        "CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END AS workspace_uris"
    } else {
        "NULL AS workspace_uris"
    };

    let mut attention_by_root: BTreeMap<String, (AntigravityAttentionKind, bool)> = BTreeMap::new();
    let mut root_rows: BTreeMap<String, SummaryRow> = BTreeMap::new();
    let mut running_roots = BTreeSet::new();
    let mut delegated_roots = BTreeSet::new();
    let mut cleared_waiting_ids = Vec::new();
    let mut resumed_running_ids = Vec::new();
    let mut idle_ids = Vec::new();
    let mut retired_ids = Vec::new();
    let mut archived_ids = Vec::new();
    let mut viewed_ids = Vec::new();
    let mut unread = Vec::new();
    let mut titles = BTreeMap::new();
    let mut sidebar_projects = BTreeMap::new();
    let mut workspace_assignments = BTreeMap::new();

    let merge_attention = |map: &mut BTreeMap<String, (AntigravityAttentionKind, bool)>,
                           id: String,
                           next: AntigravityAttentionKind,
                           from_desc: bool| {
        match map.get_mut(&id) {
            None => {
                map.insert(id, (next, from_desc));
            }
            Some((existing, existing_desc)) => {
                if next == AntigravityAttentionKind::WaitingApproval {
                    *existing = next;
                }
                *existing_desc = *existing_desc || from_desc;
            }
        }
    };

    if has_lifecycle {
        let task_state_sql = format!(
            "SELECT conversation_id, coalesce(parent_conversation_id, ''), coalesce(nesting_depth, 0), \
             coalesce(status, ''), coalesce(not_fully_idle, 0), coalesce(killed, 0), \
             coalesce(last_user_input_step_index, -1), last_modified_time, {source_col}, \
             (raw_summary IS NOT NULL) AS has_summary, \
             coalesce(length(CAST(raw_summary AS BLOB)), 0) AS summary_bytes, \
             CASE WHEN length(CAST(raw_summary AS BLOB)) <= 65536 THEN CAST(raw_summary AS BLOB) END AS raw_summary, \
             {ws_col}, {project_col} \
             FROM conversation_summaries WHERE conversation_id = ? LIMIT 1"
        );
        let mut task_state_stmt = conn
            .prepare(&task_state_sql)
            .map_err(|_| SnapshotOpenError::Sqlite)?;

        let fetch_row = |stmt: &mut rusqlite::Statement<'_>, id: &str| -> Result<Option<SummaryRow>, SnapshotOpenError> {
            stmt.query_row([id], map_summary_row)
                .optional()
                .map_err(|_| SnapshotOpenError::Sqlite)
        };

        // 1. Scan active rows (LIMIT 33 to detect 33rd+ active conversation overflow!).
        if req.desktop_open {
            let source_filter = if has_source {
                format!("AND coalesce(source, '') != '{CLI_TRAJECTORY_SOURCE}'")
            } else {
                String::new()
            };
            let active_sql = format!(
                "SELECT conversation_id, coalesce(parent_conversation_id, ''), coalesce(nesting_depth, 0), \
                 coalesce(status, ''), coalesce(not_fully_idle, 0), coalesce(killed, 0), \
                 coalesce(last_user_input_step_index, -1), last_modified_time, {source_col}, \
                 (raw_summary IS NOT NULL) AS has_summary, \
                 coalesce(length(CAST(raw_summary AS BLOB)), 0) AS summary_bytes, \
                 CASE WHEN length(CAST(raw_summary AS BLOB)) <= 65536 THEN CAST(raw_summary AS BLOB) END AS raw_summary, \
                 {ws_col}, {project_col} \
                 FROM conversation_summaries \
                 WHERE coalesce(killed, 0) = 0 {source_filter} \
                   AND (status != 'CASCADE_RUN_STATUS_IDLE' OR coalesce(not_fully_idle, 0) != 0) \
                 ORDER BY last_modified_time DESC LIMIT 33"
            );
            let mut active_stmt = conn
                .prepare(&active_sql)
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            let mut active_rows = active_stmt
                .query_map([], map_summary_row)
                .map_err(|_| SnapshotOpenError::Sqlite)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| SnapshotOpenError::Sqlite)?;

            if active_rows.len() > ACTIVE_ROW_LIMIT {
                reasons.active_rows_overflow = true;
                active_rows.truncate(ACTIVE_ROW_LIMIT);
            }

            for row in active_rows {
                if row.source.as_deref() == Some(CLI_TRAJECTORY_SOURCE) {
                    continue;
                }
                if row.has_summary && row.summary_bytes as usize > MAX_SUMMARY_BYTES {
                    reasons.summary_truncated = true;
                    continue;
                }
                let decoded = match row.raw_summary.as_deref() {
                    Some(bytes) => match decode_raw_summary(bytes) {
                        Some(d) => d,
                        None => {
                            reasons.unknown_waiting_field = true;
                            continue;
                        }
                    },
                    None => continue,
                };
                if decoded.unknown_waiting_wire {
                    reasons.unknown_waiting_field = true;
                }
                if decoded.archived {
                    continue;
                }

                let top_level_user = row.parent_conversation_id.is_empty()
                    && row.nesting_depth == 0
                    && row.killed == 0
                    && row.last_user_input_step_index >= 0;
                if top_level_user
                    && !tracked_map.contains_key(row.conversation_id.as_str())
                    && is_antigravity_conversation_id(&row.conversation_id)
                {
                    if row.status == "CASCADE_RUN_STATUS_RUNNING" {
                        root_rows.insert(row.conversation_id.clone(), row.clone());
                        running_roots.insert(row.conversation_id.clone());
                    } else if row.status == "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle != 0 {
                        let busy = has_running_descendant(conn, &row.conversation_id)?;
                        root_rows.insert(row.conversation_id.clone(), row.clone());
                        if busy {
                            running_roots.insert(row.conversation_id.clone());
                        } else {
                            delegated_roots.insert(row.conversation_id.clone());
                        }
                    }
                }

                if let Some(attn) = decoded.attention {
                    let is_descendant = !row.parent_conversation_id.is_empty() || row.nesting_depth > 0;
                    match resolve_root_row(&row, &tracked_map, &mut |pid| {
                        fetch_row(&mut task_state_stmt, pid)
                    })? {
                        RootResolution::DepthExceeded => {
                            reasons.descendant_overflow = true;
                        }
                        RootResolution::Ignored => {}
                        RootResolution::Root(root)
                            if is_antigravity_conversation_id(&root.conversation_id) =>
                        {
                            let root_archived = if root.conversation_id == row.conversation_id {
                                decoded.archived
                            } else if root.has_summary
                                && root.summary_bytes as usize > MAX_SUMMARY_BYTES
                            {
                                reasons.summary_truncated = true;
                                false
                            } else {
                                match root.raw_summary.as_deref() {
                                    Some(bytes) => match decode_raw_summary(bytes) {
                                        Some(d) => d.archived,
                                        None => {
                                            reasons.unknown_waiting_field = true;
                                            false
                                        }
                                    },
                                    None => false,
                                }
                            };
                            if !root_archived {
                                let root_id = root.conversation_id.clone();
                                root_rows.insert(root_id.clone(), *root);
                                merge_attention(&mut attention_by_root, root_id, attn, is_descendant);
                            }
                        }
                        RootResolution::Root(_) => {}
                    }
                }
            }

            // Also scan settled rows for waiting attention or unread completions.
            let settled_sql = format!(
                "SELECT conversation_id, coalesce(parent_conversation_id, ''), coalesce(nesting_depth, 0), \
                 coalesce(status, ''), coalesce(not_fully_idle, 0), coalesce(killed, 0), \
                 coalesce(last_user_input_step_index, -1), last_modified_time, {source_col}, \
                 (raw_summary IS NOT NULL) AS has_summary, \
                 coalesce(length(CAST(raw_summary AS BLOB)), 0) AS summary_bytes, \
                 CASE WHEN length(CAST(raw_summary AS BLOB)) <= 65536 THEN CAST(raw_summary AS BLOB) END AS raw_summary, \
                 {ws_col}, {project_col} \
                 FROM conversation_summaries \
                 WHERE status = 'CASCADE_RUN_STATUS_IDLE' AND coalesce(parent_conversation_id, '') = '' \
                   AND coalesce(nesting_depth, 0) = 0 AND coalesce(last_user_input_step_index, -1) >= 0 \
                   AND coalesce(not_fully_idle, 0) = 0 AND coalesce(killed, 0) = 0 {source_filter} \
                 ORDER BY last_modified_time DESC LIMIT 32"
            );
            let mut settled_stmt = conn
                .prepare(&settled_sql)
                .map_err(|_| SnapshotOpenError::Sqlite)?;
            let settled_rows = settled_stmt
                .query_map([], map_summary_row)
                .map_err(|_| SnapshotOpenError::Sqlite)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| SnapshotOpenError::Sqlite)?;

            for row in settled_rows {
                if row.has_summary && row.summary_bytes as usize > MAX_SUMMARY_BYTES {
                    reasons.summary_truncated = true;
                    continue;
                }
                let obs = match row.raw_summary.as_deref() {
                    Some(bytes) => match decode_raw_summary(bytes) {
                        Some(d) => d,
                        None => {
                            reasons.unknown_waiting_field = true;
                            continue;
                        }
                    },
                    None => continue,
                };
                if obs.unknown_waiting_wire {
                    reasons.unknown_waiting_field = true;
                }
                if obs.archived {
                    continue;
                }
                if let Some(attn) = obs.attention {
                    root_rows.insert(row.conversation_id.clone(), row.clone());
                    merge_attention(&mut attention_by_root, row.conversation_id.clone(), attn, false);
                } else if req.include_receipts
                    && let (Some(view_ms), Some(mod_str)) = (obs.view_ms, row.last_modified_time.as_deref())
                    && let Some(mod_ms) = parse_sql_time_ms(mod_str)
                    && view_ms >= 0
                    && view_ms <= req.now_ms + 5_000
                    && mod_ms <= req.now_ms + 5_000
                    && mod_ms > view_ms + 500
                    && is_antigravity_conversation_id(&row.conversation_id)
                {
                    let cid = sha256_hex(
                        format!("antigravity-unread:{}:{mod_str}", row.conversation_id).as_bytes(),
                    );
                    unread.push(AntigravityUnreadItem {
                        conversation_id: row.conversation_id.clone(),
                        completion_id: cid,
                        modified_ms: mod_ms,
                        workspace_root: row.workspace_uris.as_deref().and_then(single_workspace_root),
                        sidebar_project_id: row.project_id.as_deref().and_then(sidebar_uuid),
                    });
                }
            }
        }

        // 2. Inspect every tracked task (waiting, running, completion, dormant).
        for task in &req.tracked_tasks {
            let status_lower = task.status.to_ascii_lowercase();
            let row_opt = fetch_row(&mut task_state_stmt, &task.task_id)?;
            let Some(row) = row_opt else {
                if req.desktop_open {
                    if is_completion_status(&status_lower) && task.backfill {
                        archived_ids.push(task.task_id.clone());
                    } else if status_lower == "confirmed"
                        || req.now_ms - task.updated_at_ms >= MISSING_ROW_GRACE_MS
                    {
                        retired_ids.push(task.task_id.clone());
                    }
                }
                continue;
            };
            if row.has_summary && row.summary_bytes as usize > MAX_SUMMARY_BYTES {
                reasons.summary_truncated = true;
                continue;
            }
            let obs = match row.raw_summary.as_deref() {
                Some(bytes) => match decode_raw_summary(bytes) {
                    Some(d) => d,
                    None => {
                        reasons.unknown_waiting_field = true;
                        continue;
                    }
                },
                None => continue,
            };
            if obs.unknown_waiting_wire {
                reasons.unknown_waiting_field = true;
            }
            // Subagent / nested conversations must never survive as standalone tracked tasks
            // (active waiting descendants are already promoted to their root parent in step 1).
            if !row.parent_conversation_id.is_empty() || row.nesting_depth > 0 {
                if req.desktop_open {
                    if is_completion_status(&status_lower) && task.backfill {
                        archived_ids.push(task.task_id.clone());
                    } else {
                        retired_ids.push(task.task_id.clone());
                    }
                }
                continue;
            }

            if is_actionable_attention_status(&status_lower) {
                if attention_by_root.contains_key(&task.task_id) {
                    continue;
                }
                if row.killed != 0 || obs.archived {
                    retired_ids.push(task.task_id.clone());
                    continue;
                }
                if obs.unknown_waiting_wire {
                    continue;
                }
                if let Some(attn) = obs.attention
                    && row.parent_conversation_id.is_empty()
                    && row.nesting_depth == 0
                {
                    root_rows.insert(task.task_id.clone(), row.clone());
                    merge_attention(&mut attention_by_root, task.task_id.clone(), attn, false);
                    continue;
                }
                // Check active descendants beyond recent-32 window before clearing waiting attention!
                let desc_check = inspect_active_descendants(conn, &task.task_id)?;
                if desc_check.overflow {
                    reasons.descendant_overflow = true;
                }
                if desc_check.summary_truncated {
                    reasons.summary_truncated = true;
                }
                if desc_check.unknown_waiting {
                    reasons.unknown_waiting_field = true;
                }
                if let Some(attn) = desc_check.attention {
                    merge_attention(&mut attention_by_root, task.task_id.clone(), attn, true);
                    continue;
                }
                if desc_check.overflow || desc_check.summary_truncated || desc_check.unknown_waiting {
                    continue;
                }
                let child_busy = if row.status == "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle == 0 {
                    task.has_active_delegation || has_running_descendant(conn, &task.task_id)?
                } else {
                    false
                };
                cleared_waiting_ids.push(task.task_id.clone());
                if !child_busy && row.status == "CASCADE_RUN_STATUS_IDLE" && row.not_fully_idle == 0 {
                    idle_ids.push(task.task_id.clone());
                } else {
                    resumed_running_ids.push(task.task_id.clone());
                }
            } else if status_lower == "running" {
                let modified_ms = row.last_modified_time.as_deref().and_then(parse_sql_time_ms);
                if obs.archived
                    || row.source.as_deref() == Some(CLI_TRAJECTORY_SOURCE)
                    || (row.killed != 0
                        && modified_ms.is_none_or(|m| m >= task.updated_at_ms - ANTIGRAVITY_DB_LAG_MS))
                {
                    if req.desktop_open {
                        retired_ids.push(task.task_id.clone());
                    }
                    continue;
                }
                if req.desktop_open
                    && !attention_by_root.contains_key(&task.task_id)
                    && let Some(ref attn) = obs.attention
                    && row.parent_conversation_id.is_empty()
                    && row.nesting_depth == 0
                {
                    root_rows.insert(task.task_id.clone(), row.clone());
                    merge_attention(&mut attention_by_root, task.task_id.clone(), attn.clone(), false);
                    continue;
                }
                if attention_by_root.contains_key(&task.task_id) || obs.attention.is_some() {
                    continue;
                }
                if row.status == "CASCADE_RUN_STATUS_IDLE"
                    && row.parent_conversation_id.is_empty()
                    && row.nesting_depth == 0
                    && row.not_fully_idle == 0
                    && row.killed == 0
                    && !task.has_active_delegation
                    && req.now_ms - task.updated_at_ms >= ANTIGRAVITY_RUNNING_SETTLE_MS
                    && let Some(mod_ms) = modified_ms
                    && mod_ms <= req.now_ms + 5_000
                    && mod_ms >= task.updated_at_ms - ANTIGRAVITY_DB_LAG_MS
                    && !has_running_descendant(conn, &task.task_id)?
                    && let Some(view_ms) = obs.view_ms
                    && view_ms <= req.now_ms + 5_000
                    && view_ms >= mod_ms - 500
                {
                    idle_ids.push(task.task_id.clone());
                }
            } else if is_completion_status(&status_lower) {
                if obs.archived || row.source.as_deref() == Some(CLI_TRAJECTORY_SOURCE) {
                    if task.backfill {
                        archived_ids.push(task.task_id.clone());
                    } else {
                        retired_ids.push(task.task_id.clone());
                    }
                } else if req.include_receipts
                    && !obs.unknown_waiting_wire
                    && obs.attention.is_none()
                    && let Some(view_ms) = obs.view_ms
                {
                    let modified_ms = row.last_modified_time.as_deref().and_then(parse_sql_time_ms);
                    if antigravity_completion_viewed(
                        req.now_ms,
                        task.updated_at_ms,
                        task.backfill,
                        modified_ms,
                        view_ms,
                    ) {
                        viewed_ids.push(task.task_id.clone());
                    }
                }
            }
        }
    }

    // Optional metadata reads (titles, sidebar project UUID, workspace assignment).
    if req.include_titles
        && has_title
        && let Ok(mut stmt) = conn.prepare(
            "SELECT substr(title, 1, 256) AS title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
        )
    {
        for task in req.tracked_tasks.iter().take(32) {
            if let Ok(Some(raw_title)) = stmt
                .query_row([&task.task_id], |r| r.get::<_, Option<String>>(0))
                .optional()
            {
                let clean = raw_title.as_deref().and_then(presentation_title);
                if clean != task.current_title {
                    titles.insert(task.task_id.clone(), clean);
                }
            }
        }
    }
    if req.include_workspace_metadata
        && has_project_id
        && let Ok(mut stmt) = conn.prepare(
            "SELECT project_id, CASE WHEN length(CAST(workspace_uris AS BLOB)) <= 65536 THEN workspace_uris END, \
             length(CAST(workspace_uris AS BLOB)) FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
        )
    {
        for task in req.tracked_tasks.iter().take(32) {
            if let Ok(Some((proj_id, uris, uri_bytes))) = stmt
                .query_row([&task.task_id], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<i64>>(2)?,
                    ))
                })
                .optional()
            {
                let next_sidebar = proj_id.as_deref().and_then(sidebar_uuid);
                if next_sidebar != task.current_sidebar_project_id {
                    sidebar_projects.insert(task.task_id.clone(), next_sidebar);
                }
                if uri_bytes.is_none_or(|b| b <= 65_536)
                    && let Some(ws_opt) =
                        classify_workspace_uris(proj_id.as_deref(), uris.as_deref())
                {
                    workspace_assignments.insert(task.task_id.clone(), ws_opt);
                }
            }
        }
    }

    // Never emit unread backfill for a root conversation that already has an explicit
    // approval/input attention finding in this same snapshot (including descendant-promoted approval).
    unread.retain(|item| !attention_by_root.contains_key(&item.conversation_id));

    let attention_findings: Vec<AntigravityAttentionFinding> = attention_by_root
        .into_iter()
        .map(|(id, (attention, from_descendant))| {
            let row = root_rows.get(&id);
            AntigravityAttentionFinding {
                conversation_id: id,
                attention,
                workspace_root: row.and_then(|r| r.workspace_uris.as_deref()).and_then(single_workspace_root),
                sidebar_project_id: row.and_then(|r| r.project_id.as_deref()).and_then(sidebar_uuid),
                from_descendant,
            }
        })
        .collect();

    let new_running: Vec<AntigravityNewRunning> = running_roots
        .iter()
        .chain(delegated_roots.iter())
        .filter(|id| !attention_findings.iter().any(|f| f.conversation_id == **id))
        .map(|id| {
            let row = root_rows.get(id);
            AntigravityNewRunning {
                conversation_id: id.clone(),
                workspace_root: row.and_then(|r| r.workspace_uris.as_deref()).and_then(single_workspace_root),
                sidebar_project_id: row.and_then(|r| r.project_id.as_deref()).and_then(sidebar_uuid),
                requires_delegation: !running_roots.contains(id) && delegated_roots.contains(id),
            }
        })
        .collect();

    let coverage = if reasons.any() {
        SampleCoverage::Partial
    } else {
        SampleCoverage::Complete
    };

    // On Partial coverage, ACCEPT new positive attention findings,
    // but STRICTLY FORBID clearing/retiring/marking-viewed any existing waiting state!
    if coverage == SampleCoverage::Partial {
        cleared_waiting_ids.clear();
        resumed_running_ids.clear();
        idle_ids.clear();
        retired_ids.clear();
        archived_ids.clear();
        viewed_ids.clear();
    }

    Ok(AntigravityAttentionResponse {
        coverage,
        error_code: None,
        partial_reasons: reasons,
        attention_findings,
        cleared_waiting_ids,
        resumed_running_ids,
        idle_ids,
        retired_ids,
        archived_ids,
        viewed_ids,
        new_running,
        unread,
        titles,
        sidebar_projects,
        workspace_assignments,
    })
}

fn map_summary_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SummaryRow> {
    Ok(SummaryRow {
        conversation_id: row.get(0)?,
        parent_conversation_id: row.get(1)?,
        nesting_depth: row.get(2)?,
        status: row.get(3)?,
        not_fully_idle: row.get(4)?,
        killed: row.get(5)?,
        last_user_input_step_index: row.get(6)?,
        last_modified_time: row.get(7)?,
        source: row.get(8)?,
        has_summary: row.get::<_, i64>(9)? != 0,
        summary_bytes: row.get(10)?,
        raw_summary: row.get(11)?,
        workspace_uris: row.get(12)?,
        project_id: row.get(13)?,
    })
}

enum RootResolution {
    Root(Box<SummaryRow>),
    Ignored,
    DepthExceeded,
}

fn resolve_root_row<F>(
    start: &SummaryRow,
    tracked: &BTreeMap<&str, &AntigravityTrackedTask>,
    fetch: &mut F,
) -> Result<RootResolution, SnapshotOpenError>
where
    F: FnMut(&str) -> Result<Option<SummaryRow>, SnapshotOpenError>,
{
    let mut cur = start.clone();
    for _ in 0..4 {
        if cur.parent_conversation_id.is_empty() && cur.nesting_depth == 0 {
            if cur.killed == 0
                && cur.source.as_deref() != Some(CLI_TRAJECTORY_SOURCE)
                && (cur.last_user_input_step_index >= 0
                    || tracked.contains_key(cur.conversation_id.as_str()))
            {
                return Ok(RootResolution::Root(Box::new(cur)));
            }
            return Ok(RootResolution::Ignored);
        }
        if cur.parent_conversation_id.is_empty() {
            return Ok(RootResolution::Ignored);
        }
        let Some(parent) = fetch(&cur.parent_conversation_id)? else {
            return Ok(RootResolution::DepthExceeded);
        };
        cur = parent;
    }
    Ok(RootResolution::DepthExceeded)
}

fn has_running_descendant(conn: &Connection, root_id: &str) -> Result<bool, SnapshotOpenError> {
    const SQL: &str = "WITH RECURSIVE children(id) AS (\
        SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ? \
        UNION \
        SELECT c.conversation_id FROM conversation_summaries c JOIN children ON c.parent_conversation_id = children.id\
    ) SELECT EXISTS (SELECT 1 FROM children JOIN conversation_summaries c ON c.conversation_id = children.id \
      WHERE coalesce(c.killed, 0) = 0 AND (c.status IS NOT 'CASCADE_RUN_STATUS_IDLE' OR c.not_fully_idle IS NOT 0))";
    let busy: i64 = conn
        .query_row(SQL, [root_id], |r| r.get(0))
        .map_err(|_| SnapshotOpenError::Sqlite)?;
    Ok(busy != 0)
}

struct DescendantInspection {
    overflow: bool,
    summary_truncated: bool,
    unknown_waiting: bool,
    attention: Option<AntigravityAttentionKind>,
}

fn inspect_active_descendants(
    conn: &Connection,
    root_id: &str,
) -> Result<DescendantInspection, SnapshotOpenError> {
    const SQL: &str = "WITH RECURSIVE children(id) AS (\
        SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ? \
        UNION \
        SELECT c.conversation_id FROM conversation_summaries c JOIN children ON c.parent_conversation_id = children.id\
    ) SELECT (c.raw_summary IS NOT NULL) AS has_summary, \
      coalesce(length(CAST(c.raw_summary AS BLOB)), 0) AS summary_bytes, \
      CASE WHEN length(CAST(c.raw_summary AS BLOB)) <= 65536 THEN CAST(c.raw_summary AS BLOB) END AS raw_summary \
      FROM children JOIN conversation_summaries c ON c.conversation_id = children.id \
      WHERE coalesce(c.killed, 0) = 0 AND (c.status IS NOT 'CASCADE_RUN_STATUS_IDLE' OR c.not_fully_idle IS NOT 0) \
      LIMIT 33";
    let mut stmt = conn.prepare(SQL).map_err(|_| SnapshotOpenError::Sqlite)?;
    let rows = stmt
        .query_map([root_id], |r| {
            Ok((
                r.get::<_, i64>(0)? != 0,
                r.get::<_, i64>(1)?,
                r.get::<_, Option<Vec<u8>>>(2)?,
            ))
        })
        .map_err(|_| SnapshotOpenError::Sqlite)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| SnapshotOpenError::Sqlite)?;

    let mut out = DescendantInspection {
        overflow: rows.len() > DESCENDANT_LIMIT,
        summary_truncated: false,
        unknown_waiting: false,
        attention: None,
    };
    for (has_summary, summary_bytes, raw_summary) in rows.into_iter().take(DESCENDANT_LIMIT) {
        if !has_summary {
            continue;
        }
        if summary_bytes as usize > MAX_SUMMARY_BYTES {
            out.summary_truncated = true;
            continue;
        }
        match raw_summary.as_deref().and_then(decode_raw_summary) {
            None => out.unknown_waiting = true,
            Some(obs) => {
                if obs.unknown_waiting_wire {
                    out.unknown_waiting = true;
                }
                if !obs.archived
                    && let Some(attn) = obs.attention
                    && (out.attention.is_none()
                        || attn == AntigravityAttentionKind::WaitingApproval)
                {
                    out.attention = Some(attn);
                }
            }
        }
    }
    Ok(out)
}

fn parse_sql_time_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    let replaced = trimmed.replace(' ', "T");
    let has_tz = replaced.ends_with('Z')
        || replaced.ends_with('z')
        || replaced
            .as_bytes()
            .get(replaced.len().saturating_sub(6))
            .is_some_and(|b| matches!(b, b'+' | b'-'));
    let iso = if has_tz { replaced } else { format!("{replaced}Z") };
    let dt = OffsetDateTime::parse(&iso, &Rfc3339).ok()?;
    Some((dt.unix_timestamp_nanos() / 1_000_000) as i64)
}

fn parse_workspace_uris(raw: &str) -> Option<Vec<String>> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let arr = val.as_array()?;
    if arr.is_empty() || arr.len() > 32 {
        return None;
    }
    let mut roots = Vec::with_capacity(arr.len());
    for item in arr {
        let uri = item.as_str()?;
        if uri.trim() != uri
            || !uri.starts_with("file:///")
            || uri.contains(['?', '#'])
            || uri.chars().any(char::is_control)
        {
            return None;
        }
        let path_part = &uri["file://".len()..];
        let decoded = percent_decode_path(path_part)?;
        let trimmed = decoded.trim_end_matches('/');
        if !trimmed.starts_with('/')
            || trimmed.trim() != trimmed
            || trimmed.len() > 4096
            || trimmed.chars().any(char::is_control)
        {
            return None;
        }
        roots.push(trimmed.to_owned());
    }
    Some(roots)
}

fn percent_decode_path(input: &str) -> Option<String> {
    let mut out = Vec::with_capacity(input.len());
    let mut bytes = input.bytes();
    while let Some(b) = bytes.next() {
        if b != b'%' {
            out.push(b);
            continue;
        }
        let hi = char::from(bytes.next()?).to_digit(16)?;
        let lo = char::from(bytes.next()?).to_digit(16)?;
        let decoded = (hi * 16 + lo) as u8;
        if decoded == b'/' || decoded == 0 {
            return None;
        }
        out.push(decoded);
    }
    String::from_utf8(out).ok()
}

fn single_workspace_root(raw: &str) -> Option<String> {
    let roots = parse_workspace_uris(raw)?;
    let unique: BTreeSet<String> = roots.into_iter().collect();
    (unique.len() == 1).then(|| unique.into_iter().next().expect("len 1"))
}

fn classify_workspace_uris(project_id: Option<&str>, uris: Option<&str>) -> Option<Option<String>> {
    let raw = uris?.trim();
    if raw.is_empty() || raw == "[]" {
        return (project_id == Some("outside-of-project")).then_some(None);
    }
    let roots = parse_workspace_uris(raw)?;
    let unique: BTreeSet<String> = roots.into_iter().collect();
    if unique.len() == 1 {
        Some(unique.into_iter().next())
    } else if unique.len() > 1 {
        Some(None)
    } else {
        None
    }
}

fn sidebar_uuid(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    is_uuid_lower(&lower).then_some(lower)
}

fn antigravity_completion_viewed(
    now_ms: i64,
    updated_at_ms: i64,
    backfill: bool,
    modified_ms: Option<i64>,
    view_ms: i64,
) -> bool {
    if view_ms > now_ms + 5_000 {
        return false;
    }
    match modified_ms {
        Some(mod_ms) => {
            // The SQLite row must have observed the current reply (within allowed DB flush lag)
            // before its view timestamp can prove the user read this reply.
            mod_ms <= now_ms + 5_000
                && mod_ms >= updated_at_ms - ANTIGRAVITY_DB_LAG_MS
                && view_ms >= updated_at_ms - ANTIGRAVITY_DB_LAG_MS
                && view_ms >= mod_ms - 500
        }
        None => !backfill && view_ms >= updated_at_ms,
    }
}

fn presentation_title(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let normalized = nfc(cleaned.trim());
    let truncated: String = normalized.chars().take(128).collect();
    let trimmed = truncated.trim_end();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}
