use crate::http::{Connection, Request};
use crate::support::HookConfig;
use serde_json::json;
use std::{io, time::Instant};

// Only a host's structured model identifier crosses the local boundary.
// Never inspect a command line, prompt or the user's default model.
fn model_id(value: &str) -> bool {
    value.len() <= 128 && value.split('/').all(|part| {
        part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:+-".contains(&b))
    })
}

pub struct Invocation<'a> {
    pub caller: &'a str,
    pub agent: &'a str,
    pub worker: &'a str,
    pub model: Option<&'a str>,
    pub finished: bool,
    pub project: Option<&'a str>,
    pub timestamp: &'a str,
}

impl Invocation<'_> {
    fn body(&self, parent: Option<&str>) -> serde_json::Value {
        let mut event = json!({
            "orchestrator_agent": self.caller, "agent": self.agent, "worker": self.worker,
            "timestamp": self.timestamp, "finished": self.finished,
        });
        if let Some(project) = self.project { event["project_id"] = json!(project); }
        if let Some(id) = parent { event["parent_task_id"] = json!(id); }
        if !self.finished && let Some(model) = self.model.filter(|m| model_id(m)) {
            event["model"] = json!(model);
        }
        event
    }

    pub fn publish(self, config: &HookConfig, deadline: Instant) -> io::Result<()> {
        let parent = match self.caller {
            "codex-desktop" => std::env::var("CODEX_THREAD_ID").ok(),
            _ => None,
        };
        let parent = parent.as_deref().filter(|v| crate::hook_runtime::canonical_uuid(v));
        if self.project.is_none() && parent.is_none() && !self.finished { return Ok(()); }
        let body = serde_json::to_vec(&self.body(parent))?;
        let mut connection = Connection::open(config.port, &config.token()?, deadline)?;
        connection.request(Request::Delegation, &body, deadline)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_only_the_current_label_and_routing_metadata() {
        let mut call = Invocation {agent:"worker", caller:"parent", worker:"21:1770000000000",
            project:None, timestamp:"time", model:Some("provider/new-v2"), finished:false};
        assert_eq!(call.body(Some("thread")), json!({"agent":"worker","orchestrator_agent":"parent",
            "worker":"21:1770000000000","parent_task_id":"thread","timestamp":"time",
            "model":"provider/new-v2","finished":false}));
        let too_long = "a".repeat(129);
        for invalid in ["/local/path", "../file", "two\nlines", "unsafe@example.org", &too_long] {
            call.model = Some(invalid);
            assert!(call.body(None).get("model").is_none());
        }
        call.model = Some("provider/new-v2");
        call.finished = true;
        assert!(call.body(None).get("model").is_none());
    }
}
