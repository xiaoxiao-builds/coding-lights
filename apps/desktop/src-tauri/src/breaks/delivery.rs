use super::*;

pub(super) fn install_active_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
    delivery: ActiveBreakDelivery,
) {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    state.active = Some(delivery);
}

pub(super) fn bind_active_break_delivery_generation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(delivery) = state.active.as_mut() {
        delivery.generation = Some(generation);
    }
}

pub(super) fn acknowledge_active_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if state.active.and_then(|delivery| delivery.generation) == Some(generation) {
        state.active = None;
    }
}

pub(super) fn active_break_delivery_expired_for_generation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
    now_ms: u64,
) -> bool {
    active_break_delivery(app).is_some_and(|delivery| {
        delivery.generation == Some(generation)
            && (delivery.expired || now_ms > delivery.deadline_ms
                || !delivery.still_scheduled(&timetable(app))
                || (delivery.mode == BreakMode::Dance && !load_runtime_config().dance_enabled))
    })
}

pub(super) fn active_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
) -> Option<ActiveBreakDelivery> {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    state.active
}

pub(super) fn mark_active_break_delivery_expired<R: Runtime + 'static>(
    app: &AppHandle<R>,
    expected: ActiveBreakDelivery,
) -> Option<ActiveBreakDelivery> {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    mark_break_delivery_expired_if_matches(&mut state.active, expected)
}

pub(super) fn clear_active_break_delivery_if_matches<R: Runtime + 'static>(
    app: &AppHandle<R>,
    expected: ActiveBreakDelivery,
) -> bool {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    clear_break_delivery_if_matches(&mut state.active, expected)
}

pub(super) fn apply_orphan_cleanup_result_if_matches(
    active: &mut Option<ActiveBreakDelivery>,
    expected: ActiveBreakDelivery,
    cleanup_succeeded: bool,
) -> Option<ActiveBreakDelivery> {
    if !cleanup_succeeded {
        return None;
    }
    let current = active.as_mut()?;
    if *current != expected || current.expired || current.generation.is_none() {
        return None;
    }
    current.generation = None;
    Some(*current)
}

pub(super) fn unbind_active_break_delivery_generation_if_matches<R: Runtime + 'static>(
    app: &AppHandle<R>,
    expected: ActiveBreakDelivery,
) -> Option<ActiveBreakDelivery> {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    apply_orphan_cleanup_result_if_matches(&mut state.active, expected, true)
}

pub(super) fn clear_active_break_delivery_for_generation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> bool {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    clear_break_delivery_for_generation(&mut state.active, generation)
}

pub(super) fn clear_expired_active_break_delivery_for_generation<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if state.active.is_some_and(|delivery| {
        delivery.expired && delivery.generation == Some(generation)
    }) {
        state.active = None;
    }
}

pub(super) fn update_active_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
    update: impl FnOnce(&mut ActiveBreakDelivery),
) -> bool {
    let state = app.state::<Mutex<BreakDeliveryState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    let Some(delivery) = state.active.as_mut() else {
        return false;
    };
    update(delivery);
    true
}

pub(super) fn begin_orphan_break_retirement<R: Runtime + 'static>(
    app: &AppHandle<R>,
    generation: u64,
) -> bool {
    let state = app.state::<Mutex<BreakWindowState>>();
    let mut state = match state.lock() {
        Ok(state) => state,
        Err(poisoned) => poisoned.into_inner(),
    };
    if state.break_generation != generation
        || !matches!(
            state.break_phase,
            BreakLifecyclePhase::Idle | BreakLifecyclePhase::Orphaned
        )
    {
        return false;
    }
    state.break_phase = BreakLifecyclePhase::Retiring;
    true
}

pub(super) fn expired_delivery_can_be_cleared(
    retirement_succeeded: bool,
    lifecycle_phase: BreakLifecyclePhase,
    break_window_present: bool,
) -> bool {
    retirement_succeeded
        || (lifecycle_phase == BreakLifecyclePhase::Idle && !break_window_present)
}

pub(super) fn delivery_generation_after_display_failure(
    delivery_generation: Option<u64>,
    lifecycle_generation: u64,
    lifecycle_phase: BreakLifecyclePhase,
) -> Option<u64> {
    if lifecycle_phase == BreakLifecyclePhase::Orphaned {
        Some(lifecycle_generation)
    } else {
        delivery_generation
    }
}

pub(super) fn cleanup_orphaned_current_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
    delivery: ActiveBreakDelivery,
) -> bool {
    let Some(generation) = delivery.generation else {
        return active_break_delivery(app).is_some();
    };
    if begin_orphan_break_retirement(app, generation)
        && retire_orphan_break_window_for_generation(app, generation).is_ok()
    {
        let _ = unbind_active_break_delivery_generation_if_matches(app, delivery);
    }
    active_break_delivery(app).is_some()
}

pub(super) fn expire_and_retire_active_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
    delivery: ActiveBreakDelivery,
) -> bool {
    let (lifecycle_generation, lifecycle_phase) = break_lifecycle_snapshot(app);
    let break_window_present = app.get_webview_window(BREAK_LABEL).is_some();
    let retirement = match delivery.generation {
        Some(generation) if generation == lifecycle_generation => match lifecycle_phase {
            BreakLifecyclePhase::Bootstrapping
            | BreakLifecyclePhase::Visible
            | BreakLifecyclePhase::Retiring
            | BreakLifecyclePhase::Orphaned => {
                begin_expired_break_retirement(app, generation)
            }
            BreakLifecyclePhase::Idle if break_window_present => {
                if begin_orphan_break_retirement(app, generation) {
                    ExpiredBreakRetirement::Orphaned
                } else {
                    ExpiredBreakRetirement::None
                }
            }
            BreakLifecyclePhase::Idle => ExpiredBreakRetirement::None,
        },
        None => match lifecycle_phase {
            BreakLifecyclePhase::Orphaned => {
                if begin_orphan_break_retirement(app, lifecycle_generation) {
                    ExpiredBreakRetirement::Orphaned
                } else {
                    ExpiredBreakRetirement::None
                }
            }
            BreakLifecyclePhase::Idle if break_window_present => {
                if begin_orphan_break_retirement(app, lifecycle_generation) {
                    ExpiredBreakRetirement::Orphaned
                } else {
                    ExpiredBreakRetirement::None
                }
            }
            _ => ExpiredBreakRetirement::None,
        },
        Some(_) => ExpiredBreakRetirement::None,
    };

    // Lifecycle ownership is resolved before the current delivery becomes a
    // tombstone, so ready can observe only Retiring/Orphaned while the
    // operation mutex prevents a concurrent acknowledgement.
    let Some(expired) = mark_active_break_delivery_expired(app, delivery) else {
        return active_break_delivery(app).is_some();
    };
    let retirement_succeeded = match retirement {
        ExpiredBreakRetirement::Active => expired.generation.is_some_and(|generation| {
            retire_break_window_for_generation(app, generation).is_ok()
        }),
        ExpiredBreakRetirement::Orphaned => {
            let generation = expired.generation.unwrap_or(lifecycle_generation);
            retire_orphan_break_window_for_generation(app, generation).is_ok()
        }
        ExpiredBreakRetirement::None => false,
    };
    let (_, final_phase) = break_lifecycle_snapshot(app);
    let final_window_present = app.get_webview_window(BREAK_LABEL).is_some();
    if expired_delivery_can_be_cleared(
        retirement_succeeded,
        final_phase,
        final_window_present,
    ) {
        clear_active_break_delivery_if_matches(app, expired);
    }
    active_break_delivery(app).is_some()
}

pub(super) fn advance_active_break_delivery<R: Runtime + 'static>(
    app: &AppHandle<R>,
    now_ms: u64,
    activity: Option<ActivitySummary>,
) -> bool {
    let Some(delivery) = active_break_delivery(app) else {
        return false;
    };
    // Retire the exact claim before mutating its generation or retry count.
    let plan = timetable(app);
    let dance_enabled = delivery.mode != BreakMode::Relax && load_runtime_config().dance_enabled;
    let mode = authorized_break_display_mode(delivery.mode, dance_enabled, local_minutes_since_midnight());
    if !delivery.can_attempt(now_ms) || !delivery.still_scheduled(&plan) || !plan.allows(mode)
        || (delivery.mode == BreakMode::Dance && !dance_enabled) {
        return expire_and_retire_active_break_delivery(app, delivery);
    }

    let (lifecycle_generation, lifecycle_phase) = break_lifecycle_snapshot(app);
    if lifecycle_phase == BreakLifecyclePhase::Orphaned
        && (delivery.generation.is_none()
            || delivery.generation == Some(lifecycle_generation))
    {
        if delivery.generation.is_none()
            && !update_active_break_delivery(app, |delivery| {
                delivery.generation = Some(lifecycle_generation);
                delivery.last_error_class = Some(BreakDeliveryErrorClass::Display);
            })
        {
            return false;
        }
        let Some(orphaned_delivery) = active_break_delivery(app) else {
            return false;
        };
        return cleanup_orphaned_current_break_delivery(app, orphaned_delivery);
    }

    if let Some(generation) = delivery.generation {
        if lifecycle_generation != generation {
            update_active_break_delivery(app, |delivery| {
                delivery.last_error_class = Some(BreakDeliveryErrorClass::Busy);
            });
            return true;
        }
        if matches!(
            lifecycle_phase,
            BreakLifecyclePhase::Bootstrapping
                | BreakLifecyclePhase::Visible
                | BreakLifecyclePhase::Retiring
        ) {
            return true;
        }
        if !update_active_break_delivery(app, |delivery| {
            delivery.generation = None;
            delivery.last_error_class = Some(BreakDeliveryErrorClass::StartEvent);
        }) {
            return false;
        }
    }

    if !break_scheduler::may_interrupt(activity) { return true; }
    if !update_active_break_delivery(app, |delivery| {
        delivery.attempt_count = delivery.attempt_count.saturating_add(1);
    }) {
        return false;
    }
    match show_break_window_for_app(app, mode, true) {
        Ok(BreakDisplayOutcome::Delivered { generation }) => {
            acknowledge_active_break_delivery(app, generation);
        }
        Ok(BreakDisplayOutcome::AwaitingFrontend { generation }) => {
            update_active_break_delivery(app, |delivery| {
                delivery.generation = Some(generation);
                delivery.last_error_class = None;
            });
        }
        Ok(BreakDisplayOutcome::Busy) => {
            update_active_break_delivery(app, |delivery| {
                delivery.last_error_class = Some(BreakDeliveryErrorClass::Busy);
            });
        }
        Err(_) => {
            let (lifecycle_generation, lifecycle_phase) = break_lifecycle_snapshot(app);
            let generation = delivery_generation_after_display_failure(
                None,
                lifecycle_generation,
                lifecycle_phase,
            );
            update_active_break_delivery(app, |delivery| {
                delivery.generation = generation;
                delivery.last_error_class = Some(BreakDeliveryErrorClass::Display);
            });
            if lifecycle_phase == BreakLifecyclePhase::Orphaned {
                let Some(orphaned_delivery) = active_break_delivery(app) else {
                    return false;
                };
                if orphaned_delivery.can_attempt(now_ms) {
                    return cleanup_orphaned_current_break_delivery(app, orphaned_delivery);
                }
                return expire_and_retire_active_break_delivery(app, orphaned_delivery);
            }
        }
    }
    active_break_delivery(app).is_some()
}
