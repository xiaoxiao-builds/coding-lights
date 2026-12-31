use super::ActivitySummary;
use super::{runtime_config::BreakSchedule, BreakMode, BREAK_TRIGGER_DELIVERY_WINDOW_MS};

pub(super) const SUPPORTED: bool = cfg!(any(target_os = "macos", windows));

pub(super) struct LocalClock {
    pub date: String,
    pub minute: u16,
    pub millis_in_minute: u64,
}

impl LocalClock {
    #[cfg(target_os = "macos")]
    pub fn at(ms: u64) -> Option<Self> {
        let seconds = libc::time_t::try_from(ms / 1000).ok()?;
        let mut local = std::mem::MaybeUninit::uninit();
        // localtime_r initializes caller-owned storage using the current local timezone.
        let local = unsafe {
            if libc::localtime_r(&seconds, local.as_mut_ptr()).is_null() { return None; }
            local.assume_init()
        };
        Some(Self {
            date: format!("{:04}-{:02}-{:02}", local.tm_year + 1900, local.tm_mon + 1, local.tm_mday),
            minute: (local.tm_hour * 60 + local.tm_min) as u16,
            millis_in_minute: local.tm_sec as u64 * 1000 + ms % 1000,
        })
    }

    #[cfg(windows)]
    pub fn at(ms: u64) -> Option<Self> {
        windows_clock::local_time(ms)
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    pub fn at(_: u64) -> Option<Self> { None }
}

#[cfg(windows)]
mod windows_clock {
    use super::{super::WindowsFileTime, LocalClock};

    #[repr(C)]
    #[derive(Default)]
    struct SystemTime {
        year: u16, month: u16, day_of_week: u16, day: u16,
        hour: u16, minute: u16, second: u16, milliseconds: u16,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn FileTimeToSystemTime(file: *const WindowsFileTime, utc: *mut SystemTime) -> i32;
        fn SystemTimeToTzSpecificLocalTimeEx(zone: *const std::ffi::c_void,
            utc: *const SystemTime, local: *mut SystemTime) -> i32;
    }

    pub(super) fn local_time(ms: u64) -> Option<LocalClock> {
        // FILETIME counts 100 ns ticks since 1601. Convert the supplied instant,
        // not just "now": wake-up delivery also validates the original slot.
        let ticks = ms.checked_add(11_644_473_600_000)?.checked_mul(10_000)?;
        if ticks > i64::MAX as u64 { return None; }
        let file = WindowsFileTime { low: ticks as u32, high: (ticks >> 32) as u32 };
        let mut utc = SystemTime::default();
        let mut local = SystemTime::default();
        // SAFETY: the C layouts match FILETIME and SYSTEMTIME. The null zone
        // selects the system's local time zone, including its daylight rules.
        unsafe {
            if FileTimeToSystemTime(&file, &mut utc) == 0
                || SystemTimeToTzSpecificLocalTimeEx(std::ptr::null(), &utc, &mut local) == 0
            { return None; }
        }
        Some(LocalClock {
            date: format!("{:04}-{:02}-{:02}", local.year, local.month, local.day),
            minute: local.hour * 60 + local.minute,
            millis_in_minute: u64::from(local.second) * 1000 + u64::from(local.milliseconds),
        })
    }
}

const MINUTE: u64 = 60_000;
pub(super) const DANCE_WINDOW_MS: u64 = 60 * MINUTE;
const ATTENTION_WAIT_MS: u64 = 15 * MINUTE;
// A change is effective immediately, without backfilling elapsed slots.
#[derive(Clone)]
pub(super) struct Timetable {
    pub schedule: BreakSchedule,
    pub changed_at: u64,
}

impl Timetable {
    pub fn update(&mut self, next: BreakSchedule, now: u64) {
        if self.schedule != next {
            self.changed_at = now;
            self.schedule = next;
        }
    }
    pub fn allows(&self, mode: BreakMode) -> bool {
        match mode {
            BreakMode::Dance => self.schedule.dance_enabled,
            BreakMode::Relax => self.schedule.eye_enabled,
            BreakMode::Auto => self.schedule.eye_enabled || self.schedule.dance_enabled,
        }
    }
}

pub(super) fn may_interrupt(activity: Option<ActivitySummary>) -> bool {
    activity.is_some_and(|a| !a.has_pending_attention)
}

#[derive(Clone, Copy)]
struct Intent {
    scheduled: u64,
    dance: bool,
    overnight: bool,
    minute: u16,
    phase: SchedulePhase,
}

#[derive(Clone, Copy)]
enum SchedulePhase {
    Due,
    WaitingUntil(u64),
    ReadyAt(u64),
}

impl Intent {
    fn release(&mut self, now: u64, activity: Option<ActivitySummary>) -> Result<Option<u64>, ()> {
        let dance = self.dance;
        let deadline = self.scheduled + if dance { DANCE_WINDOW_MS } else { BREAK_TRIGGER_DELIVERY_WINDOW_MS };
        if matches!(self.phase, SchedulePhase::Due) {
            if now > deadline { return Err(()); }
            if !may_interrupt(activity) {
                let limit = now + ATTENTION_WAIT_MS;
                // Leave one polling interval to claim a Dance near the end of its wake window.
                self.phase = SchedulePhase::WaitingUntil(if dance {
                    limit.min(deadline.saturating_sub(super::BREAK_TRIGGER_POLL_INTERVAL.as_millis() as u64))
                } else { limit });
            } else {
                self.phase = SchedulePhase::ReadyAt(self.scheduled);
            }
        }
        if let SchedulePhase::WaitingUntil(limit) = self.phase {
            if now > limit.saturating_add(BREAK_TRIGGER_DELIVERY_WINDOW_MS) || dance && now > deadline {
                return Err(());
            }
            if now >= limit && !may_interrupt(activity) { return Err(()); }
            if now < limit && (!may_interrupt(activity) || !activity.is_some_and(|a| a.all_green_running)) { return Ok(None); }
            self.phase = SchedulePhase::ReadyAt(if dance && !self.overnight { self.scheduled } else { now });
        }
        if let SchedulePhase::ReadyAt(created) = self.phase {
            if !may_interrupt(activity) { return Err(()); }
            let expires = if dance { deadline } else { created + BREAK_TRIGGER_DELIVERY_WINDOW_MS };
            if now <= expires { return Ok(Some(created)); }
        }
        Err(())
    }
}

#[derive(Default)]
pub(super) struct Scheduler {
    high_water: u64,
    date: String,
    relax: Option<Intent>,
    dance: Option<Intent>,
    // A late dance already serves the overlapping eye break.
    last_dance_release: Option<u64>,
    observed_slots: std::collections::BTreeSet<u16>,
    previous_plan: Option<BreakSchedule>,
}

impl Scheduler {
    pub fn observe(&mut self, now: u64, clock: LocalClock, timetable: &Timetable) {
        let plan = &timetable.schedule;
        // An edit and an observation can share a clock tick.
        let edited = self.previous_plan.as_ref() != Some(plan);
        if edited {
            self.relax = self.relax.filter(|intent| plan.eye_minutes.contains(&intent.minute));
            self.dance = self.dance.filter(|intent| plan.dance_minutes.contains(&intent.minute));
        }
        if !plan.dance_enabled {
            self.dance = None;
            self.last_dance_release = None;
        }
        if !plan.eye_enabled { self.relax = None; }
        if now < self.high_water || clock.date < self.date {
            self.relax = None;
            self.dance = None;
            return;
        }
        if self.date != clock.date {
            self.date = clock.date;
            // An invitation waiting for a yellow light to clear may span midnight.
            for pending in [&mut self.dance, &mut self.relax] {
                *pending = pending.filter(|intent| matches!(intent.phase, SchedulePhase::WaitingUntil(_)));
                if let Some(intent) = pending { intent.overnight = true; }
            }
            self.last_dance_release = None;
            self.observed_slots.clear();
            // Initial sampling establishes the baseline even at a slot boundary.
            if self.high_water == 0 {
                self.high_water = now;
                self.previous_plan = Some(plan.clone());
                return;
            }
        }
        for (is_dance, enabled, minutes) in [
            (false, plan.eye_enabled, &plan.eye_minutes),
            (true, plan.dance_enabled, &plan.dance_minutes),
        ] {
            if !enabled { continue; }
            for &minute in minutes {
                if clock.minute < minute { break; }
                let age = u64::from(clock.minute - minute) * MINUTE + clock.millis_in_minute;
                let scheduled = now.saturating_sub(age);
                if scheduled <= self.high_water || self.observed_slots.contains(&minute) { continue; }
                if edited && scheduled <= timetable.changed_at {
                    let already_planned = self.previous_plan.as_ref().is_some_and(|old| if is_dance {
                        old.dance_enabled && old.dance_minutes.contains(&minute)
                    } else { old.eye_enabled && old.eye_minutes.contains(&minute) });
                    if !already_planned { continue; }
                }
                self.observed_slots.insert(minute);
                let window = if is_dance { DANCE_WINDOW_MS } else { BREAK_TRIGGER_DELIVERY_WINDOW_MS };
                if age > window { continue; }
                let intent = Some(Intent { scheduled, minute, dance: is_dance, overnight: false, phase: SchedulePhase::Due });
                if is_dance { self.dance = intent; } else { self.relax = intent; }
            }
        }
        self.high_water = now;
        if edited { self.previous_plan = Some(plan.clone()); }
    }

    pub fn already_showing(&mut self, mode: BreakMode) {
        // Leave the file slot free for the user's explicit snooze.
        match mode {
            BreakMode::Dance => self.dance = None,
            BreakMode::Relax => self.relax = None,
            BreakMode::Auto => {}
        }
    }

    pub fn has_pending(&self) -> bool { self.relax.is_some() || self.dance.is_some() }

    pub fn dance_admitted(&mut self, now: u64) { self.last_dance_release = Some(now); }

    pub fn publish(&mut self, dir: &std::path::Path, now: u64, dance_showing: bool,
                   read_activity: impl FnOnce() -> Option<ActivitySummary>) {
        if self.dance.is_none() && self.relax.is_none() { return; }
        let activity = read_activity();
        for mode in [BreakMode::Dance, BreakMode::Relax] {
            let pending = if mode == BreakMode::Dance { &mut self.dance } else { &mut self.relax };
            let Some(intent) = pending.as_mut() else { continue };
            let dance = mode == BreakMode::Dance;
            let evening = !dance && intent.minute >= 1260;
            let dance_enabled = self.previous_plan.as_ref().is_some_and(|plan| plan.dance_enabled);
            let dance_collision = !dance && (dance_showing
                || self.last_dance_release.is_some_and(|t| t.abs_diff(intent.scheduled) <= BREAK_TRIGGER_DELIVERY_WINDOW_MS)
                || (dance_enabled && super::dance_due(dir, now)));
            if dance_collision {
                *pending = None;
                continue;
            }
            if evening && !activity.is_some_and(|a| a.has_active_tool) {
                if !matches!(intent.phase, SchedulePhase::WaitingUntil(limit) if now < limit) {
                    *pending = None;
                }
                continue;
            }
            let created = match intent.release(now, activity) {
                Ok(Some(created)) => created,
                Ok(None) => continue,
                Err(()) => { *pending = None; continue; }
            };
            let path = super::break_slot_path(dir, mode);
            // A snooze has priority only over another scheduled reminder of its own mode.
            if super::has_pending_snooze(&path, mode, now) {
                *pending = None;
                continue;
            }
            // An occupied or quarantined slot belongs to the identity-aware reader.
            // Avoid writing a fresh temporary file on every retry.
            match std::fs::symlink_metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                _ => continue,
            }
            let body = serde_json::json!({"createdAtMs": created, "dateKey": self.date,
                "source": "ui-autostart", "mode": mode, "slotMinute": intent.minute});
            if super::write_break_trigger_noclobber_at(&path, &body.to_string()).is_ok() {
                if dance { self.last_dance_release = Some(now); }
                *pending = None;
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(any(windows, target_os = "macos"))]
    fn local_clock_drives_custom_exercise_and_validates_its_original_slot_after_wake() {
        let now = crate::current_time_ms();
        let clock = LocalClock::at(now).unwrap();
        assert!(clock.minute < 1440 && clock.millis_in_minute < MINUTE);
        assert_eq!(clock.millis_in_minute, now % MINUTE);
        let slot = now - clock.millis_in_minute;
        let plan = Timetable { schedule: BreakSchedule {
            dance_enabled: true, dance_minutes: vec![clock.minute], eye_enabled: false,
            eye_minutes: vec![(clock.minute + 1) % 1440],
        }, changed_at: 0 };
        let dir = directory("native-clock");
        let mut s = Scheduler::default();
        s.observe(slot - 1, LocalClock::at(slot - 1).unwrap(), &plan);
        s.observe(now, clock, &plan);
        s.publish(&dir, now, false, green);
        let path = crate::breaks::break_slot_path(&dir, BreakMode::Dance);
        let trigger: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(trigger["createdAtMs"], slot);
        assert_eq!(crate::breaks::classify_break_trigger_timing(&trigger, slot + DANCE_WINDOW_MS),
            crate::breaks::BreakTriggerTiming::Deliver);
        assert_eq!(crate::breaks::classify_break_trigger_timing(&trigger, slot + DANCE_WINDOW_MS + 1),
            crate::breaks::BreakTriggerTiming::Drop);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn tick(s: &mut Scheduler, minute: u16, enabled: bool) {
        s.observe(86_400_000 + u64::from(minute) * 60_000, LocalClock {
            date: "2026-11-25".into(), minute, millis_in_minute: 0,
        }, &Timetable { schedule: BreakSchedule { eye_enabled: true, dance_enabled: enabled, ..Default::default() }, changed_at: 0 });
    }

    fn directory(case: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("cl-break-{case}-{}-{}", std::process::id(), crate::current_time_ms()));
        std::fs::create_dir(&path).unwrap();
        path
    }

    fn green() -> Option<ActivitySummary> {
        Some(ActivitySummary { all_green_running: true, has_active_tool: true, has_pending_attention: false })
    }

    fn yellow() -> Option<ActivitySummary> {
        Some(ActivitySummary { all_green_running: false, has_active_tool: true, has_pending_attention: true })
    }

    #[test]
    fn edited_times_are_live_and_mode_does_not_depend_on_the_hour() {
        let mut s = Scheduler::default();
        let mut plan = Timetable { schedule: BreakSchedule {
            eye_minutes: vec![505, 1200], dance_minutes: vec![510, 600], dance_enabled: true, eye_enabled: true,
        }, changed_at: 0 };
        let tick = |s: &mut Scheduler, minute: u16, plan: &Timetable| {
            s.observe(86_400_000 + u64::from(minute)*MINUTE, LocalClock {
                date: "2026-11-25".into(), minute, millis_in_minute: 0,
            }, plan);
        };
        tick(&mut s, 500, &plan);
        tick(&mut s, 505, &plan);
        assert_eq!(s.relax.take().unwrap().minute, 505);
        tick(&mut s, 510, &plan);
        assert_eq!(s.dance.take().unwrap().minute, 510);
        tick(&mut s, 600, &plan);
        assert_eq!(s.dance.as_ref().unwrap().minute, 600);
        plan.update(BreakSchedule { dance_minutes: vec![590, 610], ..plan.schedule.clone() }, s.high_water+1);
        tick(&mut s, 602, &plan);
        assert!(!s.has_pending());
        tick(&mut s, 610, &plan);
        assert_eq!(s.dance.take().unwrap().minute, 610);
        tick(&mut s, 1200, &plan);
        assert_eq!(s.relax.take().unwrap().minute, 1200);
        assert!(!s.has_pending());
    }

    #[test]
    fn edit_at_last_tick_cancels_the_pending_slot() {
        let mut s = Scheduler::default();
        tick(&mut s, 629, false);
        tick(&mut s, 630, false);
        assert!(s.has_pending());
        let plan = Timetable {
            schedule: BreakSchedule { eye_enabled: true, eye_minutes: vec![631], ..Default::default() },
            changed_at: s.high_water,
        };
        let sample = |minute| LocalClock { date: "2026-11-25".into(), minute, millis_in_minute: 0 };
        s.observe(s.high_water, sample(630), &plan);
        assert!(!s.has_pending());
        s.observe(s.high_water + MINUTE, sample(631), &plan);
        assert_eq!(s.relax.unwrap().minute, 631);
    }

    #[test]
    fn default_schedule_starts_silent_for_fresh_installs() {
        let plan = Timetable { schedule: BreakSchedule::default(), changed_at: 0 };
        assert!(!plan.schedule.eye_enabled && !plan.schedule.dance_enabled);
        assert!(!plan.allows(BreakMode::Relax));
        assert!(!plan.allows(BreakMode::Dance));
        assert!(!plan.allows(BreakMode::Auto));
    }

    #[test]
    fn disabling_both_schedules_rejects_pending_automatic_reminders() {
        let plan = Timetable { schedule: BreakSchedule {
            eye_enabled: false, dance_enabled: false, ..Default::default()
        }, changed_at: 0 };
        assert!(!plan.allows(BreakMode::Auto));
    }

    #[test]
    fn edits_preserve_other_due_times_and_an_open_visit_keeps_its_snooze_slot() {
        let mut plan = Timetable { schedule: BreakSchedule { eye_enabled: true, ..Default::default() }, changed_at: 0 };
        let mut s = Scheduler::default();
        tick(&mut s, 629, false);
        let now = s.high_water + MINUTE;
        plan.update(BreakSchedule { dance_minutes: vec![700], ..plan.schedule.clone() }, now+1000);
        s.observe(now+3000, LocalClock { date:"2026-11-25".into(), minute:630, millis_in_minute:3000 }, &plan);
        assert!(s.relax.is_some());
        s.already_showing(BreakMode::Relax);
        assert!(!s.has_pending());
    }

    #[test]
    fn yellow_wait_at_midnight_releases_once_with_the_new_date() {
        let dir = directory("midnight");
        let plan = Timetable { schedule: BreakSchedule { dance_enabled:true, dance_minutes:vec![1439], ..Default::default() }, changed_at:0 };
        let mut s = Scheduler::default();
        for minute in [1438,1439,1441] {
            let now = 86_400_000 + u64::from(minute)*MINUTE;
            let date = if minute < 1440 { "2026-11-25" } else { "2026-11-26" };
            s.observe(now, LocalClock {date:date.into(),minute:minute%1440,millis_in_minute:0}, &plan);
            s.publish(&dir, now, false, || if minute < 1440 { yellow() } else { green() });
        }
        let path = crate::breaks::break_slot_path(&dir,BreakMode::Dance);
        let value: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(value["dateKey"],"2026-11-26");
        assert_eq!(value["createdAtMs"],s.high_water);
        assert_eq!(crate::breaks::classify_break_trigger_timing(&value,s.high_water), crate::breaks::BreakTriggerTiming::Deliver);
        assert!(!s.has_pending());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn precise_slots_cold_start_rollback_revocation_and_wake_deadlines() {
        let mut s = Scheduler::default();
        let mut slots = Vec::new();
        for minute in 0..1440 {
            tick(&mut s, minute, true);
            if s.dance.take().is_some() || s.relax.take().is_some() { slots.push(minute); }
        }
        assert_eq!(slots, [630, 690, 870, 930, 990, 1050, 1110, 1200, 1260, 1320]);
        for (before, wake, expected) in [(1199, 1203, true), (1198, 1260, true), (1199, 1261, false)] {
            let mut s = Scheduler::default();
            tick(&mut s, before, true);
            tick(&mut s, wake, true);
            assert_eq!(s.dance.is_some(), expected);
            tick(&mut s, wake, false);
            assert!(s.dance.is_none());
            tick(&mut s, 1199, true);
            tick(&mut s, wake, true);
            assert!(s.dance.is_none());
        }
        let mut cold = Scheduler::default();
        tick(&mut cold, 1200, true); tick(&mut cold, 1203, true);
        assert!(cold.dance.is_none());
        let mut day = Scheduler::default();
        tick(&mut day, 629, true); tick(&mut day, 633, true);
        assert!(day.relax.is_none());
    }

    #[test]
    fn skips_expired_reminders_while_attention_is_still_needed() {
        let dir = directory("pending-attention");
        let mut s = Scheduler::default();
        tick(&mut s, 629, true);
        for minute in [630, 645, 646] {
            tick(&mut s, minute, true);
            s.publish(&dir, s.high_water, false, if minute == 646 { green } else { yellow });
        }
        assert!(!s.has_pending());
        assert!(!crate::breaks::break_slot_path(&dir, BreakMode::Relax).exists());
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn waiting_releases_once_on_green_but_not_idle_or_outage() {
        for (name, interim) in [("idle", Some(ActivitySummary::default())), ("offline", None)] {
            let dir = directory(name);
            let path = crate::breaks::break_slot_path(&dir, BreakMode::Relax);
            let mut s = Scheduler::default();
            tick(&mut s, 629, true); tick(&mut s, 630, true);
            s.publish(&dir, s.high_water, false, yellow);
            tick(&mut s, 632, true);
            s.publish(&dir, s.high_water, false, || interim);
            assert!(!path.exists());
            tick(&mut s, 635, true);
            s.publish(&dir, s.high_water, false, green);
            let value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(crate::breaks::classify_break_trigger_timing(&value, s.high_water), crate::breaks::BreakTriggerTiming::Deliver);
            std::fs::remove_file(path).unwrap();
            s.publish(&dir, s.high_water, false, || panic!("already served"));
            std::fs::remove_dir(dir).unwrap();
        }
    }

    #[test]
    fn evening_requires_activity_and_a_late_dance_serves_the_21_hour_slot() {
        for (name, activity, visible, expected) in [
            ("offline21", None, false, false), ("idle21", Some(ActivitySummary::default()), false, false),
            ("running21", green(), false, true), ("dance21", green(), true, false),
        ] {
            let dir = directory(name);
            let mut s = Scheduler::default();
            tick(&mut s, 1259, true); tick(&mut s, 1260, true);
            s.publish(&dir, s.high_water, visible, || activity);
            assert_eq!(crate::breaks::break_slot_path(&dir, BreakMode::Relax).exists(), expected);
            std::fs::remove_dir_all(dir).unwrap();
        }
        let dir = directory("collision");
        let mut s = Scheduler::default();
        tick(&mut s, 1199, true); tick(&mut s, 1260, true);
        s.publish(&dir, s.high_water, false, green);
        assert!(crate::breaks::break_slot_path(&dir, BreakMode::Dance).exists());
        assert!(!crate::breaks::break_slot_path(&dir, BreakMode::Relax).exists());
        tick(&mut s, 1320, true);
        s.publish(&dir, s.high_water, false, green);
        assert!(crate::breaks::break_slot_path(&dir, BreakMode::Relax).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_daytime_slot_respects_its_own_snooze_and_preserves_a_dance_snooze() {
        for (name, mode) in [("relax-snooze", BreakMode::Relax), ("dance-snooze", BreakMode::Dance)] {
            let dir = directory(name);
            let mut s = Scheduler::default();
            tick(&mut s, 629, true);
            let path = crate::breaks::break_slot_path(&dir, mode);
            let body = serde_json::json!({"source":"ui-delay","mode":mode,"createdAtMs":s.high_water,
                "deferUntilMs":s.high_water + 15 * MINUTE}).to_string();
            crate::breaks::write_break_trigger_noclobber_at(&path, &body).unwrap();
            tick(&mut s, 630, true);
            s.publish(&dir, s.high_water, false, green);
            assert_eq!(std::fs::read_to_string(&path).unwrap(), body);
            assert_eq!(std::fs::read_dir(&dir).unwrap().count(), if mode == BreakMode::Dance { 2 } else { 1 });
            assert!(!s.has_pending());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn hidden_window_and_existing_relax_snooze_allow_exactly_one_dance_claim() {
        let dir = directory("dual-intent");
        let relax = crate::breaks::break_slot_path(&dir, BreakMode::Relax);
        let dance = crate::breaks::break_slot_path(&dir, BreakMode::Dance);
        let mut s = Scheduler::default();
        let mut state = crate::IslandState::default();
        state.hide_main();
        tick(&mut s, 1199, true);
        let snooze = serde_json::json!({"source":"ui-delay","mode":"relax","createdAtMs":s.high_water,"deferUntilMs":s.high_water+5*MINUTE}).to_string();
        crate::breaks::write_break_trigger_noclobber_at(&relax, &snooze).unwrap();
        tick(&mut s, 1203, true);
        s.publish(&dir, s.high_water, false, green);
        let value = serde_json::from_str(&std::fs::read_to_string(&dance).unwrap()).unwrap();
        let identity = crate::breaks::break_trigger_path_identity(&dance).unwrap();
        let claim = crate::breaks::claim_break_trigger_for_delivery(&dance, &identity, &value, &mut None).unwrap();
        assert_eq!(claim.mode, BreakMode::Dance);
        assert!(state.manually_hidden);
        assert!(crate::breaks::claim_break_trigger_for_delivery(&dance, &identity, &value, &mut None).is_none());
        assert_eq!(std::fs::read_to_string(relax).unwrap(), snooze);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn disabled_dance_snooze_or_prior_release_does_not_swallow_an_enabled_eye_break() {
        let dir = directory("disabled-dance-no-collision");
        let dance = crate::breaks::break_slot_path(&dir, BreakMode::Dance);
        let relax = crate::breaks::break_slot_path(&dir, BreakMode::Relax);
        let mut s = Scheduler::default();
        // Start with dance enabled at 10:29 -> publishes dance and sets last_dance_release.
        let base = 1_700_000_000_000u64;
        let enabled_plan = Timetable {
            schedule: BreakSchedule {
                eye_enabled: true,
                eye_minutes: vec![630],
                dance_enabled: true,
                dance_minutes: vec![629],
            },
            changed_at: 0,
        };
        s.observe(base, LocalClock { date: "2026-12-14".into(), minute: 628, millis_in_minute: 0 }, &enabled_plan);
        s.observe(base + MINUTE, LocalClock { date: "2026-12-14".into(), minute: 629, millis_in_minute: 0 }, &enabled_plan);
        s.publish(&dir, base + MINUTE, false, green);
        assert!(dance.exists());
        // User disables dance before 10:30 eye break; stale dance file & last_dance_release must not drop eye break.
        let disabled_plan = Timetable {
            schedule: BreakSchedule { dance_enabled: false, ..enabled_plan.schedule },
            changed_at: base + MINUTE + 1,
        };
        s.observe(base + 2 * MINUTE, LocalClock { date: "2026-12-14".into(), minute: 630, millis_in_minute: 0 }, &disabled_plan);
        s.publish(&dir, base + 2 * MINUTE, false, green);
        assert!(relax.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
