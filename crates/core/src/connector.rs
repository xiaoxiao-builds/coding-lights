use crate::hosts::BUILTIN_HOSTS;
use crate::types::is_generic_lifecycle_status;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const CONNECTOR_INPUT_LIMIT: usize = 16 * 1024;
pub const CONNECTOR_LIMIT: usize = 32;
pub const CONNECTOR_SUFFIX: &str = ".coding-lights.json";
pub const LIFECYCLE_STATUSES: [&str; 8] = [
    "presence",
    "idle",
    "running",
    "waiting_approval",
    "waiting_input",
    "waiting_confirm",
    "failed",
    "inactive",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectorManifest {
    pub version: u32,
    pub id: String,
    pub name: String,
    pub events: BTreeMap<String, String>,
}

/// Canonical tool identifier: `/^[a-z][a-z0-9-]{0,31}$/`.
pub fn is_valid_tool_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=32).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Lowercased built-in identifiers, aliases, and display labels reserved from custom connectors.
pub fn is_reserved_connector_label(value: &str) -> bool {
    let lower = value.to_lowercase();
    BUILTIN_HOSTS.iter().any(|spec| {
        spec.id.to_lowercase() == lower
            || spec.lane.as_str().to_lowercase() == lower
            || spec.display_name.to_lowercase() == lower
            || spec.setup_display_name.to_lowercase() == lower
            || spec.short_label.to_lowercase() == lower
            || spec.rail_label.to_lowercase() == lower
            || spec.delegation_label.to_lowercase() == lower
            || spec.aliases.iter().any(|a| a.to_lowercase() == lower)
            || spec
                .reserved_connector_labels
                .iter()
                .any(|label| label.to_lowercase() == lower)
    })
}

fn is_unicode_combining_mark(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036f}'
            | '\u{1ab0}'..='\u{1aff}'
            | '\u{1dc0}'..='\u{1dff}'
            | '\u{20d0}'..='\u{20ff}'
            | '\u{fe20}'..='\u{fe2f}'
    )
}

pub fn is_valid_connector_name(name: &str) -> bool {
    if name.is_empty() || name.trim() != name {
        return false;
    }
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if is_unicode_combining_mark(first) || !first.is_alphanumeric() {
        return false;
    }
    let mut count = 1usize;
    for ch in chars {
        count += 1;
        if count > 32 {
            return false;
        }
        if !(ch.is_alphanumeric()
            || is_unicode_combining_mark(ch)
            || matches!(ch, ' ' | '.' | '_' | '+' | '-'))
        {
            return false;
        }
    }
    true
}

pub fn is_valid_event_name(name: &str) -> bool {
    let b = name.as_bytes();
    (1..=96).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b':' | b'-'))
}

/// Validates a strict-JSON parsed connector manifest object against the single authoritative schema.
pub fn validate_connector_manifest_value(val: &Value) -> Result<ConnectorManifest, &'static str> {
    let obj = val.as_object().ok_or("Invalid connector")?;
    if obj.len() != 4 {
        return Err("Invalid connector");
    }
    if obj.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("Invalid connector");
    }
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_tool_id(s))
        .ok_or("Invalid connector")?;
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| is_valid_connector_name(s))
        .ok_or("Invalid connector")?;
    if is_reserved_connector_label(id) || is_reserved_connector_label(name) {
        return Err("Conflicting tool identity");
    }
    let events_obj = obj
        .get("events")
        .and_then(Value::as_object)
        .ok_or("Invalid connector")?;
    if events_obj.is_empty() || events_obj.len() > 64 {
        return Err("Invalid event mapping");
    }
    let mut events = BTreeMap::new();
    for (k, v) in events_obj {
        let Some(status) = v.as_str() else {
            return Err("Invalid event mapping");
        };
        if !is_valid_event_name(k) || !is_generic_lifecycle_status(status) {
            return Err("Invalid event mapping");
        }
        events.insert(k.clone(), status.to_owned());
    }
    Ok(ConnectorManifest {
        version: 1,
        id: id.to_owned(),
        name: name.to_owned(),
        events,
    })
}
