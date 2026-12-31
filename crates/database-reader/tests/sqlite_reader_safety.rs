//! Integration tests for the isolated `database-reader` binary covering:
//! - Antigravity attention Partial coverage triggers (33rd active row overflow,
//!   over-64-KiB `raw_summary` truncation, over-32 active descendants, unknown wire type on field 8)
//!   keeping positive `attention_findings` while strictly forbidding negative clearances.
//! - Grok Build strict non-fallback when modern `session.sqlite` exists
//!   (corrupt/unbounded `session.sqlite` NEVER falls back to legacy `state.vscdb`), and Codex
//!   identity mismatch fail-closed.

use coding_lights_core::health::SampleCoverage;
use coding_lights_core::hosts::sha256_hex;
use coding_lights_os_lite::reader_protocol::{
    AntigravityAttentionKind, AntigravityAttentionRequest, AntigravityTrackedTask,
    CodexStateDbRequest, CodexTurnReadReceipt, GrokBuildMetadataRequest, ReaderRequest,
    ReaderResponse,
};
use rusqlite::Connection;
use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn reader_bin() -> &'static str {
    env!("CARGO_BIN_EXE_database-reader")
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn invoke_reader(req: &ReaderRequest) -> ReaderResponse {
    let payload = serde_json::to_vec(req).expect("serialize request");
    let mut child = Command::new(reader_bin())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn database-reader");
    child
        .stdin
        .as_mut()
        .expect("stdin")
        .write_all(&payload)
        .expect("write stdin");
    let output = child.wait_with_output().expect("wait database-reader");
    assert!(
        output.status.success(),
        "database-reader exited non-zero; stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice::<ReaderResponse>(&output.stdout).expect("parse ReaderResponse")
}

fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        out.push(b);
        if v == 0 {
            break;
        }
    }
}

fn encode_len_delimited(field: u32, payload: &[u8], out: &mut Vec<u8>) {
    encode_varint(((field as u64) << 3) | 2, out);
    encode_varint(payload.len() as u64, out);
    out.extend_from_slice(payload);
}

fn encode_summary_with_waiting_approval() -> Vec<u8> {
    // Real Antigravity raw_summary schema:
    // Field 8 (wire 2) -> member 1 (wire 2) -> step_field 56 (wire 2) -> int_field 2 (permission) = 1
    let mut interaction = Vec::new();
    encode_varint(2 << 3, &mut interaction);
    encode_varint(1, &mut interaction);

    let mut step = Vec::new();
    encode_len_delimited(56, &interaction, &mut step);

    let mut waiting_entry = Vec::new();
    encode_len_delimited(1, &step, &mut waiting_entry);

    let mut root = Vec::new();
    encode_len_delimited(8, &waiting_entry, &mut root);
    root
}

fn encode_summary_with_unknown_wire_on_field_8() -> Vec<u8> {
    // Field 8 with wire type 5 (32-bit fixed) instead of wire type 2 -> unknown_waiting_wire!
    let mut root = Vec::new();
    encode_varint((8 << 3) | 5, &mut root);
    root.extend_from_slice(&[1, 2, 3, 4]);
    root
}

fn encode_summary_with_unknown_interaction_subtype() -> Vec<u8> {
    // Valid field 8 -> member 1 -> step_field 56 -> unknown int_field 99 (neither permission nor question)!
    let mut interaction = Vec::new();
    encode_varint(99 << 3, &mut interaction);
    encode_varint(1, &mut interaction);

    let mut step = Vec::new();
    encode_len_delimited(56, &interaction, &mut step);

    let mut waiting_entry = Vec::new();
    encode_len_delimited(1, &step, &mut waiting_entry);

    let mut root = Vec::new();
    encode_len_delimited(8, &waiting_entry, &mut root);
    root
}

fn encode_summary_idle_viewed(view_sec: u64) -> Vec<u8> {
    // Real Antigravity raw_summary schema:
    // Field 15 (wire 2, annotations) -> ann_field 7 (wire 2, Timestamp) -> field 1 (seconds)
    let mut ts = Vec::new();
    encode_varint(1 << 3, &mut ts);
    encode_varint(view_sec, &mut ts);

    let mut ann = Vec::new();
    encode_len_delimited(7, &ts, &mut ann);

    let mut root = Vec::new();
    encode_len_delimited(15, &ann, &mut root);
    root
}

fn create_antigravity_db(path: &Path) -> Connection {
    let conn = Connection::open(path).expect("open sqlite");
    conn.execute_batch(
        "CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            parent_conversation_id TEXT NOT NULL DEFAULT '',
            nesting_depth INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'CASCADE_RUN_STATUS_IDLE',
            not_fully_idle INTEGER NOT NULL DEFAULT 0,
            killed INTEGER NOT NULL DEFAULT 0,
            last_user_input_step_index INTEGER NOT NULL DEFAULT 1,
            last_modified_time TEXT,
            source TEXT,
            raw_summary BLOB,
            workspace_uris TEXT,
            project_id TEXT,
            title TEXT
        );",
    )
    .expect("create schema");
    conn
}

#[cfg(target_os = "macos")]
#[test]
fn antigravity_partial_coverage_triggers_and_forbids_negative_clearance() {
    let tmp = TempDir::new("cl-ag-partial");
    let now_ms: i64 = 1_780_308_000_000;
    let tracked_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let new_waiting_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    // Case A1: True 33rd+ active row overflow — 33 NEWER filler active rows (`10:00:05`) push the
    // waiting conversation (`10:00:01`) past `LIMIT 32`! Must report `SampleCoverage::Partial` +
    // `active_rows_overflow` and MUST NOT clear tracked waiting tasks.
    {
        let db = tmp.path.join("case_true_rank34_overflow.db");
        let conn = create_antigravity_db(&db);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![tracked_id, encode_summary_idle_viewed(1_780_308_001)],
        )
        .unwrap();
        // Waiting task is OLDER (`10:00:01`) than the 33 filler rows (`10:00:05`) so it truly falls beyond LIMIT 32!
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:01Z', ?2)",
            rusqlite::params![new_waiting_id, encode_summary_with_waiting_approval()],
        )
        .unwrap();
        for i in 0..33u32 {
            let cid = format!("11111111-1111-4111-8111-{i:012}");
            conn.execute(
                "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time)
                 VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:05Z')",
                [cid],
            )
            .unwrap();
        }
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response variant");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.active_rows_overflow);
        assert!(
            ag.cleared_waiting_ids.is_empty()
                && ag.idle_ids.is_empty()
                && ag.resumed_running_ids.is_empty()
                && ag.retired_ids.is_empty(),
            "negative clearances MUST be empty when 33rd+ row overflows"
        );
    }

    // Case A2: Positive waiting finding within top 32 alongside >32 active rows MUST still be reported
    // under Partial while negative clearances remain emptied!
    {
        let db = tmp.path.join("case_overflow_positive.db");
        let conn = create_antigravity_db(&db);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![tracked_id, encode_summary_idle_viewed(1_780_308_001)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:06Z', ?2)",
            rusqlite::params![new_waiting_id, encode_summary_with_waiting_approval()],
        )
        .unwrap();
        for i in 0..33u32 {
            let cid = format!("11111111-1111-4111-8111-{i:012}");
            conn.execute(
                "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time)
                 VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:04Z')",
                [cid],
            )
            .unwrap();
        }
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response variant");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.active_rows_overflow);
        assert!(
            ag.attention_findings
                .iter()
                .any(|f| f.conversation_id == new_waiting_id
                    && f.attention == AntigravityAttentionKind::WaitingApproval),
            "positive waiting finding MUST be preserved under Partial"
        );
        assert!(ag.cleared_waiting_ids.is_empty());
    }

    // Case B: >64 KiB raw_summary truncation -> Partial + summary_truncated!
    {
        let db = tmp.path.join("case_summary_65k.db");
        let conn = create_antigravity_db(&db);
        let oversized = vec![0x41u8; 65 * 1024];
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:05Z', ?2)",
            rusqlite::params![tracked_id, oversized],
        )
        .unwrap();
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.summary_truncated);
        assert!(ag.cleared_waiting_ids.is_empty());
    }

    // Case C: >32 active descendants under tracked waiting root -> Partial + descendant_overflow!
    {
        let db = tmp.path.join("case_descendants.db");
        let conn = create_antigravity_db(&db);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![tracked_id, encode_summary_idle_viewed(1_780_308_001)],
        )
        .unwrap();
        for i in 0..33u32 {
            let child_id = format!("22222222-2222-4222-8222-{i:012}");
            conn.execute(
                "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time)
                 VALUES (?1, ?2, 1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:04Z')",
                rusqlite::params![child_id, tracked_id],
            )
            .unwrap();
        }
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.descendant_overflow);
        assert!(ag.cleared_waiting_ids.is_empty());
    }

    // Case D: unknown wire type on field 8 -> Partial + unknown_waiting_field!
    {
        let db = tmp.path.join("case_unknown_wire.db");
        let conn = create_antigravity_db(&db);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:05Z', ?2)",
            rusqlite::params![tracked_id, encode_summary_with_unknown_wire_on_field_8()],
        )
        .unwrap();
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.unknown_waiting_field);
        assert!(ag.cleared_waiting_ids.is_empty());
    }

    // Case D2: Internal unknown interaction subtype inside field 56 -> Partial + unknown_waiting_field!
    {
        let db = tmp.path.join("case_unknown_subtype.db");
        let conn = create_antigravity_db(&db);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:05Z', ?2)",
            rusqlite::params![tracked_id, encode_summary_with_unknown_interaction_subtype()],
        )
        .unwrap();
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.unknown_waiting_field);
        assert!(ag.cleared_waiting_ids.is_empty());
    }

    // Case D3: Deep >4-level parent chain -> resolve_root_row exhausts 4 hops -> Partial + descendant_overflow!
    {
        let db = tmp.path.join("case_deep_chain.db");
        let conn = create_antigravity_db(&db);
        let ids = [
            "33333333-3333-4333-8333-000000000000",
            "33333333-3333-4333-8333-000000000001",
            "33333333-3333-4333-8333-000000000002",
            "33333333-3333-4333-8333-000000000003",
            "33333333-3333-4333-8333-000000000004",
            "33333333-3333-4333-8333-000000000005",
        ];
        for (depth, id) in ids.iter().enumerate() {
            let parent = if depth == 0 { "" } else { ids[depth - 1] };
            let summary = (depth == 5).then(encode_summary_with_waiting_approval);
            conn.execute(
                "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
                 VALUES (?1, ?2, ?3, 'CASCADE_RUN_STATUS_RUNNING', 1, '2026-06-01T10:00:05Z', ?4)",
                rusqlite::params![id, parent, depth as i64, summary],
            )
            .unwrap();
        }
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: Vec::new(),
                include_titles: false,
                include_receipts: false,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response");
        };
        assert_eq!(ag.coverage, SampleCoverage::Partial);
        assert!(ag.partial_reasons.descendant_overflow);
    }

    // Case E: Clean, bounded Complete DB cleanly clears waiting attention!
    {
        let db = tmp.path.join("case_complete.db");
        let conn = create_antigravity_db(&db);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![tracked_id, encode_summary_idle_viewed(1_780_308_001)],
        )
        .unwrap();
        drop(conn);

        let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
            AntigravityAttentionRequest {
                database_path: db.to_string_lossy().into_owned(),
                desktop_open: true,
                now_ms,
                tracked_tasks: vec![AntigravityTrackedTask {
                    task_id: tracked_id.to_owned(),
                    status: "waiting_approval".to_owned(),
                    updated_at_ms: now_ms - 5_000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                }],
                include_titles: false,
                include_receipts: true,
                include_workspace_metadata: false,
                batch_overflow: false,
            },
        ));
        let ReaderResponse::AntigravityAttention(ag) = resp else {
            panic!("unexpected response");
        };
        assert_eq!(ag.coverage, SampleCoverage::Complete);
        assert!(ag.cleared_waiting_ids.contains(&tracked_id.to_owned()));
        assert!(ag.idle_ids.contains(&tracked_id.to_owned()));
    }
}

#[cfg(target_os = "macos")]
#[test]
fn grok_corrupt_session_sqlite_never_falls_back_to_legacy_vscdb() {
    let tmp = TempDir::new("cl-grok-no-fallback");
    let conv_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    // Create a VALID legacy state.vscdb saying the conversation is viewed/archived!
    let legacy_dir = tmp
        .path
        .join("Library")
        .join("Application Support")
        .join("Cursor")
        .join("User")
        .join("globalStorage");
    fs::create_dir_all(&legacy_dir).unwrap();
    let legacy_db = legacy_dir.join("state.vscdb");
    {
        let conn = Connection::open(&legacy_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO composerHeaders VALUES (?1, ?2)",
            rusqlite::params![
                conv_id,
                format!(r#"{{"composerId":"{conv_id}","hasUnreadMessages":false,"isArchived":true,"name":"Legacy Title"}}"#)
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ItemTable VALUES ('cursor/glass.selectedAgent', ?1)",
            [conv_id],
        )
        .unwrap();
    }

    // Positive control FIRST: BEFORE modern `session.sqlite` exists, legacy `state.vscdb` IS readable!
    let pos_resp = invoke_reader(&ReaderRequest::GrokBuildMetadata(
        GrokBuildMetadataRequest {
            home_dir: tmp.path.to_string_lossy().into_owned(),
            view_ids: vec![conv_id.to_owned()],
            presentation_ids: vec![conv_id.to_owned()],
        },
    ));
    let ReaderResponse::GrokBuildMetadata(pos_meta) = pos_resp else {
        panic!("unexpected response");
    };
    assert!(pos_meta.modern_session_ids.is_empty());
    assert_eq!(
        pos_meta.states.get(conv_id).and_then(|s| s.has_unread_messages),
        Some(0),
        "positive control: legacy state.vscdb must be readable when modern session.sqlite is absent"
    );
    assert_eq!(
        pos_meta
            .presentations
            .get(conv_id)
            .and_then(|p| p.as_ref())
            .and_then(|p| p.title.as_deref()),
        Some("Legacy Title")
    );
    assert_eq!(pos_meta.selected_agent_id.as_deref(), Some(conv_id));

    // NOW create a CORRUPT modern `session.sqlite` at `~/.grok/agent-host-daemon/sessions/<id>/session.sqlite`.
    let modern_dir = tmp
        .path
        .join(".grok")
        .join("agent-host-daemon")
        .join("sessions")
        .join(conv_id);
    fs::create_dir_all(&modern_dir).unwrap();
    fs::write(modern_dir.join("session.sqlite"), b"not-a-valid-sqlite-file").unwrap();

    let resp = invoke_reader(&ReaderRequest::GrokBuildMetadata(
        GrokBuildMetadataRequest {
            home_dir: tmp.path.to_string_lossy().into_owned(),
            view_ids: vec![conv_id.to_owned()],
            presentation_ids: vec![conv_id.to_owned()],
        },
    ));
    let ReaderResponse::GrokBuildMetadata(meta) = resp else {
        panic!("unexpected response");
    };
    assert!(
        meta.modern_session_ids.contains(&conv_id.to_owned()),
        "corrupt modern session.sqlite must be recognized as a modern session"
    );
    assert!(
        meta.states.is_empty(),
        "corrupt modern session.sqlite MUST NOT fall back to legacy state.vscdb"
    );
    assert!(
        meta.presentations.values().all(Option::is_none),
        "corrupt modern session.sqlite MUST NOT read legacy presentations"
    );
    assert!(
        meta.selected_agent_id.is_none(),
        "corrupt modern session.sqlite MUST NOT leak legacy selection"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn codex_state_db_positive_and_negative_account_isolation() {
    let tmp = TempDir::new("cl-codex-ident");
    let db = tmp.path.join("state_5.sqlite");
    let tid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    let key_a = sha256_hex(
        serde_json::to_string(&("chatgpt", "acct-A", "user-A"))
            .unwrap()
            .as_bytes(),
    );
    let key_b = sha256_hex(
        serde_json::to_string(&("chatgpt", "acct-B", "user-B"))
            .unwrap()
            .as_bytes(),
    );
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                creator_account_id TEXT,
                creator_user_id TEXT,
                name TEXT
             );
             CREATE TABLE thread_read_receipts (
                thread_id TEXT PRIMARY KEY,
                first_unread_turn TEXT,
                revision TEXT,
                last_published_turn TEXT
             );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads VALUES (?1, 'acct-A', 'user-A', 'Hello Codex')",
            [tid],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO thread_read_receipts VALUES (?1, NULL, 'rev-1', 'turn-1')",
            [tid],
        )
        .unwrap();
    }

    // Positive control: matching 64-hex account A loads and returns Read receipt!
    let ok_resp = invoke_reader(&ReaderRequest::CodexStateDb(CodexStateDbRequest {
        database_path: db.to_string_lossy().into_owned(),
        expected_identity_key: key_a,
        receipt_thread_ids: vec![tid.to_owned()],
        tracked_desktop_thread_ids: Vec::new(),
        include_cold_boot_unread: false,
        title_thread_ids: vec![tid.to_owned()],
    }));
    let ReaderResponse::CodexStateDb(codex_ok) = ok_resp else {
        panic!("unexpected response");
    };
    assert!(codex_ok.loaded, "positive control must load state_5.sqlite");
    assert!(
        matches!(
            codex_ok.receipts_by_thread.get(tid),
            Some(CodexTurnReadReceipt::Read { revision, .. }) if revision == "rev-1"
        ),
        "matching account A must receive Read receipt, got {:?}",
        codex_ok.receipts_by_thread
    );

    // Negative control: valid 64-hex account B loads DB but MUST classify account A's thread as Unknown!
    let bad_resp = invoke_reader(&ReaderRequest::CodexStateDb(CodexStateDbRequest {
        database_path: db.to_string_lossy().into_owned(),
        expected_identity_key: key_b,
        receipt_thread_ids: vec![tid.to_owned()],
        tracked_desktop_thread_ids: Vec::new(),
        include_cold_boot_unread: false,
        title_thread_ids: vec![tid.to_owned()],
    }));
    let ReaderResponse::CodexStateDb(codex_bad) = bad_resp else {
        panic!("unexpected response");
    };
    assert!(codex_bad.loaded, "negative control must pass request validation & load DB");
    assert_eq!(
        codex_bad.receipts_by_thread.get(tid),
        Some(&CodexTurnReadReceipt::Unknown),
        "mismatched account B MUST classify account A's thread as Unknown, never Read"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn reader_identifies_codex_non_interactive_threads_and_retires_antigravity_subagent_tasks() {
    let tmp = TempDir::new("cl-non-interactive");
    let key_a = sha256_hex(serde_json::to_string(&("chatgpt", "acct-A", "user-A")).unwrap().as_bytes());
    let interactive_id = "22222222-2222-4222-8222-222222222001";
    let exec_id = "22222222-2222-4222-8222-222222222002";
    let archived_id = "22222222-2222-4222-8222-222222222003";
    let comp_hist_id = "22222222-2222-4222-8222-222222222004";
    let unknown_source_id = "22222222-2222-4222-8222-222222222005";
    let unknown_thread_source_id = "22222222-2222-4222-8222-222222222006";
    let automation_id = "22222222-2222-4222-8222-222222222007";

    let cdb = tmp.path.join("state_5.sqlite");
    {
        let conn = Connection::open(&cdb).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                creator_account_id TEXT,
                creator_user_id TEXT,
                source TEXT,
                archived INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL DEFAULT 0,
                thread_source TEXT
             );
             CREATE TABLE thread_read_receipts (
                thread_id TEXT PRIMARY KEY,
                first_unread_turn TEXT,
                revision TEXT,
                last_published_turn TEXT
             );",
        )
        .unwrap();
        for (id, src, arch, tsrc) in [
            (interactive_id, "vscode", 0, "user"),
            (exec_id, "exec", 0, "user"),
            (archived_id, "vscode", 1, "user"),
            (comp_hist_id, "vscode", 0, "computer_history"),
            (unknown_source_id, "future_desktop_surface", 0, "user"),
            (unknown_thread_source_id, "vscode", 0, "future_interactive_mode"),
            (automation_id, "vscode", 0, "automation"),
        ] {
            conn.execute(
                "INSERT INTO threads VALUES (?1, 'acct-A', 'user-A', ?2, ?3, 1780308000000, ?4)",
                rusqlite::params![id, src, arch, tsrc],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO thread_read_receipts VALUES (?1, 'turn-1', 'rev-1', 'turn-1')",
                [id],
            )
            .unwrap();
        }
    }
    let resp = invoke_reader(&ReaderRequest::CodexStateDb(CodexStateDbRequest {
        database_path: cdb.to_string_lossy().into_owned(),
        expected_identity_key: key_a,
        receipt_thread_ids: vec![
            unknown_thread_source_id.to_owned(),
            comp_hist_id.to_owned(),
            exec_id.to_owned(),
        ],
        tracked_desktop_thread_ids: vec![
            interactive_id.to_owned(),
            exec_id.to_owned(),
            archived_id.to_owned(),
            comp_hist_id.to_owned(),
            unknown_source_id.to_owned(),
            unknown_thread_source_id.to_owned(),
            automation_id.to_owned(),
        ],
        include_cold_boot_unread: true,
        title_thread_ids: Vec::new(),
    }));
    let ReaderResponse::CodexStateDb(codex) = resp else {
        panic!("unexpected response");
    };
    assert!(codex.loaded);
    assert!(!codex.non_interactive_thread_ids.contains(&interactive_id.to_owned()));
    assert!(!codex.non_interactive_thread_ids.contains(&automation_id.to_owned()));
    assert!(codex.non_interactive_thread_ids.contains(&exec_id.to_owned()));
    assert!(codex.non_interactive_thread_ids.contains(&archived_id.to_owned()));
    assert!(codex.non_interactive_thread_ids.contains(&comp_hist_id.to_owned()));
    // Unknown future source / thread_source MUST NOT retire already-tracked reliable sessions,
    // and MUST NOT fabricate new cold-boot sessions either.
    assert!(
        !codex.non_interactive_thread_ids.contains(&unknown_source_id.to_owned()),
        "unknown source must not retire tracked reliable sessions"
    );
    assert!(
        !codex.non_interactive_thread_ids.contains(&unknown_thread_source_id.to_owned()),
        "unknown thread_source must not retire tracked reliable sessions"
    );
    let cold_ids: BTreeSet<&str> = codex
        .cold_boot_unread
        .iter()
        .map(|item| item.thread_id.as_str())
        .collect();
    assert_eq!(
        cold_ids,
        BTreeSet::from([interactive_id, automation_id]),
        "cold-boot unread must match the exact Interactive classifier (user + automation, excluding unknown/exec)"
    );
    assert!(
        matches!(
            codex.receipts_by_thread.get(unknown_thread_source_id),
            Some(CodexTurnReadReceipt::Unread { .. })
        ),
        "unknown thread_source keeps read-receipt visibility"
    );
    assert_eq!(
        codex.receipts_by_thread.get(comp_hist_id),
        Some(&CodexTurnReadReceipt::Unknown),
        "known background computer_history stays excluded from receipts"
    );
    assert_eq!(
        codex.receipts_by_thread.get(exec_id),
        Some(&CodexTurnReadReceipt::Unknown),
        "known non-interactive exec source stays excluded from receipts"
    );

    // Antigravity: tracked subagent row (nesting_depth=1) MUST be retired; viewed completion within DB lag MUST emit viewed_ids.
    let agdb = tmp.path.join("ag.db");
    let subagent_id = "33333333-3333-4333-8333-333333333001";
    let parent_id = "33333333-3333-4333-8333-333333333002";
    let now_ms: i64 = 1_780_308_005_000;
    let mod_sec: u64 = 1_780_308_000; // 2026-06-01T10:00:00Z
    {
        let conn = create_antigravity_db(&agdb);
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, ?2, 1, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?3)",
            rusqlite::params![subagent_id, parent_id, encode_summary_idle_viewed(mod_sec)],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![parent_id, encode_summary_idle_viewed(mod_sec)],
        )
        .unwrap();
    }
    let ag_resp = invoke_reader(&ReaderRequest::AntigravityAttention(
        AntigravityAttentionRequest {
            database_path: agdb.to_string_lossy().into_owned(),
            desktop_open: true,
            now_ms,
            tracked_tasks: vec![
                AntigravityTrackedTask {
                    task_id: subagent_id.to_owned(),
                    status: "completed".to_owned(),
                    updated_at_ms: (mod_sec as i64) * 1000,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                },
                AntigravityTrackedTask {
                    task_id: parent_id.to_owned(),
                    status: "completed".to_owned(),
                    // Hook timestamp arrived 1.2s after DB last_modified_time; user viewed at mod_sec.
                    updated_at_ms: (mod_sec as i64) * 1000 + 1_200,
                    backfill: false,
                    has_active_delegation: false,
                    current_title: None,
                    current_sidebar_project_id: None,
                },
            ],
            include_titles: false,
            include_receipts: true,
            include_workspace_metadata: false,
            batch_overflow: false,
        },
    ));
    let ReaderResponse::AntigravityAttention(ag) = ag_resp else {
        panic!("unexpected response");
    };
    assert!(ag.retired_ids.contains(&subagent_id.to_owned()));
    assert!(ag.viewed_ids.contains(&parent_id.to_owned()));
}

#[cfg(target_os = "macos")]
#[test]
fn antigravity_completion_read_receipt_requires_db_row_to_catch_up_to_current_reply() {
    let tmp = TempDir::new("cl-ag-false-ack");
    let agdb = tmp.path.join("ag.db");
    // Reply arrived at T = 2026-06-01T10:01:00Z (1_780_308_060s).
    let reply_sec: u64 = 1_780_308_060;
    let reply_ms: i64 = (reply_sec as i64) * 1000;
    let now_ms: i64 = reply_ms + 3_000;

    let stale_db_view_1s_before = "44444444-4444-4444-8444-444444444001";
    let stale_db_view_3s_before = "44444444-4444-4444-8444-444444444002";
    let fresh_db_view_1s_after = "44444444-4444-4444-8444-444444444003";
    let fresh_db_view_1s_before = "44444444-4444-4444-8444-444444444004";
    let null_mod_view_400ms_before = "44444444-4444-4444-8444-444444444005";

    {
        let conn = create_antigravity_db(&agdb);
        // Case 1: DB last_modified_time = T - 60s, view_ms = T - 1s -> MUST stay yellow (not viewed).
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![stale_db_view_1s_before, encode_summary_idle_viewed(reply_sec - 1)],
        )
        .unwrap();
        // Case 2: DB last_modified_time = T - 60s, view_ms = T - 3s -> MUST stay yellow (not viewed).
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:00:00Z', ?2)",
            rusqlite::params![stale_db_view_3s_before, encode_summary_idle_viewed(reply_sec - 3)],
        )
        .unwrap();
        // Case 3: DB last_modified_time = T, view_ms = T + 1s -> MUST confirm viewed.
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:01:00Z', ?2)",
            rusqlite::params![fresh_db_view_1s_after, encode_summary_idle_viewed(reply_sec + 1)],
        )
        .unwrap();
        // Case 4: DB last_modified_time = T, view_ms = T - 1s -> MUST stay yellow (viewed before reply).
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, '2026-06-01T10:01:00Z', ?2)",
            rusqlite::params![fresh_db_view_1s_before, encode_summary_idle_viewed(reply_sec - 1)],
        )
        .unwrap();
        // Case 5: DB last_modified_time = NULL, view_ms = T - 400ms (with updated_at_ms = T + 400ms, view = T) -> MUST stay yellow!
        conn.execute(
            "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth, status, not_fully_idle, last_modified_time, raw_summary)
             VALUES (?1, '', 0, 'CASCADE_RUN_STATUS_IDLE', 0, NULL, ?2)",
            rusqlite::params![null_mod_view_400ms_before, encode_summary_idle_viewed(reply_sec)],
        )
        .unwrap();
    }

    let make_task = |id: &str, updated_at_ms: i64| AntigravityTrackedTask {
        task_id: id.to_owned(),
        status: "waiting_confirm".to_owned(),
        updated_at_ms,
        backfill: false,
        has_active_delegation: false,
        current_title: None,
        current_sidebar_project_id: None,
    };

    let resp = invoke_reader(&ReaderRequest::AntigravityAttention(
        AntigravityAttentionRequest {
            database_path: agdb.to_string_lossy().into_owned(),
            desktop_open: true,
            now_ms,
            tracked_tasks: vec![
                make_task(stale_db_view_1s_before, reply_ms),
                make_task(stale_db_view_3s_before, reply_ms),
                make_task(fresh_db_view_1s_after, reply_ms),
                make_task(fresh_db_view_1s_before, reply_ms),
                make_task(null_mod_view_400ms_before, reply_ms + 400),
            ],
            include_titles: false,
            include_receipts: true,
            include_workspace_metadata: false,
            batch_overflow: false,
        },
    ));
    let ReaderResponse::AntigravityAttention(ag) = resp else {
        panic!("unexpected response");
    };
    assert_eq!(ag.coverage, SampleCoverage::Complete);
    assert_eq!(
        ag.viewed_ids,
        vec![fresh_db_view_1s_after.to_owned()],
        "only the reply whose DB row caught up to T and was viewed after T may clear yellow; got {:?}",
        ag.viewed_ids
    );
}
