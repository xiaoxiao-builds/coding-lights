use super::{
    apply_orphan_cleanup_result_if_matches, break_publication_file_object, break_slot_path,
    break_trigger_path_identity,
    break_window_identity_matches, break_window_initialization_script,
    claim_break_trigger_for_delivery,
    classify_break_trigger_timing, clear_break_delivery_for_generation,
    clear_break_delivery_if_matches,
    delivery_generation_after_display_failure, dispatch_break_operation,
    expired_delivery_can_be_cleared,
    future_break_trigger_poll_delay,
    mark_break_delivery_expired_if_matches,
    panel_guard_requires_fail_visible, panel_transport_active, read_bounded_break_trigger,
    read_break_trigger_once, remove_break_trigger_if_identity_matches,
    rename_break_trigger_noclobber, visibility_needs_repair,
    write_break_trigger_noclobber_at, write_break_trigger_noclobber_with,
    write_private_control_file_atomically,
    ActiveBreakDelivery, BreakDeliverySourceClass, BreakTriggerIoState, BreakTriggerTiming,
    BreakMode, authorized_break_display_mode,
    BreakWindowIdentity, BREAK_DELIVERY_MAX_ATTEMPTS, BREAK_TRIGGER_DELIVERY_WINDOW_MS,
    BREAK_TRIGGER_FUTURE_RECHECK_MAX, BREAK_TRIGGER_MAX_BYTES, BREAK_TRIGGER_POLL_INTERVAL,
    WINDOW_GUARD_INTERVAL,
};
use std::fs;
use std::io::{self, Read};
use std::sync::{mpsc, Arc, Mutex as StdMutex};
use std::thread;
use std::time::Duration;

#[test]
fn only_auto_uses_the_clock_and_bound_dance_requires_permission() {
    for mode in [BreakMode::Dance, BreakMode::Auto] {
        for time in [None, Some(0), Some(19 * 60 + 59), Some(1440)] {
            assert_eq!(authorized_break_display_mode(mode, true, time), if mode == BreakMode::Dance { mode } else { BreakMode::Relax });
        }
        assert_eq!(authorized_break_display_mode(mode, true, Some(20 * 60)), BreakMode::Dance);
        assert_eq!(authorized_break_display_mode(mode, false, Some(20 * 60)), BreakMode::Relax);
    }
    assert_eq!(authorized_break_display_mode(BreakMode::Relax, true, Some(21 * 60)), BreakMode::Relax);
}

#[test]
fn dance_trigger_mode_is_validated_and_preserved_in_current_delivery() {
    let value = serde_json::json!({"dateKey":"2026-11-03", "createdAtMs":1000, "source":"ui-autostart", "mode":"dance"});
    assert_eq!(classify_break_trigger_timing(&value, 1000), BreakTriggerTiming::Deliver);
    assert_eq!(ActiveBreakDelivery::from_trigger(&value).unwrap().mode, BreakMode::Dance);
    for invalid in [serde_json::json!(null), serde_json::json!(true), serde_json::json!("invalid")] {
        let mut bad = value.clone(); bad["mode"] = invalid;
        assert_eq!(classify_break_trigger_timing(&bad, 1000), BreakTriggerTiming::Drop);
        assert!(ActiveBreakDelivery::from_trigger(&bad).is_none());
    }
    let delayed = serde_json::json!({"createdAtMs":1000,"deferUntilMs":2000,"source":"ui-delay","mode":"dance"});
    assert_eq!(ActiveBreakDelivery::from_trigger(&delayed).unwrap().mode, BreakMode::Dance);
}

#[cfg(target_os = "macos")]
#[test]
fn only_the_local_20_hour_dance_slot_gets_a_one_hour_wake_window() {
    let start = 1_800_000_000_000u64;
    let (scheduled, clock) = (0..1440).find_map(|m| {
        let ms = start + m * 60_000;
        let clock = super::break_scheduler::LocalClock::at(ms)?;
        (clock.minute == 1200).then_some((ms, clock))
    }).unwrap();
    let mut value = serde_json::json!({"createdAtMs":scheduled, "dateKey":clock.date, "mode":"dance", "source":"ui-autostart"});
    assert_eq!(classify_break_trigger_timing(&value, scheduled + 3_600_000), BreakTriggerTiming::Deliver);
    assert_eq!(classify_break_trigger_timing(&value, scheduled + 3_600_001), BreakTriggerTiming::Drop);
    value["createdAtMs"] = (scheduled - 60_000).into();
    assert_eq!(classify_break_trigger_timing(&value, scheduled + 120_000), BreakTriggerTiming::Drop);
    value["source"] = "ui-delay".into();
    value["deferUntilMs"] = scheduled.into();
    assert_eq!(classify_break_trigger_timing(&value, scheduled + 120_001), BreakTriggerTiming::Drop);
}

#[test]
fn background_guards_use_low_frequency_intervals() {
    assert_eq!(BREAK_TRIGGER_POLL_INTERVAL, Duration::from_secs(5));
    assert_eq!(WINDOW_GUARD_INTERVAL, Duration::from_secs(30));
}

#[test]
fn one_shot_trigger_timing_rejects_backlog_and_bounds_explicit_delay() {
    let created_at_ms = 1_000_000;
    let auto = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": created_at_ms,
        "source": "ui-autostart"
    });
    assert_eq!(
        classify_break_trigger_timing(&auto, created_at_ms + 60_000),
        BreakTriggerTiming::Deliver
    );
    assert_eq!(
        classify_break_trigger_timing(&auto, created_at_ms + 180_000),
        BreakTriggerTiming::Drop
    );
    let historical_auto = serde_json::json!({
        "dateKey": "2026-07-29",
        "reminderId": "morning-1",
        "createdAtMs": created_at_ms,
        "source": "ui-autostart"
    });
    assert_eq!(
        classify_break_trigger_timing(&historical_auto, created_at_ms + 60_000),
        BreakTriggerTiming::Drop
    );

    let delayed = serde_json::json!({
        "createdAtMs": created_at_ms,
        "deferUntilMs": created_at_ms + 15 * 60_000,
        "source": "ui-delay"
    });
    assert_eq!(
        classify_break_trigger_timing(&delayed, created_at_ms + 5 * 60_000),
        BreakTriggerTiming::Future
    );
    assert_eq!(
        classify_break_trigger_timing(&delayed, created_at_ms + 16 * 60_000),
        BreakTriggerTiming::Deliver
    );
    assert_eq!(
        classify_break_trigger_timing(&delayed, created_at_ms + 18 * 60_000),
        BreakTriggerTiming::Drop
    );

    let excessive_delay = serde_json::json!({
        "createdAtMs": created_at_ms,
        "deferUntilMs": created_at_ms + 241 * 60_000,
        "source": "ui-delay"
    });
    assert_eq!(
        classify_break_trigger_timing(&excessive_delay, created_at_ms + 1),
        BreakTriggerTiming::Drop
    );
    assert_eq!(
        classify_break_trigger_timing(
            &serde_json::json!({
                "createdAtMs": created_at_ms,
                "source": "unknown"
            }),
            created_at_ms + 1
        ),
        BreakTriggerTiming::Drop
    );
}

#[test]
fn window_visibility_is_repaired_only_when_state_drifted() {
    assert!(!visibility_needs_repair(true, true));
    assert!(!visibility_needs_repair(false, false));
    assert!(visibility_needs_repair(true, false));
    assert!(visibility_needs_repair(false, true));
}

#[test]
fn panel_transport_runs_only_while_the_ready_panel_is_expanded() {
    assert!(!panel_transport_active(false, false));
    assert!(!panel_transport_active(false, true));
    assert!(!panel_transport_active(true, false));
    assert!(panel_transport_active(true, true));
}

#[test]
fn a_surviving_panel_transport_is_guarded_as_fail_visible() {
    assert!(!panel_guard_requires_fail_visible(false, false, false));
    assert!(panel_guard_requires_fail_visible(true, false, false));
    assert!(panel_guard_requires_fail_visible(true, false, true));
    assert!(panel_guard_requires_fail_visible(true, true, false));
    assert!(!panel_guard_requires_fail_visible(true, true, true));
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[test]
fn break_trigger_is_committed_as_one_complete_json_file() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-trigger-test-{}-{}",
        std::process::id(),
        super::current_time_ms()
    ));
    fs::create_dir_all(&root).unwrap();
    let path = break_slot_path(&root, BreakMode::Relax);
    let body = "{\"createdAtMs\":1}\n";
    let committed_identity = write_break_trigger_noclobber_at(&path, body).unwrap().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), body);
    assert_eq!(
        break_trigger_path_identity(&path).as_deref(),
        Some(committed_identity.as_str())
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = fs::metadata(&path).unwrap();
        assert_eq!(metadata.nlink(), 1);
        assert_eq!(metadata.mode() & 0o777, 0o600);
    }
    #[cfg(windows)]
    {
        use std::mem::MaybeUninit;
        use std::os::windows::io::AsRawHandle;
        let file = fs::File::open(&path).unwrap();
        let mut information = MaybeUninit::<super::WindowsByHandleFileInformation>::uninit();
        // SAFETY: the file remains open and a successful call fills the buffer.
        assert_ne!(unsafe {
            super::get_file_information_by_handle(file.as_raw_handle(), information.as_mut_ptr())
        }, 0);
        assert_eq!(unsafe { information.assume_init() }.number_of_links, 1);
    }
    assert_eq!(
        fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count(),
        0
    );
    fs::remove_dir_all(root).unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[test]
fn delayed_trigger_collision_preserves_the_existing_file_and_visible_reminder() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-noclobber-existing-{}-{}",
        std::process::id(), super::current_time_ms(),
    ));
    fs::create_dir_all(&root).unwrap();
    let path = break_slot_path(&root, BreakMode::Relax);
    let body = "{\"createdAtMs\":1,\"source\":\"ui-delay\",\"deferUntilMs\":60001}\n";
    write_break_trigger_noclobber_at(&path, body).unwrap();
    let original_object = break_publication_file_object(&fs::File::open(&path).unwrap()).unwrap();

    let collision_kind = std::cell::Cell::new(None);
    assert!(write_break_trigger_noclobber_with(&path, "{\"createdAtMs\":2}\n", |temporary, target| {
        let result = rename_break_trigger_noclobber(temporary, target);
        collision_kind.set(result.as_ref().err().map(|error| error.kind()));
        result
    }).is_err());
    assert_eq!(collision_kind.get(), Some(io::ErrorKind::AlreadyExists));
    assert_eq!(fs::read_to_string(&path).unwrap(), body);
    assert_eq!(
        break_publication_file_object(&fs::File::open(&path).unwrap()).unwrap(),
        original_object,
    );
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);

    // Bind the real EEXIST outcome above to the production command's
    // failure branch: restore Visible and return before cancellation.
    let source = include_str!("mod.rs");
    let start = source.find("fn delay_break_window_for_app(").unwrap();
    let end = source.len();
    let command = &source[start..end];
    assert!(command.find("trigger_io.lock()").unwrap()
        < command.find("write_delayed_break_trigger(now_ms, defer_until_ms, mode)").unwrap());
    let failure = command.find("Err(error) => {").unwrap();
    let cancellation = command.find("clear_active_break_delivery_for_generation").unwrap();
    assert!(failure < cancellation);
    assert!(command[failure..cancellation].contains("restore_visible_break_lifecycle(&app, generation)"));
    assert!(command[failure..cancellation].contains("return Err(error);"));
    fs::remove_dir_all(root).unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[test]
fn failed_no_clobber_publication_removes_only_its_own_unpublished_temp() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-noclobber-failure-{}-{}",
        std::process::id(), super::current_time_ms(),
    ));
    fs::create_dir_all(&root).unwrap();
    let path = break_slot_path(&root, BreakMode::Relax);
    let body = "{\"createdAtMs\":1}\n";
    write_break_trigger_noclobber_at(&path, body).unwrap();
    let original_object = break_publication_file_object(&fs::File::open(&path).unwrap()).unwrap();
    for kind in [io::ErrorKind::PermissionDenied, io::ErrorKind::Unsupported] {
        assert!(write_break_trigger_noclobber_with(&path, "replacement", |temporary, target| {
            assert!(temporary.exists());
            assert_eq!(target, path.as_path());
            Err(io::Error::new(kind, "injected pre-commit failure"))
        }).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), body);
        assert_eq!(
            break_publication_file_object(&fs::File::open(&path).unwrap()).unwrap(),
            original_object,
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    }
    let absent = root.join("absent.json");
    assert!(write_break_trigger_noclobber_with(&absent, body, |_, _| {
        Err(io::Error::new(io::ErrorKind::PermissionDenied, "injected failure"))
    }).is_err());
    assert!(!absent.exists());
    assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[test]
fn post_commit_identity_failure_does_not_report_a_snooze_as_uncommitted() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-noclobber-postcommit-{}-{}",
        std::process::id(), super::current_time_ms(),
    ));
    fs::create_dir_all(&root).unwrap();
    let body = "{\"createdAtMs\":1}\n";
    for replaced in [false, true] {
        let path = root.join(format!("break-trigger-{replaced}.json"));
        let consumed = root.join(format!("already-consumed-{replaced}.json"));
        let mut publications = 0;
        let result = write_break_trigger_noclobber_with(&path, body, |temporary, target| {
            publications += 1;
            rename_break_trigger_noclobber(temporary, target)?;
            // Model the committed identity becoming unreadable or a newer
            // file owning the slot before the optional rollback read.
            fs::rename(target, &consumed)?;
            if replaced {
                fs::write(target, b"newer trigger")?;
            }
            Ok(())
        });
        assert_eq!(result.unwrap(), None);
        assert_eq!(publications, 1);
        assert_eq!(fs::read_to_string(&consumed).unwrap(), body);
        if replaced {
            assert_eq!(fs::read(&path).unwrap(), b"newer trigger");
        } else {
            assert!(!path.exists());
        }
    }
    assert_eq!(fs::read_dir(&root).unwrap().count(), 3);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux", windows))]
#[test]
fn abandoned_unpublished_snooze_temp_cannot_poison_the_trigger_slot() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-noclobber-crash-{}-{}",
        std::process::id(), super::current_time_ms(),
    ));
    fs::create_dir_all(&root).unwrap();
    let abandoned = root.join(".break-trigger.delay.abandoned.tmp");
    fs::write(&abandoned, b"uncommitted fixture").unwrap();
    let path = break_slot_path(&root, BreakMode::Relax);
    write_break_trigger_noclobber_at(&path, "{\"createdAtMs\":1}\n").unwrap();
    assert_eq!(fs::read(&abandoned).unwrap(), b"uncommitted fixture");
    assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(fs::metadata(&path).unwrap().nlink(), 1);
    }
    fs::remove_dir_all(root).unwrap();
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
#[test]
fn unsupported_no_clobber_platform_fails_closed() {
    assert_eq!(
        rename_break_trigger_noclobber(
            std::path::Path::new("unpublished.tmp"),
            std::path::Path::new("break-relax-trigger.json"),
        ).unwrap_err().kind(),
        io::ErrorKind::Unsupported,
    );
}


#[test]
fn delivered_break_trigger_is_claimed_without_history() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-trigger-consume-test-{}-{}",
        std::process::id(),
        super::current_time_ms()
    ));
    fs::create_dir_all(&root).unwrap();
    let path = break_slot_path(&root, BreakMode::Relax);
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 1,
        "source": "ui-autostart"
    });
    fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
    let identity = break_trigger_path_identity(&path).unwrap();
    let mut quarantined_identity = None;

    let delivery = claim_break_trigger_for_delivery(
        &path,
        &identity,
        &value,
        &mut quarantined_identity,
    )
    .unwrap();

    assert!(!path.exists());
    assert_eq!(quarantined_identity, None);
    assert_eq!(delivery.deadline_ms, 1 + BREAK_TRIGGER_DELIVERY_WINDOW_MS);
    assert_eq!(delivery.source_class, BreakDeliverySourceClass::Scheduled);
    assert_eq!(delivery.attempt_count, 0);
    assert_eq!(delivery.generation, None);
    assert_eq!(delivery.last_error_class, None);
    assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
    fs::remove_dir(root).unwrap();
}

#[test]
fn current_delivery_retries_are_bounded_by_deadline_and_attempt_count() {
    let value = serde_json::json!({
        "createdAtMs": 1,
        "deferUntilMs": 10_000,
        "source": "ui-delay"
    });
    let mut delivery = ActiveBreakDelivery::from_trigger(&value).unwrap();
    assert_eq!(delivery.source_class, BreakDeliverySourceClass::Snoozed);
    assert!(delivery.can_attempt(delivery.deadline_ms));
    assert!(!delivery.can_attempt(delivery.deadline_ms + 1));

    delivery.attempt_count = BREAK_DELIVERY_MAX_ATTEMPTS;
    assert!(!delivery.can_attempt(10_000));
}

#[test]
fn expired_delivery_stays_as_an_exact_tombstone_until_retirement_clears_it() {
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 10_000,
        "source": "ui-autostart"
    });
    let expected = ActiveBreakDelivery::from_trigger(&value).unwrap();
    let mut active = Some(expected);
    let mut different = expected;
    different.generation = Some(99);

    assert_eq!(mark_break_delivery_expired_if_matches(&mut active, different), None);
    let expired = mark_break_delivery_expired_if_matches(&mut active, expected).unwrap();
    assert!(expired.expired);
    assert!(!expired.can_attempt(10_000));
    assert!(!clear_break_delivery_if_matches(&mut active, expected));
    assert!(clear_break_delivery_if_matches(&mut active, expired));
    assert_eq!(active, None);
}

#[test]
fn pre_deadline_orphan_cleanup_preserves_retry_until_cleanup_succeeds() {
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 10_000,
        "source": "ui-autostart"
    });
    let mut orphaned = ActiveBreakDelivery::from_trigger(&value).unwrap();
    orphaned.generation = Some(7);
    let mut active = Some(orphaned);

    assert_eq!(
        apply_orphan_cleanup_result_if_matches(&mut active, orphaned, false),
        None
    );
    assert_eq!(active, Some(orphaned));
    assert_eq!(active.unwrap().generation, Some(7));
    assert!(active.unwrap().can_attempt(10_000));

    let retry =
        apply_orphan_cleanup_result_if_matches(&mut active, orphaned, true).unwrap();
    assert_eq!(retry.generation, None);
    assert!(!retry.expired);
    assert!(retry.can_attempt(10_000));
    assert_eq!(active, Some(retry));

    let deadline_expired = retry;
    assert!(!deadline_expired.can_attempt(deadline_expired.deadline_ms + 1));
    active = Some(deadline_expired);
    let tombstone =
        mark_break_delivery_expired_if_matches(&mut active, deadline_expired).unwrap();
    assert!(tombstone.expired);
    assert!(!tombstone.can_attempt(10_000));
    assert_eq!(active, Some(tombstone));
}

#[test]
fn orphan_retirement_failure_keeps_generation_tombstone_and_blocks_new_claims() {
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 10_000,
        "source": "ui-autostart"
    });
    let mut delivery = ActiveBreakDelivery::from_trigger(&value).unwrap();
    delivery.generation = delivery_generation_after_display_failure(
        delivery.generation,
        7,
        super::BreakLifecyclePhase::Orphaned,
    );
    assert_eq!(delivery.generation, Some(7));
    let mut active = Some(delivery);
    let expired = mark_break_delivery_expired_if_matches(&mut active, delivery).unwrap();

    assert!(!expired_delivery_can_be_cleared(
        false,
        super::BreakLifecyclePhase::Orphaned,
        true,
    ));
    assert_eq!(active, Some(expired));
    assert_eq!(active.unwrap().generation, Some(7));
    assert!(active.is_some(), "a tombstone must block the watcher claim path");
    assert!(!active.unwrap().can_attempt(10_000));

    assert!(expired_delivery_can_be_cleared(
        true,
        super::BreakLifecyclePhase::Idle,
        false,
    ));
    assert!(clear_break_delivery_if_matches(&mut active, expired));
    assert_eq!(active, None);
}

#[test]
fn unbound_expiry_clears_only_after_idle_has_no_break_window() {
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 10_000,
        "source": "ui-autostart"
    });
    let delivery = ActiveBreakDelivery::from_trigger(&value).unwrap();
    assert_eq!(delivery.generation, None);
    assert!(!expired_delivery_can_be_cleared(
        false,
        super::BreakLifecyclePhase::Visible,
        true,
    ));
    assert!(!expired_delivery_can_be_cleared(
        false,
        super::BreakLifecyclePhase::Orphaned,
        false,
    ));
    assert!(!expired_delivery_can_be_cleared(
        false,
        super::BreakLifecyclePhase::Idle,
        true,
    ));
    assert!(expired_delivery_can_be_cleared(
        false,
        super::BreakLifecyclePhase::Idle,
        false,
    ));
}

#[cfg(target_os = "macos")]
#[test]
fn break_focus_return_belongs_to_one_closed_window_and_respects_panel_focus() {
    let own_pid = std::process::id() as i32;
    let previous = own_pid + 1;
    let mut state = super::BreakWindowState {
        break_generation: 4,
        break_previous_frontmost_pid: Some(previous),
        break_return_focus_on_destroy: true,
        ..Default::default()
    };
    assert_eq!(state.break_focus_target(3, Some(own_pid), false), None);
    assert_eq!(state.break_focus_target(4, Some(previous), false), None);
    state.clear_break_focus_target(3);
    assert_eq!(state.break_focus_target(4, Some(own_pid), false), Some(previous));
    state.clear_break_focus_target(4);
    assert_eq!(state.break_previous_frontmost_pid, None);
    assert!(!state.break_return_focus_on_destroy);
    assert_eq!(state.break_focus_target(4, Some(own_pid), false), None);

    for (pid, expanded, armed) in [(previous, true, true), (previous, false, false), (own_pid, false, true)] {
        state.break_previous_frontmost_pid = Some(pid);
        state.break_return_focus_on_destroy = armed;
        assert_eq!(state.break_focus_target(4, Some(own_pid), expanded), None);
    }
}

#[test]
fn stale_break_window_identity_cannot_cross_into_a_new_generation() {
    let first = BreakWindowIdentity {
        expected_generation: 7,
        window_incarnation: 11,
    };
    let second = BreakWindowIdentity {
        expected_generation: 8,
        window_incarnation: 12,
    };

    assert!(break_window_identity_matches(
        first.expected_generation,
        first.window_incarnation,
        first,
    ));
    assert!(!break_window_identity_matches(
        second.expected_generation,
        second.window_incarnation,
        first,
    ));
    assert!(!break_window_identity_matches(
        first.expected_generation,
        second.window_incarnation,
        first,
    ));
    assert!(break_window_initialization_script(first)
        .unwrap()
        .contains(
            "Object.freeze({\"expectedGeneration\":7,\"windowIncarnation\":11})",
        ));
}

#[test]
fn retiring_one_generation_preserves_unbound_and_newer_deliveries() {
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 10_000,
        "source": "ui-autostart"
    });
    let unbound = ActiveBreakDelivery::from_trigger(&value).unwrap();
    let mut active = Some(unbound);
    assert!(!clear_break_delivery_for_generation(&mut active, 7));
    assert_eq!(active, Some(unbound));

    let mut newer = unbound;
    newer.generation = Some(8);
    active = Some(newer);
    assert!(!clear_break_delivery_for_generation(&mut active, 7));
    assert_eq!(active, Some(newer));

    let mut current = unbound;
    current.generation = Some(7);
    active = Some(current);
    assert!(clear_break_delivery_for_generation(&mut active, 7));
    assert_eq!(active, None);
}

#[test]
fn a_snooze_due_during_another_window_survives_only_with_the_admitted_identity() {
    let dir = std::env::temp_dir().join(format!("break-queue-{}-{}", std::process::id(), super::current_time_ms()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("trigger.json");
    let old = r#"{"source":"ui-delay","mode":"dance","createdAtMs":1000,"deferUntilMs":90000}"#;
    let mut poll = Duration::from_secs(5);
    let mut reader = super::TriggerReader::default();
    for replace in [false, true] {
        write_break_trigger_noclobber_at(&path, old).unwrap();
        assert!(reader.poll(&path, 90000, 0, false, &mut poll).is_none());
        if replace {
            super::replace_snooze(&path, BreakMode::Dance, &old.replace("90000", "80000")).unwrap();
        }
        let delivery = reader.poll(&path, 600000, 0, true, &mut poll);
        assert_eq!(delivery.is_some(), !replace);
        if let Some(delivery) = delivery {
            assert_eq!(delivery.mode, BreakMode::Dance);
            assert!(delivery.can_attempt(600000));
        }
        assert!(!path.exists());
    }
    fs::remove_dir(dir).unwrap();
}

#[test]
fn repeated_snooze_replaces_only_its_mode_and_rollback_restores_original() {
    let dir = std::env::temp_dir().join(format!("break-replace-{}-{}", std::process::id(), super::current_time_ms()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("trigger.json");
    let old = r#"{"source":"ui-delay","mode":"dance","createdAtMs":1000,"deferUntilMs":90000}"#;
    let new = old.replace("90000", "150000");
    write_break_trigger_noclobber_at(&path, old).unwrap();
    assert!(super::replace_snooze(&path, BreakMode::Relax, &new).is_err());
    let committed = super::replace_snooze(&path, BreakMode::Dance, &new).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), new);
    committed.rollback().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), old);
    let committed = super::replace_snooze(&path, BreakMode::Dance, &new).unwrap();
    super::replace_snooze(&path, BreakMode::Dance, old).unwrap();
    assert!(committed.rollback().is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), old);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn break_guard_fetches_the_break_window_only_inside_the_operation_lock() {
    let source = include_str!("mod.rs");
    let start = source.find("fn guard_break_window").unwrap();
    let end = source[start..]
        .find("fn start_break_trigger_watcher")
        .map(|offset| start + offset)
        .unwrap();
    let guard = &source[start..end];
    let operation_lock = guard
        .find("let _delivery_operation_guard = match trigger_io.lock()")
        .unwrap();
    let break_window_fetch = guard
        .find("app.get_webview_window(BREAK_LABEL)")
        .unwrap();
    assert!(operation_lock < break_window_fetch);
    assert_eq!(
        guard[..operation_lock]
            .matches("app.get_webview_window(BREAK_LABEL)")
            .count(),
        0,
    );
}

#[test]
fn watcher_never_claims_while_a_delivery_or_tombstone_is_current() {
    let source = include_str!("mod.rs");
    let start = source.find("fn start_break_trigger_watcher").unwrap();
    let end = source[start..]
        .find("fn authorize_custom_media")
        .map(|offset| start + offset)
        .unwrap();
    let watcher = &source[start..end];
    let current_delivery_check = watcher
        .find("let mut idle = active_break_delivery(&app).is_none()")
        .unwrap();
    let claim = watcher.find("reader.poll(").unwrap();

    assert!(current_delivery_check < claim);
    assert!(watcher[claim..].contains("started, idle, &mut next_poll_delay"));
    assert!(watcher[claim..].contains("idle = false;"));
}

#[test]
fn reminder_dispatch_leaves_main_thread_free_for_a_contended_native_getter() {
    let operation = Arc::new(StdMutex::new(BreakTriggerIoState));
    let (guard_locked_tx, guard_locked_rx) = mpsc::channel();
    let (native_request_tx, native_request_rx) = mpsc::channel();
    let (native_reply_tx, native_reply_rx) = mpsc::channel();
    let guard_operation = Arc::clone(&operation);
    let guard = thread::spawn(move || {
        let _operation_guard = guard_operation.lock().unwrap();
        guard_locked_tx.send(()).unwrap();
        // Model Wry's window_getter: the background guard cannot release
        // the operation mutex until the main event thread answers it.
        native_request_tx.send(()).unwrap();
        native_reply_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    guard_locked_rx.recv_timeout(Duration::from_secs(5)).unwrap();

    let main_thread = thread::current().id();
    let (callback_started_tx, callback_started_rx) = mpsc::channel();
    let (callback_finished_tx, callback_finished_rx) = mpsc::channel();
    let callback = dispatch_break_operation(move || {
        callback_started_tx.send(thread::current().id()).unwrap();
        let _operation_guard = operation.lock().unwrap();
        callback_finished_tx.send(()).unwrap();
        Err::<(), String>("operation error reaches the IPC caller".to_string())
    });
    assert_ne!(
        callback_started_rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        main_thread,
    );
    assert!(matches!(
        callback_finished_rx.try_recv(),
        Err(mpsc::TryRecvError::Empty),
    ));

    // The production dispatcher returned without waiting for the mutex,
    // so this event thread can service the native getter and break the cycle.
    native_request_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    native_reply_tx.send(()).unwrap();
    guard.join().unwrap();
    callback_finished_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        tauri::async_runtime::block_on(callback).unwrap(),
        Err("operation error reaches the IPC caller".to_string()),
    );
}

#[test]
fn delivery_operation_mutex_keeps_busy_snooze_commit_and_cancel_atomic() {
    let operation = Arc::new(StdMutex::new(BreakTriggerIoState));
    let value = serde_json::json!({
        "dateKey": "2026-07-29",
        "createdAtMs": 10_000,
        "source": "ui-autostart"
    });
    let state = Arc::new(StdMutex::new((
        Some(ActiveBreakDelivery::from_trigger(&value).unwrap()),
        false,
    )));
    let (operation_locked_tx, operation_locked_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let delay_operation = Arc::clone(&operation);
    let delay_state = Arc::clone(&state);
    let delay = thread::spawn(move || {
        let _operation_guard = delay_operation.lock().unwrap();
        {
            let mut state = delay_state.lock().unwrap();
            state.1 = true;
            state.0 = None;
        }
        operation_locked_tx.send(()).unwrap();
        release_rx.recv().unwrap();
    });
    operation_locked_rx.recv().unwrap();

    let (watcher_started_tx, watcher_started_rx) = mpsc::channel();
    let (watcher_observed_tx, watcher_observed_rx) = mpsc::channel();
    let watcher_operation = Arc::clone(&operation);
    let watcher_state = Arc::clone(&state);
    let watcher = thread::spawn(move || {
        watcher_started_tx.send(()).unwrap();
        let _operation_guard = watcher_operation.lock().unwrap();
        watcher_observed_tx.send(*watcher_state.lock().unwrap()).unwrap();
    });
    watcher_started_rx.recv().unwrap();
    assert!(matches!(watcher_observed_rx.try_recv(), Err(mpsc::TryRecvError::Empty)));

    release_tx.send(()).unwrap();
    delay.join().unwrap();
    assert_eq!(watcher_observed_rx.recv().unwrap(), (None, true));
    watcher.join().unwrap();
}

#[test]
fn break_trigger_consumer_never_removes_a_newer_replacement() {
    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-trigger-replacement-test-{}-{}",
        std::process::id(),
        super::current_time_ms()
    ));
    fs::create_dir_all(&root).unwrap();
    let path = break_slot_path(&root, BreakMode::Relax);
    write_private_control_file_atomically(&path, "{\"createdAtMs\":1}\n").unwrap();
    let observed_identity = break_trigger_path_identity(&path).unwrap();

    write_private_control_file_atomically(&path, "{\"createdAtMs\":2}\n").unwrap();
    assert!(!remove_break_trigger_if_identity_matches(&path, &observed_identity).unwrap());
    assert_eq!(fs::read_to_string(&path).unwrap(), "{\"createdAtMs\":2}\n");

    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn break_trigger_reader_rejects_symlink_hardlink_wrong_mode_and_oversize_files() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let root = std::env::temp_dir().join(format!(
        "coding-lights-break-trigger-safety-test-{}-{}",
        std::process::id(),
        super::current_time_ms()
    ));
    fs::create_dir_all(&root).unwrap();

    let target = root.join("target.json");
    fs::write(&target, b"{\"createdAtMs\":1}\n").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
    let symlink_path = root.join("symlink.json");
    symlink(&target, &symlink_path).unwrap();
    assert!(read_break_trigger_once(&symlink_path).is_err());

    let hardlink_path = root.join("hardlink.json");
    fs::hard_link(&target, &hardlink_path).unwrap();
    assert!(read_break_trigger_once(&hardlink_path).is_err());
    assert!(read_break_trigger_once(&target).is_err());
    fs::remove_file(&hardlink_path).unwrap();
    assert_eq!(
        read_break_trigger_once(&target).unwrap().as_deref(),
        Some("{\"createdAtMs\":1}\n")
    );

    let wrong_mode_path = root.join("wrong-mode.json");
    fs::write(&wrong_mode_path, b"{\"createdAtMs\":1}\n").unwrap();
    fs::set_permissions(&wrong_mode_path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(read_break_trigger_once(&wrong_mode_path).is_err());

    let oversize_path = root.join("oversize.json");
    fs::write(
        &oversize_path,
        vec![b'x'; BREAK_TRIGGER_MAX_BYTES as usize + 1],
    )
    .unwrap();
    fs::set_permissions(&oversize_path, fs::Permissions::from_mode(0o600)).unwrap();
    assert!(read_break_trigger_once(&oversize_path).is_err());

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn bounded_break_trigger_reader_never_consumes_more_than_the_cap_plus_guard() {
    struct CountingReader {
        remaining: usize,
        returned: usize,
        largest_request: usize,
    }

    impl Read for CountingReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            self.largest_request = self.largest_request.max(buffer.len());
            let count = self.remaining.min(buffer.len());
            buffer[..count].fill(b'x');
            self.remaining -= count;
            self.returned += count;
            Ok(count)
        }
    }

    let mut reader = CountingReader {
        remaining: BREAK_TRIGGER_MAX_BYTES as usize * 4,
        returned: 0,
        largest_request: 0,
    };
    assert!(read_bounded_break_trigger(&mut reader).is_err());
    assert_eq!(reader.returned, BREAK_TRIGGER_MAX_BYTES as usize + 1);
    assert!(reader.largest_request <= BREAK_TRIGGER_MAX_BYTES as usize + 1);
}

#[test]
fn future_break_trigger_reuses_memory_and_sleeps_at_most_thirty_seconds() {
    let now_ms = 1_000;
    let soon = serde_json::json!({ "deferUntilMs": now_ms + 2_000 });
    let later = serde_json::json!({ "deferUntilMs": now_ms + 240_000 });

    assert_eq!(
        future_break_trigger_poll_delay(&soon, now_ms),
        Duration::from_secs(2)
    );
    assert_eq!(
        future_break_trigger_poll_delay(&later, now_ms),
        BREAK_TRIGGER_FUTURE_RECHECK_MAX
    );
}
