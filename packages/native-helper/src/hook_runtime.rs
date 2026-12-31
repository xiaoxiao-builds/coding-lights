use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::io;
use std::time::Instant;

use crate::http::{Connection, Request};
use crate::project::Project;
use crate::support::HookConfig;

pub const UNLINKED_NAME: &str = "未关联项目";

pub const fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else {
        "macos"
    }
}

pub fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

pub fn has_valid_utf16_bounds(value: &str, limit: usize) -> bool {
    value.encode_utf16().count() <= limit && !value.chars().any(char::is_control)
}

/// Validates raw UTF-16 length and control characters, then returns the trimmed slice if non-empty.
pub fn bounded_trimmed_utf16(value: &str, limit: usize) -> Option<&str> {
    if !has_valid_utf16_bounds(value, limit) {
        return None;
    }
    let trimmed = value.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Validates a non-empty, already-trimmed string within UTF-16 bounds and free of control characters.
pub fn is_strict_bounded_utf16(value: &str, limit: usize) -> bool {
    !value.is_empty() && value.trim() == value && has_valid_utf16_bounds(value, limit)
}

/// Three-state structured field reader so malformed identities fail closed instead of degrading to fallback.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OptionalField<'a> {
    Missing,
    Valid(&'a str),
    Invalid,
}

pub fn optional_bounded_field<'a>(
    fields: &'a Map<String, Value>,
    key: &str,
    limit: usize,
) -> OptionalField<'a> {
    match fields.get(key) {
        None => OptionalField::Missing,
        Some(Value::String(raw)) => match bounded_trimmed_utf16(raw, limit) {
            Some(value) => OptionalField::Valid(value),
            None => OptionalField::Invalid,
        },
        Some(_) => OptionalField::Invalid,
    }
}

pub fn delegation_hint(orchestrator: &str) -> Value {
    json!({
        "orchestrator_agent": orchestrator,
        "origin": "agent_executor",
    })
}

/// Opaque one-way SHA-256 interaction key (never forwards raw host call/tool ids).
pub fn interaction_key(namespace: &str, value: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"coding-lights/interaction/v1\0");
    hash.update(namespace.as_bytes());
    hash.update(b"\0");
    hash.update(value.as_bytes());
    format!("{:x}", hash.finalize())
}

/// Normalized interaction identity emitted by host hook translators.
/// Uses a unique call ID (`reusable = false`) whenever the host supplies one, with an optional
/// tool-class `fallback_key` for reconciling asymmetric hooks where only one side carries the ID.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InteractionIdentity {
    pub key: String,
    pub reusable: bool,
    pub fallback_key: Option<String>,
}

impl InteractionIdentity {
    pub fn from_keys(unique_key: Option<String>, tool_key: Option<String>) -> Option<Self> {
        match unique_key {
            Some(key) => Some(Self { key, reusable: false, fallback_key: tool_key }),
            None => tool_key.map(|key| Self { key, reusable: true, fallback_key: None }),
        }
    }

    pub fn from_ids(
        unique_id: Option<&str>,
        call_ns: &str,
        tool_name: Option<&str>,
        tool_ns: &str,
    ) -> Option<Self> {
        Self::from_keys(
            unique_id.map(|id| interaction_key(call_ns, id)),
            tool_name.map(|tool| interaction_key(tool_ns, tool)),
        )
    }
}

fn insert_identity(map: &mut Map<String, Value>, identity: Option<&InteractionIdentity>, scope: Option<&str>) {
    if let Some(identity) = identity {
        map.insert("key".into(), json!(identity.key));
        if identity.reusable {
            map.insert("reusable".into(), json!(true));
        } else if let Some(fallback_key) = identity.fallback_key.as_deref() {
            map.insert("fallback_key".into(), json!(fallback_key));
        }
    }
    if let Some(scope) = scope {
        map.insert("scope".into(), json!(scope));
    }
}

pub fn interaction_open(
    kind: &str,
    identity: Option<&InteractionIdentity>,
    blocking: bool,
    provisional: bool,
    scope: Option<&str>,
) -> Value {
    let mut map = Map::from_iter([
        ("op".into(), json!("open")),
        ("kind".into(), json!(kind)),
        ("blocking".into(), json!(blocking)),
    ]);
    if provisional {
        map.insert("provisional".into(), json!(true));
    }
    insert_identity(&mut map, identity, scope);
    Value::Object(map)
}

pub fn interaction_resolve(
    kind: Option<&str>,
    identity: Option<&InteractionIdentity>,
    scope: Option<&str>,
) -> Value {
    let mut map = Map::from_iter([("op".into(), json!("resolve"))]);
    if let Some(kind) = kind {
        map.insert("kind".into(), json!(kind));
    }
    insert_identity(&mut map, identity, scope);
    Value::Object(map)
}

pub fn base_event_map(
    kind: &str,
    op: &str,
    agent: &str,
    task_id: &str,
    timestamp: &str,
    project: Option<&Project>,
    unlinked_project_id: &str,
) -> Map<String, Value> {
    let (project_id, project_name, cwd) = match project {
        Some(project) => (
            project.project_id.as_str(),
            project.project_name.as_str(),
            project.project_path.as_str(),
        ),
        None => (unlinked_project_id, UNLINKED_NAME, ""),
    };
    Map::from_iter([
        ("kind".into(), json!(kind)),
        ("op".into(), json!(op)),
        ("agent".into(), json!(agent)),
        ("platform".into(), json!(current_platform())),
        ("via".into(), json!("hook")),
        ("project_id".into(), json!(project_id)),
        ("task_id".into(), json!(task_id)),
        ("timestamp".into(), json!(timestamp)),
        ("workspace".into(), json!({ "project_name": project_name, "cwd": cwd })),
    ])
}

pub fn post_event(config: &HookConfig, body: &[u8], deadline: Instant) -> io::Result<()> {
    let mut connection = Connection::open(config.port, &config.token()?, deadline)?;
    connection.request(Request::Event(None), body, deadline)?;
    Ok(())
}

/// Reserves half of the remaining hook budget when a delegation report is followed by a main event,
/// preventing `/delegation` stalls from starving the primary `/event` delivery.
pub fn delegation_sub_deadline(deadline: Instant, has_follow_up_event: bool) -> Instant {
    if !has_follow_up_event {
        return deadline;
    }
    let now = Instant::now();
    now + deadline.saturating_duration_since(now) / 2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_uuid_accepts_only_lowercase_hyphenated_uuids() {
        assert!(canonical_uuid("00000001-0000-4000-8000-0000000000ab"));
        for bad in [
            "",
            "00000001-0000-4000-8000-0000000000AB",
            "000000010000400080000000000000000001",
            "00000001-0000-4000-8000-00000000000g",
            "00000001-0000-4000-8000-000000000001x",
        ] {
            assert!(!canonical_uuid(bad), "{bad}");
        }
    }

    #[test]
    fn utf16_bounds_distinguish_trimmed_vs_strict_and_reject_controls() {
        assert_eq!(bounded_trimmed_utf16("  hello  ", 9), Some("hello"));
        assert_eq!(bounded_trimmed_utf16("  hello  ", 8), None);
        assert_eq!(bounded_trimmed_utf16("   ", 10), None);
        assert_eq!(bounded_trimmed_utf16("hi\n", 10), None);
        assert!(is_strict_bounded_utf16("hello", 5));
        assert!(!is_strict_bounded_utf16(" hello", 6));
        assert!(!is_strict_bounded_utf16("hello ", 6));
        assert!(!is_strict_bounded_utf16("", 5));
        // Surrogate pair takes 2 UTF-16 code units.
        assert!(is_strict_bounded_utf16("🚀", 2));
        assert!(!is_strict_bounded_utf16("🚀", 1));

        let fields = json!({
            "ok": "  call-1  ",
            "empty": "",
            "spaces": "   ",
            "long": "a".repeat(17),
            "ctrl": "a\nb",
            "null_val": null,
            "num_val": 42,
        });
        let map = fields.as_object().unwrap();
        assert_eq!(optional_bounded_field(map, "absent", 16), OptionalField::Missing);
        assert_eq!(optional_bounded_field(map, "ok", 16), OptionalField::Valid("call-1"));
        for bad in ["empty", "spaces", "long", "ctrl", "null_val", "num_val"] {
            assert_eq!(optional_bounded_field(map, bad, 16), OptionalField::Invalid, "{bad}");
        }
    }

    #[test]
    fn base_event_map_populates_expected_envelope_and_delegation() {
        let project = crate::project::test_project("project-1", "demo", "/synthetic/demo");
        let linked = base_event_map(
            "turn",
            "begin",
            "codex-desktop",
            "task-1",
            "2026-12-23T00:00:00.000Z",
            Some(&project),
            "codex-desktop-unlinked",
        );
        #[cfg(target_os = "windows")]
        let expected_platform = "windows";
        #[cfg(not(target_os = "windows"))]
        let expected_platform = "macos";
        assert_eq!(current_platform(), expected_platform);
        assert_eq!(linked["platform"], json!(expected_platform));
        assert_eq!(linked["via"], json!("hook"));
        assert_eq!(linked["project_id"], json!("project-1"));
        assert_eq!(linked["workspace"], json!({ "project_name": "demo", "cwd": "/synthetic/demo" }));

        let unlinked = base_event_map(
            "session",
            "presence",
            "antigravity",
            "conv-1",
            "2026-12-23T00:00:00.000Z",
            None,
            "antigravity-unlinked",
        );
        assert_eq!(unlinked["project_id"], json!("antigravity-unlinked"));
        assert_eq!(unlinked["workspace"], json!({ "project_name": UNLINKED_NAME, "cwd": "" }));
        assert_eq!(
            delegation_hint("claude-code"),
            json!({ "orchestrator_agent": "claude-code", "origin": "agent_executor" })
        );
    }

    #[test]
    fn delegation_sub_deadline_splits_budget_only_when_follow_up_event_exists() {
        let total = Instant::now() + std::time::Duration::from_millis(300);
        assert_eq!(delegation_sub_deadline(total, false), total);
        let split = delegation_sub_deadline(total, true);
        assert!(split < total, "follow-up event must retain budget");
    }
}
