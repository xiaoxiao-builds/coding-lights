#[cfg(any(target_os = "macos", test))]
use super::{TerminalApp, CURSOR_BUNDLE_ID};
use serde::{Deserialize, Serialize};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ForegroundTargets {
    terminal: bool,
    chat_tab: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ForegroundEvidence {
    Terminal { tty: String },
    ChatTab { id: String },
}

// Validate each host separately. An invalid or excessive batch cannot silence another host.
#[cfg(any(target_os = "macos", test))]
fn valid(ids: &[String]) -> bool {
    (1..=256).contains(&ids.len())
        && ids.iter().all(|id| super::validated_thread_id(Some(id)).as_ref() == Ok(id))
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq, Eq)]
enum Probe {
    Terminal(TerminalApp),
    ChatTab,
}

#[cfg(any(target_os = "macos", test))]
impl ForegroundTargets {
    fn probe(&self, bundle: &str) -> Option<Probe> {
        match bundle {
            "com.apple.Terminal" if self.terminal => Some(Probe::Terminal(TerminalApp::Terminal)),
            "com.googlecode.iterm2" if self.terminal => Some(Probe::Terminal(TerminalApp::Iterm2)),
            CURSOR_BUNDLE_ID if valid(&self.chat_tab) => Some(Probe::ChatTab),
            _ => None,
        }
    }

    pub(super) fn terminal_only() -> Self {
        Self { terminal: true, ..Self::default() }
    }

    pub(super) fn from_engine(terminal: bool, chat_tab: Vec<String>) -> Self {
        Self { terminal, chat_tab }
    }

    #[cfg(target_os = "macos")]
    pub(super) fn observe(&self) -> Option<ForegroundEvidence> {
        use super::macos_ax::grok_build;
        use objc2_app_kit::NSWorkspace;

        let application = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        let bundle = application.bundleIdentifier()?.to_string();
        let probe = self.probe(&bundle)?;
        let pid = application.processIdentifier();
        if pid <= 0 { return None; }
        let evidence = match probe {
            Probe::Terminal(terminal) => ForegroundEvidence::Terminal { tty: super::visible_tty(terminal)? },
            Probe::ChatTab => {
                let id = grok_build::visible_grok_conversation(pid)?;
                self.chat_tab.contains(&id).then_some(ForegroundEvidence::ChatTab { id })?
            }
        };
        // Discard a slow result if focus moved while probing.
        let current = NSWorkspace::sharedWorkspace().frontmostApplication()?;
        let same_frontmost = current.processIdentifier() == pid
            && current.bundleIdentifier().is_some_and(|id| id.to_string() == bundle);
        same_frontmost.then_some(evidence)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_matching_host_can_start_a_probe() {
        let targets = ForegroundTargets::terminal_only();
        assert_eq!(targets.probe("com.apple.Terminal"), Some(Probe::Terminal(TerminalApp::Terminal)));
        assert_eq!(targets.probe("com.googlecode.iterm2"), Some(Probe::Terminal(TerminalApp::Iterm2)));
        assert_eq!(targets.probe(CURSOR_BUNDLE_ID), None);
        assert_eq!(targets.probe("com.openai.codex"), None);

        let id = "aaaa0006-0000-4000-8000-000000000006";
        let desktop = ForegroundTargets {
            terminal: false, chat_tab: vec![id.into()],
        };
        assert_eq!(desktop.probe(CURSOR_BUNDLE_ID), Some(Probe::ChatTab));
        assert_eq!(desktop.probe("com.openai.codex"), None);
        assert_eq!(desktop.probe("com.apple.Terminal"), None);
        for bundle in ["com.example.Terminal", "com.apple.finder", "com.apple.Safari", crate::jump::ANTIGRAVITY_BUNDLE_ID] {
            assert_eq!(desktop.probe(bundle), None);
            assert_eq!(targets.probe(bundle), None);
        }
    }

    #[test]
    fn target_batches_are_independent_and_require_canonical_ids() {
        let id = "aaaa0006-0000-4000-8000-000000000006";
        let targets: ForegroundTargets = serde_json::from_value(serde_json::json!({
            "terminal": true, "chat_tab": ["invalid"]
        })).unwrap();
        assert_eq!(targets.probe("com.apple.Terminal"), Some(Probe::Terminal(TerminalApp::Terminal)));
        assert_eq!(targets.probe(CURSOR_BUNDLE_ID), None);
        assert!(serde_json::from_value::<ForegroundTargets>(serde_json::json!({
            "terminal": false, "thread_route": [id]
        })).is_err());
        assert!(!valid(&[]));
        assert!(!valid(&vec![id.to_string(); 257]));
        assert!(!valid(&[id.to_ascii_uppercase()]));
    }

    #[test]
    fn evidence_uses_the_shared_tag_and_fields() {
        let evidence = ForegroundEvidence::Terminal { tty: "ttys001".into() };
        assert_eq!(serde_json::to_value(evidence).unwrap(),
            serde_json::json!({"kind": "terminal", "tty": "ttys001"}));
    }
}
