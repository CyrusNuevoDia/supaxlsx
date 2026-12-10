pub fn is_builtin_date_num_fmt_id(id: u16) -> bool {
    matches!(
        id,
        14..=22 | 27..=36 | 45..=47 | 50..=58 | 71..=81
    )
}

pub fn is_date_format_code(fmt: &str) -> bool {
    if fmt.is_empty() {
        return false;
    }
    let bytes = fmt.as_bytes();
    let len = bytes.len();
    let mut in_quotes = false;
    let mut i = 0;

    while i < len {
        let ch = bytes[i];
        if in_quotes {
            if ch == b'"' {
                in_quotes = false;
            }
            i += 1;
            continue;
        }
        if ch == b'"' {
            in_quotes = true;
            i += 1;
            continue;
        }
        if ch == b'\\' || ch == b'_' || ch == b'*' {
            i += 2;
            continue;
        }
        if ch == b';' {
            i += 1;
            continue;
        }
        if ch == b'[' {
            if let Some(rel_close) = bytes[i + 1..].iter().position(|&b| b == b']') {
                let inner = &fmt[i + 1..i + 1 + rel_close];
                if inner.eq_ignore_ascii_case("h")
                    || inner.eq_ignore_ascii_case("hh")
                    || inner.eq_ignore_ascii_case("m")
                    || inner.eq_ignore_ascii_case("mm")
                    || inner.eq_ignore_ascii_case("s")
                    || inner.eq_ignore_ascii_case("ss")
                {
                    return true;
                }
                i = i + 1 + rel_close + 1;
                continue;
            }
            break;
        }
        let low = ch.to_ascii_lowercase();
        if low == b'y' {
            let is_yy = i + 1 < len && bytes[i + 1].eq_ignore_ascii_case(&b'y');
            let preceded_by_non_date_alpha = i > 0
                && bytes[i - 1].is_ascii_alphabetic()
                && !matches!(
                    bytes[i - 1].to_ascii_lowercase(),
                    b'y' | b'd' | b'h' | b's' | b'm'
                );
            if is_yy || !preceded_by_non_date_alpha {
                return true;
            }
        } else if matches!(low, b'd' | b'h' | b's' | b'm') {
            return true;
        }
        if low == b'a' && i + 3 <= len {
            let rest = &fmt[i..];
            if rest.len() >= 5 && rest[..5].eq_ignore_ascii_case("am/pm") {
                return true;
            }
            if rest[..3].eq_ignore_ascii_case("a/p") {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Convert days since 1970-01-01 (Howard Hinnant's civil calendar algorithm) to (year, month, day).
#[inline]
pub fn civil_from_days(z: i64) -> (i32, u8, u8) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m as u8, d as u8)
}

#[inline]
pub fn days_from_civil(y: i32, m: u8, d: u8) -> i64 {
    let y = (y as i64) - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m64 = m as u64;
    let d64 = d as u64;
    let doy = (153 * (if m64 > 2 { m64 - 3 } else { m64 + 9 }) + 2) / 5 + d64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DateParts {
    pub year: i32,
    pub month: u8,
    pub day: u8,
    pub hour: u8,
    pub minute: u8,
    pub second: u8,
    pub microsecond: u32,
}

const UNIX_DAYS_1899_12_30: i64 = -25_569; // Date(1899-12-30)
const UNIX_DAYS_1899_12_31: i64 = -25_568; // Date(1899-12-31)
const UNIX_DAYS_1904_01_01: i64 = -24_107; // Date(1904-01-01)

pub fn try_serial_to_date_parts(serial: f64, date1904: bool) -> Option<DateParts> {
    if !serial.is_finite() || serial.abs() > 1e9 {
        return None;
    }
    let whole_days = serial.trunc() as i64;
    let frac = serial - (whole_days as f64);
    let total_us = (frac * 86_400_000_000.0).round() as i64;
    let (extra_day, us_in_day) = if total_us >= 86_400_000_000 {
        (1i64, total_us - 86_400_000_000)
    } else if total_us < 0 {
        (-1i64, total_us + 86_400_000_000)
    } else {
        (0i64, total_us)
    };

    let unix_days = if date1904 {
        UNIX_DAYS_1904_01_01 + whole_days + extra_day
    } else if whole_days == 60 {
        // Lotus 1-2-3 non-existent 1900-02-29 quirk -> 1900-02-28
        days_from_civil(1900, 2, 28) + extra_day
    } else if whole_days < 60 {
        UNIX_DAYS_1899_12_31 + whole_days + extra_day
    } else {
        UNIX_DAYS_1899_12_30 + whole_days + extra_day
    };

    let (year, month, day) = civil_from_days(unix_days);
    let total_secs = (us_in_day / 1_000_000) as u32;
    let microsecond = (us_in_day % 1_000_000) as u32;
    let hour = (total_secs / 3600) as u8;
    let minute = ((total_secs % 3600) / 60) as u8;
    let second = (total_secs % 60) as u8;

    Some(DateParts {
        year,
        month,
        day,
        hour,
        minute,
        second,
        microsecond,
    })
}

pub fn serial_to_date_parts(serial: f64, date1904: bool) -> DateParts {
    try_serial_to_date_parts(serial, date1904).unwrap_or(DateParts {
        year: 1970,
        month: 1,
        day: 1,
        hour: 0,
        minute: 0,
        second: 0,
        microsecond: 0,
    })
}

pub fn try_serial_to_iso(serial: f64, date1904: bool) -> Option<String> {
    if !serial.is_finite() || serial.abs() > 1e9 {
        return None;
    }
    let whole_days = serial.trunc() as i64;
    let frac = serial - (whole_days as f64);
    let total_ms = (frac * 86_400_000.0).round() as i64;
    let (extra_day, ms_in_day) = if total_ms >= 86_400_000 {
        (1i64, total_ms - 86_400_000)
    } else if total_ms < 0 {
        (-1i64, total_ms + 86_400_000)
    } else {
        (0i64, total_ms)
    };

    let unix_days = if date1904 {
        UNIX_DAYS_1904_01_01 + whole_days + extra_day
    } else if whole_days == 60 {
        days_from_civil(1900, 2, 28) + extra_day
    } else if whole_days < 60 {
        UNIX_DAYS_1899_12_31 + whole_days + extra_day
    } else {
        UNIX_DAYS_1899_12_30 + whole_days + extra_day
    };

    let (year, month, day) = civil_from_days(unix_days);
    if !(0..=9999).contains(&year) {
        return None;
    }
    let total_secs = (ms_in_day / 1000) as u32;
    let millis = (ms_in_day % 1000) as u32;
    let hour = (total_secs / 3600) as u8;
    let minute = ((total_secs % 3600) / 60) as u8;
    let second = (total_secs % 60) as u8;
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

fn days_in_month_cal(y: i32, m: u8) -> u8 {
    let next_unix = if m == 12 {
        days_from_civil(y + 1, 1, 1)
    } else {
        days_from_civil(y, m + 1, 1)
    };
    civil_from_days(next_unix - 1).2
}

pub fn parse_iso_to_date_parts(raw: &str) -> Option<DateParts> {
    let s = raw.trim();
    if s.len() < 10 {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let year = s[0..4].parse::<i32>().ok()?;
    let month = s[5..7].parse::<u8>().ok()?;
    let day = s[8..10].parse::<u8>().ok()?;
    if !(1..=9999).contains(&year) || !(1..=12).contains(&month) {
        return None;
    }
    if day < 1 || day > days_in_month_cal(year, month) {
        return None;
    }
    if s.len() == 10 {
        return Some(DateParts {
            year,
            month,
            day,
            hour: 0,
            minute: 0,
            second: 0,
            microsecond: 0,
        });
    }
    if b[10] != b'T' && b[10] != b't' && b[10] != b' ' {
        return None;
    }
    let rest = &s[11..];
    if rest.len() < 5 || rest.as_bytes()[2] != b':' {
        return None;
    }
    let hour = rest[0..2].parse::<u8>().ok()?;
    let minute = rest[3..5].parse::<u8>().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    let mut idx = 5usize;
    let mut second = 0u8;
    let mut microsecond = 0u32;
    let rb = rest.as_bytes();
    if idx < rb.len() && rb[idx] == b':' {
        if idx + 3 > rb.len() {
            return None;
        }
        second = rest[idx + 1..idx + 3].parse::<u8>().ok()?;
        if second > 59 {
            return None;
        }
        idx += 3;
        if idx < rb.len() && rb[idx] == b'.' {
            idx += 1;
            let f_start = idx;
            while idx < rb.len() && rb[idx].is_ascii_digit() {
                idx += 1;
            }
            if idx == f_start {
                return None;
            }
            let frac_str = &rest[f_start..idx];
            let mut us = 0u32;
            let mut scale = 100_000u32;
            for &fb in frac_str.as_bytes().iter().take(6) {
                us += u32::from(fb - b'0') * scale;
                scale /= 10;
            }
            microsecond = us;
        }
    }
    let tz = rest[idx..].trim();
    let tz_offset_secs: i64 = if tz.is_empty() || tz.eq_ignore_ascii_case("Z") {
        0
    } else if (tz.starts_with('+') || tz.starts_with('-')) && tz.len() >= 5 {
        let sign = if tz.starts_with('-') { -1i64 } else { 1i64 };
        let tzh = tz[1..3].parse::<i64>().ok()?;
        let tzm = if tz.as_bytes()[3] == b':' {
            tz.get(4..6)?.parse::<i64>().ok()?
        } else {
            tz.get(3..5)?.parse::<i64>().ok()?
        };
        if tzh > 23
            || tzm > 59
            || (tz.as_bytes()[3] == b':' && tz.len() != 6)
            || (tz.as_bytes()[3] != b':' && tz.len() != 5)
        {
            return None;
        }
        sign * (tzh * 3600 + tzm * 60)
    } else {
        return None;
    };

    if tz_offset_secs == 0 {
        return Some(DateParts {
            year,
            month,
            day,
            hour,
            minute,
            second,
            microsecond,
        });
    }

    let base_days = days_from_civil(year, month, day);
    let secs_of_day = i64::from(hour) * 3600 + i64::from(minute) * 60 + i64::from(second);
    let utc_secs = secs_of_day - tz_offset_secs;
    let day_shift = utc_secs.div_euclid(86_400);
    let norm_secs = utc_secs.rem_euclid(86_400) as u32;
    let (uy, um, ud) = civil_from_days(base_days + day_shift);
    if !(1..=9999).contains(&uy) {
        return None;
    }
    Some(DateParts {
        year: uy,
        month: um,
        day: ud,
        hour: (norm_secs / 3600) as u8,
        minute: ((norm_secs % 3600) / 60) as u8,
        second: (norm_secs % 60) as u8,
        microsecond,
    })
}

pub fn date_parts_to_serial(p: DateParts, date1904: bool) -> f64 {
    let unix_days = days_from_civil(p.year, p.month, p.day);
    let frac = ((p.hour as f64) * 3600.0
        + (p.minute as f64) * 60.0
        + (p.second as f64)
        + (p.microsecond as f64) / 1_000_000.0)
        / 86_400.0;

    if date1904 {
        return ((unix_days - UNIX_DAYS_1904_01_01) as f64) + frac;
    }
    let pre60 = unix_days - UNIX_DAYS_1899_12_31;
    if pre60 < 60 {
        (pre60 as f64) + frac
    } else {
        ((unix_days - UNIX_DAYS_1899_12_30) as f64) + frac
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serial_date_roundtrip() {
        let p1 = serial_to_date_parts(1.0, false);
        assert_eq!((p1.year, p1.month, p1.day), (1900, 1, 1));
        let p59 = serial_to_date_parts(59.0, false);
        assert_eq!((p59.year, p59.month, p59.day), (1900, 2, 28));
        let p60 = serial_to_date_parts(60.0, false);
        assert_eq!((p60.year, p60.month, p60.day), (1900, 2, 28));
        let p61 = serial_to_date_parts(61.0, false);
        assert_eq!((p61.year, p61.month, p61.day), (1900, 3, 1));
        let p_unix = serial_to_date_parts(25_569.0, false);
        assert_eq!((p_unix.year, p_unix.month, p_unix.day), (1970, 1, 1));
        let p2025 = serial_to_date_parts(45_658.0, false);
        assert_eq!((p2025.year, p2025.month, p2025.day), (2025, 1, 1));
        assert!((date_parts_to_serial(p2025, false) - 45_658.0).abs() < 1e-9);
        let p1904 = serial_to_date_parts(0.0, true);
        assert_eq!((p1904.year, p1904.month, p1904.day), (1904, 1, 1));
    }
}
