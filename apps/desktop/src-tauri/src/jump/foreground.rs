use serde::{Deserialize, Serialize};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DesktopTargets {
    chat_tab: Vec<String>,
    thread_route: Vec<String>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DesktopEvidence {
    ChatTab { id: String },
    ThreadRoute { id: String, observed_at: String },
}

// Validate each host separately. An invalid or excessive batch cannot silence another host.
#[cfg(any(target_os = "macos", test))]
fn valid(ids: &[String]) -> bool {
    (1..=256).contains(&ids.len())
        && ids.iter().all(|id| super::validated_thread_id(Some(id)).as_ref() == Ok(id))
}

#[cfg(target_os = "macos")]
impl DesktopTargets {
    pub(super) fn observe(self) -> Option<DesktopEvidence> {
        use super::macos_ax::{codex, grok_build};
        if valid(&self.chat_tab) {
            if let Some(id) = grok_build::visible_grok_conversation() {
                return self.chat_tab.contains(&id).then_some(DesktopEvidence::ChatTab { id });
            }
        }
        if !valid(&self.thread_route) { return None; }
        let route = codex::visible_route(&self.thread_route)?;
        Some(DesktopEvidence::ThreadRoute { id: route.id, observed_at: route.observed_at })
    }
}
