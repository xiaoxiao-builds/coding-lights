use time::{Date, Month, OffsetDateTime, PrimitiveDateTime, Time, UtcOffset};

/// Parse a strict ISO-8601 timestamp matching JS `parseStrictIsoComponents` and return
/// `(utc_ms, normalized_nano_iso)` where `normalized_nano_iso` is fixed-width lexicographically
/// ordered `YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ`.
pub fn parse_strict_iso(input: &str) -> Option<(i64, String)> {
    let trimmed = input.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 19 || bytes.len() > 128 {
        return None;
    }
    if bytes[4] != b'-' || bytes[7] != b'-' || !(bytes[10] == b'T' || bytes[10] == b't' || bytes[10] == b' ')
        || bytes[13] != b':' || bytes[16] != b':'
    {
        return None;
    }
    let year: i32 = trimmed.get(0..4)?.parse().ok()?;
    let month_u8: u8 = trimmed.get(5..7)?.parse().ok()?;
    let day: u8 = trimmed.get(8..10)?.parse().ok()?;
    let hour: u8 = trimmed.get(11..13)?.parse().ok()?;
    let minute: u8 = trimmed.get(14..16)?.parse().ok()?;
    let second: u8 = trimmed.get(17..19)?.parse().ok()?;
    let month = Month::try_from(month_u8).ok()?;
    let date = Date::from_calendar_date(year, month, day).ok()?;
    let mut pos = 19;
    let mut nanos: u32 = 0;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        let digits = pos - start;
        if digits == 0 || digits > 9 {
            return None;
        }
        let mut frac = trimmed[start..pos].to_owned();
        while frac.len() < 9 {
            frac.push('0');
        }
        nanos = frac.parse().ok()?;
    }
    let offset = if pos == bytes.len()
        || (pos + 1 == bytes.len() && (bytes[pos] == b'Z' || bytes[pos] == b'z'))
    {
        UtcOffset::UTC
    } else {
        let sign = match bytes[pos] {
            b'+' => 1i8,
            b'-' => -1i8,
            _ => return None,
        };
        let tz = &trimmed[pos + 1..];
        let (oh, om) = if tz.len() == 4 && tz.bytes().all(|b| b.is_ascii_digit()) {
            (tz[0..2].parse::<i8>().ok()?, tz[2..4].parse::<i8>().ok()?)
        } else if tz.len() == 5 && tz.as_bytes()[2] == b':' {
            (tz[0..2].parse::<i8>().ok()?, tz[3..5].parse::<i8>().ok()?)
        } else {
            return None;
        };
        if !(0..=23).contains(&oh) || !(0..=59).contains(&om) {
            return None;
        }
        UtcOffset::from_hms(sign * oh, sign * om, 0).ok()?
    };
    let time = Time::from_hms_nano(hour, minute, second, nanos).ok()?;
    let dt = PrimitiveDateTime::new(date, time).assume_offset(offset).to_offset(UtcOffset::UTC);
    let unix_nanos = dt.unix_timestamp_nanos();
    let utc_ms = i64::try_from(unix_nanos.div_euclid(1_000_000)).ok()?;
    let norm = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:09}Z",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.nanosecond()
    );
    Some((utc_ms, norm))
}

pub fn normalize_nano_iso(input: Option<&str>) -> Option<String> {
    parse_strict_iso(input?).map(|(_, norm)| norm)
}

pub fn parse_timestamp_ms(input: Option<&str>) -> i64 {
    input.and_then(parse_strict_iso).map_or(0, |(ms, _)| ms)
}

pub fn max_ts_ref<'a>(a: Option<&'a str>, b: Option<&'a str>) -> Option<&'a str> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if y > x { y } else { x }),
        (None, Some(y)) => Some(y),
        (Some(x), None) => Some(x),
        (None, None) => None,
    }
}

pub fn max_ts_opt(a: Option<&str>, b: Option<&str>) -> Option<String> {
    max_ts_ref(a, b).map(str::to_owned)
}

pub fn has_explicit_tz_suffix(input: &str) -> bool {
    let trimmed = input.trim();
    let bytes = trimmed.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if bytes[bytes.len() - 1] == b'Z' || bytes[bytes.len() - 1] == b'z' {
        return true;
    }
    if bytes.len() >= 5 {
        let tail5 = &bytes[bytes.len() - 5..];
        if (tail5[0] == b'+' || tail5[0] == b'-') && tail5[1..].iter().all(u8::is_ascii_digit) {
            return true;
        }
    }
    if bytes.len() >= 6 {
        let tail6 = &bytes[bytes.len() - 6..];
        if (tail6[0] == b'+' || tail6[0] == b'-')
            && tail6[1..3].iter().all(u8::is_ascii_digit)
            && tail6[3] == b':'
            && tail6[4..6].iter().all(u8::is_ascii_digit)
        {
            return true;
        }
    }
    false
}

pub fn format_iso_ms(ms: i64) -> String {
    let nanos = i128::from(ms) * 1_000_000;
    let dt = OffsetDateTime::from_unix_timestamp_nanos(nanos).unwrap_or(OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        dt.year(),
        u8::from(dt.month()),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
        dt.millisecond()
    )
}
