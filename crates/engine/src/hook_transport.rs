use serde::{Deserialize, Serialize};

pub const GROK_BUILD_HOOK_RECEIPT_HEADER: &str = "x-coding-lights-grok-build-hook-receipt";
pub const GROK_BUILD_HOOK_ATTEMPT_HEADER: &str = "x-coding-lights-grok-build-hook-attempt";
pub const GROK_BUILD_HOOK_TRANSPORT_TTL_MS: i64 = 90_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrokBuildHookTransportPhase {
    Entered,
    InputRejected,
    EventIgnored,
    DeliveryFailed,
    Delivered,
}

impl GrokBuildHookTransportPhase {
    pub fn parse_receipt_phase(raw: &str) -> Option<Self> {
        match raw {
            "entered" => Some(Self::Entered),
            "input_rejected" => Some(Self::InputRejected),
            "event_ignored" => Some(Self::EventIgnored),
            "delivery_failed" => Some(Self::DeliveryFailed),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Entered => "entered",
            Self::InputRejected => "input_rejected",
            Self::EventIgnored => "event_ignored",
            Self::DeliveryFailed => "delivery_failed",
            Self::Delivered => "delivered",
        }
    }
}

pub fn is_valid_attempt_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn parse_receipt_header(value: &str) -> Option<(String, GrokBuildHookTransportPhase)> {
    if value.len() > 48 {
        return None;
    }
    let (attempt, phase_str) = value.split_once(':')?;
    if !is_valid_attempt_id(attempt) {
        return None;
    }
    let phase = GrokBuildHookTransportPhase::parse_receipt_phase(phase_str)?;
    Some((attempt.to_owned(), phase))
}

#[derive(Debug, Clone)]
struct CurrentAttempt {
    attempt_id: String,
    phase: GrokBuildHookTransportPhase,
    entered_at_ms: i64,
}

#[derive(Debug, Default, Clone)]
pub struct GrokBuildHookTransport {
    current: Option<CurrentAttempt>,
}

impl GrokBuildHookTransport {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&mut self) {
        self.current = None;
    }

    pub fn current_phase(&mut self, now_ms: i64) -> Option<GrokBuildHookTransportPhase> {
        let cur = self.current.as_ref()?;
        let age = now_ms - cur.entered_at_ms;
        if !(0..GROK_BUILD_HOOK_TRANSPORT_TTL_MS).contains(&age) {
            self.current = None;
            return None;
        }
        Some(cur.phase)
    }

    pub fn observe(&mut self, attempt_id: &str, phase: GrokBuildHookTransportPhase, now_ms: i64) {
        if !is_valid_attempt_id(attempt_id) {
            return;
        }
        let _ = self.current_phase(now_ms);
        if phase == GrokBuildHookTransportPhase::Entered {
            if self
                .current
                .as_ref()
                .is_none_or(|cur| cur.attempt_id != attempt_id)
            {
                self.current = Some(CurrentAttempt {
                    attempt_id: attempt_id.to_owned(),
                    phase,
                    entered_at_ms: now_ms,
                });
            }
        } else if let Some(ref mut cur) = self.current
            && cur.attempt_id == attempt_id
            && cur.phase == GrokBuildHookTransportPhase::Entered
        {
            cur.phase = phase;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_tracks_lifecycle_and_90s_ttl() {
        let mut t = GrokBuildHookTransport::new();
        let attempt = "0123456789abcdef0123456789abcdef";
        t.observe(attempt, GrokBuildHookTransportPhase::Entered, 10_000);
        assert_eq!(t.current_phase(10_050), Some(GrokBuildHookTransportPhase::Entered));
        t.observe(attempt, GrokBuildHookTransportPhase::Delivered, 10_100);
        assert_eq!(t.current_phase(10_200), Some(GrokBuildHookTransportPhase::Delivered));
        // Further transitions on the same attempt after terminal phase are ignored.
        t.observe(attempt, GrokBuildHookTransportPhase::DeliveryFailed, 10_300);
        assert_eq!(t.current_phase(10_300), Some(GrokBuildHookTransportPhase::Delivered));
        // Expires at 90s TTL.
        assert_eq!(t.current_phase(10_000 + GROK_BUILD_HOOK_TRANSPORT_TTL_MS), None);
    }
}
