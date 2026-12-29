use crate::location::{reduce_hook_workspace, reduce_metadata_workspace, reduce_presentation};
use crate::model::{Decision, EventObservation};
use crate::read_receipt::reduce_read_receipt;
use crate::session_reduce::reduce_session;
use crate::store::CoreStore;
use crate::turn_reduce::reduce_turn_event;

pub fn reduce_event(store: &CoreStore, obs: &EventObservation, now_ms: i64) -> Decision {
    match obs {
        EventObservation::Presentation(p) => reduce_presentation(store, p, now_ms),
        EventObservation::Workspace(w) => reduce_hook_workspace(store, w, now_ms),
        EventObservation::WorkspaceMetadata(w) => reduce_metadata_workspace(store, w, now_ms),
        EventObservation::ReadReceipt(r) => reduce_read_receipt(store, r, now_ms),
        EventObservation::Session(s) => reduce_session(store, s, now_ms),
        EventObservation::Turn(t) => reduce_turn_event(store, t, now_ms),
    }
}
