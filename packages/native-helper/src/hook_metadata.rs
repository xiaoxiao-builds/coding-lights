use std::collections::HashSet;
use std::fmt;
use std::io;

use serde::de::value::{MapAccessDeserializer, SeqAccessDeserializer};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::Deserializer;
use serde_json::{Map, Value};

use crate::input::{unique, SkipJson};

#[derive(Clone, Copy)]
enum FieldShape {
    Object(fn(&str) -> Option<FieldShape>),
    List(usize, fn(&str) -> Option<FieldShape>),
    Scalar,
    OptionalText,
    Strings(usize),
}

impl<'de> DeserializeSeed<'de> for FieldShape {
    type Value = Value;

    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Value, D::Error> {
        match self {
            FieldShape::Object(fields) => deserializer.deserialize_map(ObjectVisitor(fields)),
            _ => deserializer.deserialize_any(self),
        }
    }
}

struct ObjectVisitor(fn(&str) -> Option<FieldShape>);

impl<'de> Visitor<'de> for ObjectVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut seen = HashSet::new();
        let mut out = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            unique(&mut seen, key.clone())?;
            if let Some(shape) = (self.0)(&key) {
                out.insert(key, map.next_value_seed(shape)?);
            } else {
                map.next_value_seed(SkipJson)?;
            }
        }
        Ok(Value::Object(out))
    }
}

// Non-text entries still occupy one workspace position. Skip nested values
// without constructing them, but never skip validation of duplicate keys.
impl<'de> Visitor<'de> for FieldShape {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("a metadata field") }
    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
        if matches!(self, Self::Scalar) { Ok(Value::Bool(v)) } else { self.non_text() }
    }
    fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
        if matches!(self, Self::Scalar | Self::OptionalText) { Ok(v.into()) } else { self.non_text() }
    }
    fn visit_unit<E: de::Error>(self) -> Result<Value, E> { Ok(Value::Null) }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<Value, E> { self.non_text() }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<Value, E> { self.non_text() }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<Value, E> { self.non_text() }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let (limit, item) = match self {
            Self::List(limit, fields) => (limit, Self::Object(fields)),
            Self::Strings(limit) => (limit, Self::OptionalText),
            _ => {
                SkipJson.deserialize(SeqAccessDeserializer::new(seq))?;
                return self.non_text();
            }
        };
        let mut out = Vec::new();
        while out.len() < limit {
            let Some(value) = seq.next_element_seed(item)? else { return Ok(Value::Array(out)) };
            out.push(value);
        }
        let mut truncated = false;
        while seq.next_element_seed(SkipJson)?.is_some() {
            if matches!(self, Self::List(..)) { return Err(de::Error::custom("list exceeds limit")); }
            truncated = true;
        }
        if truncated {
            // Preserve an explicit overflow entry (length > limit) without retaining unbounded
            // strings so downstream callers fail closed to unlinked instead of using a prefix.
            out.push(Value::Null);
        }
        Ok(Value::Array(out))
    }
    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Value, A::Error> {
        SkipJson.deserialize(MapAccessDeserializer::new(map))?;
        self.non_text()
    }
}

impl FieldShape {
    fn non_text<E: de::Error>(self) -> Result<Value, E> {
        if matches!(self, Self::OptionalText | Self::Strings(_)) { Ok(Value::Null) }
        else { Err(E::custom("invalid metadata field")) }
    }
}

fn decode(bytes: &[u8], fields: fn(&str) -> Option<FieldShape>) -> io::Result<Value> {
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    let value = FieldShape::Object(fields).deserialize(&mut decoder)?;
    decoder.end()?;
    Ok(value)
}

pub fn claude(bytes: &[u8]) -> io::Result<Value> {
    use FieldShape::*;
    decode(bytes, |key| Some(match key {
        "cursor_version" | "error" | "elicitation_id" | "mcp_server_name" => OptionalText,
        "session_id" | "task_id" | "tool_use_id" | "call_id" | "hook_event_name" | "new_cwd" | "cwd"
        | "source" | "notification_type" | "tool_name" | "agent_id" | "teammate_name" => Scalar,
        "session_crons" => List(50, |k| matches!(k, "id" | "schedule" | "recurring").then_some(Scalar)),
        "background_tasks" => List(256, |k| matches!(k, "id" | "type" | "status").then_some(Scalar)),
        _ => return None,
    }))
}

pub fn grok(bytes: &[u8]) -> io::Result<Value> {
    use FieldShape::*;
    decode(bytes, |key| Some(match key {
        "workspace_roots" | "workspaceRoots" => Strings(16),
        "tool" | "toolName" | "tool_name" | "tool_use_id" | "toolUseId" | "tool_call_id" | "toolCallId"
        | "call_id" | "callId" => OptionalText,
        "parent_composer_id" | "parentComposerId" | "subagent_type" | "subagentType"
        | "is_subagent" | "isSubagent" | "hook_event_name" | "hookEventName" | "status"
        | "conversation_id" | "conversationId" | "session_id" | "sessionId" | "generation_id"
        | "generationId" | "cwd" => Scalar,
        _ => return None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retains_only_host_metadata_and_rejects_ambiguous_input() {
        let raw = br#"{"session_id":"a","extra":9,"background_tasks":[{"id":"1","status":"done","extra":3}]}"#;
        assert_eq!(claude(raw).unwrap(), json!({"session_id":"a","background_tasks":[{"id":"1","status":"done"}]}));
        assert_eq!(grok(raw).unwrap(), json!({"session_id":"a"}));
        for bad in [r#"{"extra":[{"a":1,"a":2}]}"#, r#"{"cwd":null,"cwd":null}"#, "{}{}", "[]"] {
            assert!(claude(bad.as_bytes()).is_err());
            assert!(grok(bad.as_bytes()).is_err());
        }
    }

    #[test]
    fn absent_workspace_metadata_preserves_cwd_and_does_not_invent_empty_work() {
        for roots in [json!(null), json!(false), json!({"unused":true})] {
            let payload = json!({"workspace_roots":roots, "cwd":"/workspace"});
            let fields = grok(&serde_json::to_vec(&payload).unwrap()).unwrap();
            assert_eq!(fields["cwd"], "/workspace");
            assert!(fields["workspace_roots"].as_array().is_none());
        }
        let fields = claude(br#"{"session_crons":null,"background_tasks":[]}"#).unwrap();
        assert!(fields["session_crons"].as_array().is_none());
        assert!(grok(br#"{"workspaceRoots":{"k":1,"k":2}}"#).is_err());
    }

    #[test]
    fn bounds_background_work_and_preserves_workspace_positions() {
        let crons = json!({"session_crons":vec![json!({});51]});
        assert!(claude(&serde_json::to_vec(&crons).unwrap()).is_err());
        let roots = json!({"workspaceRoots":vec![json!({"x":2});20]});
        assert_eq!(grok(&serde_json::to_vec(&roots).unwrap()).unwrap()["workspaceRoots"], json!(vec![Value::Null;17]));
        assert!(grok(br#"{"workspace_roots":[{"a":0,"a":1}]}"#).is_err());
    }
}
