use std::time::{SystemTime, UNIX_EPOCH};

use super::functions::{
    EvalHost, coerce_to_bool, coerce_to_number, days_in_month, eval_num_arg, eval_num_arg_opt,
    eval_str_arg, num_val, parse_holiday_set, serial_to_ymd,
};
use super::types::{Ast, FormulaError, FormulaScalar, FormulaValue};
use crate::core::dates::{civil_from_days, days_from_civil, serial_to_date_parts};

#[inline]
fn is_leap_year(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days360_calc(s: f64, e: f64, european: bool, date1904: bool) -> i64 {
    let (y1, m1, mut d1) = serial_to_ymd(s.floor(), date1904);
    let (y2, m2, mut d2) = serial_to_ymd(e.floor(), date1904);
    if european {
        if d1 == 31 {
            d1 = 30;
        }
        if d2 == 31 {
            d2 = 30;
        }
    } else {
        let feb1 = m1 == 2 && d1 == days_in_month(y1, 2);
        let feb2 = m2 == 2 && d2 == days_in_month(y2, 2);
        let orig_d1_ge_30 = d1 >= 30;
        if feb1 {
            if feb2 {
                d2 = 30;
            }
            d1 = 30;
        }
        if d1 == 31 {
            d1 = 30;
        }
        if d2 == 31 && orig_d1_ge_30 {
            d2 = 30;
        }
    }
    (y2 as i64 - y1 as i64) * 360 + (m2 as i64 - m1 as i64) * 30 + (d2 as i64 - d1 as i64)
}

fn has_feb29_between(y1: i32, m1: u8, d1: u8, y2: i32, m2: u8, d2: u8) -> bool {
    if y1 == y2 {
        if !is_leap_year(y1) {
            return false;
        }
        let s_ok = m1 < 2 || (m1 == 2 && d1 <= 29);
        let e_ok = m2 > 2 || (m2 == 2 && d2 >= 29);
        return s_ok && e_ok;
    }
    if is_leap_year(y1) && (m1 < 2 || (m1 == 2 && d1 <= 29)) {
        return true;
    }
    if is_leap_year(y2) && (m2 > 2 || (m2 == 2 && d2 >= 29)) {
        return true;
    }
    false
}

fn yearfrac_calc(s_raw: f64, e_raw: f64, basis: i32, date1904: bool) -> Result<f64, FormulaError> {
    if !(0..=4).contains(&basis) {
        return Err(FormulaError::Num);
    }
    let s = s_raw.floor();
    let e = e_raw.floor();
    let (s, e) = if s <= e { (s, e) } else { (e, s) };
    if (e - s).abs() < 1e-12 {
        return Ok(0.0);
    }
    match basis {
        0 => Ok(days360_calc(s, e, false, date1904) as f64 / 360.0),
        2 => Ok((e - s) / 360.0),
        3 => Ok((e - s) / 365.0),
        4 => Ok(days360_calc(s, e, true, date1904) as f64 / 360.0),
        1 => {
            let actual = e - s;
            let (y1, m1, d1) = serial_to_ymd(s, date1904);
            let (y2, m2, d2) = serial_to_ymd(e, date1904);
            let denom = if y1 == y2 {
                if is_leap_year(y1) { 366.0 } else { 365.0 }
            } else if y2 == y1 + 1 && (m2 < m1 || (m2 == m1 && d2 <= d1)) {
                if has_feb29_between(y1, m1, d1, y2, m2, d2) {
                    366.0
                } else {
                    365.0
                }
            } else {
                let mut total_days = 0.0;
                for y in y1..=y2 {
                    total_days += if is_leap_year(y) { 366.0 } else { 365.0 };
                }
                total_days / ((y2 - y1 + 1) as f64)
            };
            Ok(actual / denom)
        }
        _ => Err(FormulaError::Num),
    }
}

fn isoweeknum_calc(serial: f64, date1904: bool) -> Result<i64, FormulaError> {
    if serial < 0.0 {
        return Err(FormulaError::Num);
    }
    let dp = serial_to_date_parts(serial.floor(), date1904);
    let unix = days_from_civil(dp.year, dp.month, dp.day);
    // 1970-01-01 was Thursday (mon-based dow = 3)
    let mon_dow = (unix + 3).rem_euclid(7);
    let thu_days = unix + (3 - mon_dow);
    let (iso_year, _, _) = civil_from_days(thu_days);
    let jan1 = days_from_civil(iso_year, 1, 1);
    Ok(((thu_days - jan1) / 7) + 1)
}

fn weeknum_calc(serial: f64, return_type: i32, date1904: bool) -> Result<i64, FormulaError> {
    if serial < 0.0 {
        return Err(FormulaError::Num);
    }
    if return_type == 21 {
        return isoweeknum_calc(serial, date1904);
    }
    let week_start: i64 = match return_type {
        1 | 17 => 0,
        2 | 11 => 1,
        12 => 2,
        13 => 3,
        14 => 4,
        15 => 5,
        16 => 6,
        _ => return Err(FormulaError::Num),
    };
    let dp = serial_to_date_parts(serial.floor(), date1904);
    let jan1 = days_from_civil(dp.year, 1, 1);
    let cur = days_from_civil(dp.year, dp.month, dp.day);
    // 0=Sun..6=Sat
    let jan1_dow = (jan1 + 4).rem_euclid(7);
    let offset = (jan1_dow - week_start).rem_euclid(7);
    Ok(((cur - jan1 + offset) / 7) + 1)
}

fn parse_weekend_mask(
    host: &mut dyn EvalHost,
    arg: Option<&Ast>,
) -> Result<[bool; 7], FormulaError> {
    // Indexed 0=Mon .. 6=Sun
    let default_mask = [false, false, false, false, false, true, true];
    let Some(a) = arg else {
        return Ok(default_mask);
    };
    if matches!(a, Ast::Lit(FormulaScalar::Empty)) {
        return Ok(default_mask);
    }
    let val = host.eval_expr(a).into_scalar();
    match val {
        FormulaScalar::Error(e) => Err(e),
        FormulaScalar::Empty => Ok(default_mask),
        FormulaScalar::Str(s) => {
            if s.len() != 7 {
                return Err(FormulaError::Value);
            }
            let mut mask = [false; 7];
            for (i, b) in s.bytes().enumerate() {
                match b {
                    b'0' => mask[i] = false,
                    b'1' => mask[i] = true,
                    _ => return Err(FormulaError::Value),
                }
            }
            if mask.iter().all(|&b| b) {
                return Err(FormulaError::Value);
            }
            Ok(mask)
        }
        _ => {
            let code = coerce_to_number(&val)?.trunc() as i32;
            let mut mask = [false; 7];
            match code {
                1 => {
                    mask[5] = true;
                    mask[6] = true;
                }
                2 => {
                    mask[6] = true;
                    mask[0] = true;
                }
                3 => {
                    mask[0] = true;
                    mask[1] = true;
                }
                4 => {
                    mask[1] = true;
                    mask[2] = true;
                }
                5 => {
                    mask[2] = true;
                    mask[3] = true;
                }
                6 => {
                    mask[3] = true;
                    mask[4] = true;
                }
                7 => {
                    mask[4] = true;
                    mask[5] = true;
                }
                11 => mask[6] = true,
                12 => mask[0] = true,
                13 => mask[1] = true,
                14 => mask[2] = true,
                15 => mask[3] = true,
                16 => mask[4] = true,
                17 => mask[5] = true,
                _ => return Err(FormulaError::Num),
            }
            if mask.iter().all(|&b| b) {
                return Err(FormulaError::Value);
            }
            Ok(mask)
        }
    }
}

#[inline]
fn is_weekend_mask(serial: i64, mask: &[bool; 7], date1904: bool) -> bool {
    let dp = serial_to_date_parts(serial as f64, date1904);
    let unix = days_from_civil(dp.year, dp.month, dp.day);
    let mon_dow = (unix + 3).rem_euclid(7) as usize;
    mask[mon_dow]
}

fn parse_timevalue_str(raw: &str) -> Result<f64, FormulaError> {
    let mut s = raw.trim();
    if s.is_empty() {
        return Err(FormulaError::Value);
    }
    // If string has a date prefix (e.g. "2025-03-10 14:30:00" or "2025-03-10T14:30:00"), extract time part
    if let Some(t_idx) = s.find('T') {
        s = s[t_idx + 1..].trim();
    } else if let Some(sp) = s.find(' ') {
        let before = &s[..sp];
        if before.contains('-') || before.contains('/') {
            s = s[sp + 1..].trim();
        }
    }
    let upper = s.to_ascii_uppercase();
    let (is_am, is_pm, body) = if let Some(b) = upper.strip_suffix("AM") {
        (true, false, b.trim())
    } else if let Some(b) = upper.strip_suffix("PM") {
        (false, true, b.trim())
    } else {
        (false, false, upper.as_str())
    };
    let parts: Vec<&str> = body.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return Err(FormulaError::Value);
    }
    let mut h: f64 = parts[0].trim().parse().map_err(|_| FormulaError::Value)?;
    let m: f64 = parts[1].trim().parse().map_err(|_| FormulaError::Value)?;
    let sec: f64 = if parts.len() == 3 {
        parts[2].trim().parse().map_err(|_| FormulaError::Value)?
    } else {
        0.0
    };
    if h < 0.0 || m < 0.0 || m >= 60.0 || sec < 0.0 || sec >= 60.0 {
        return Err(FormulaError::Value);
    }
    if is_am || is_pm {
        if !(1.0..=12.0).contains(&h) && !(h == 0.0 && is_am) {
            return Err(FormulaError::Value);
        }
        if is_am && (h - 12.0).abs() < 1e-9 {
            h = 0.0;
        } else if is_pm && h < 12.0 {
            h += 12.0;
        }
    } else if h >= 24.0 {
        return Err(FormulaError::Value);
    }
    let frac = (h * 3600.0 + m * 60.0 + sec) / 86_400.0;
    Ok(frac.rem_euclid(1.0))
}

fn now_serial(date1904: bool) -> f64 {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let epoch_offset = if date1904 { 24_107.0 } else { 25_569.0 };
    epoch_offset + secs / 86_400.0
}

pub(super) fn eval_date_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Option<Result<FormulaValue, FormulaError>> {
    Some(match fn_name {
        "YEARFRAC" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let e = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let basis = match eval_num_arg_opt(host, args, 2, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            yearfrac_calc(s, e, basis, host.date1904()).map(num_val)
        }
        "DAYS360" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let e = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let european = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let sc = host.eval_expr(a).into_scalar();
                match coerce_to_bool(&sc) {
                    Ok(b) => b,
                    Err(err) => return Some(Err(err)),
                }
            } else {
                false
            };
            Ok(num_val(days360_calc(s, e, european, host.date1904()) as f64))
        }
        "WEEKNUM" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let rt = match eval_num_arg_opt(host, args, 1, 1.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            weeknum_calc(s, rt, host.date1904()).map(|w| num_val(w as f64))
        }
        "ISOWEEKNUM" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            isoweeknum_calc(s, host.date1904()).map(|w| num_val(w as f64))
        }
        "NETWORKDAYS.INTL" => {
            if args.len() < 2 || args.len() > 4 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.floor() as i64,
                Err(e) => return Some(Err(e)),
            };
            let e = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.floor() as i64,
                Err(e) => return Some(Err(e)),
            };
            let mask = match parse_weekend_mask(host, args.get(2)) {
                Ok(m) => m,
                Err(err) => return Some(Err(err)),
            };
            let hols = match parse_holiday_set(host, args.get(3)) {
                Ok(h) => h,
                Err(err) => return Some(Err(err)),
            };
            if mask.iter().all(|&b| b) {
                return Some(Ok(num_val(0.0)));
            }
            let (lo, hi, sign) = if s <= e { (s, e, 1i64) } else { (e, s, -1i64) };
            let d1904 = host.date1904();
            let mut count = 0i64;
            for d in lo..=hi {
                if !is_weekend_mask(d, &mask, d1904) && !hols.contains(&d) {
                    count += 1;
                }
            }
            Ok(num_val((count * sign) as f64))
        }
        "WORKDAY.INTL" => {
            if args.len() < 2 || args.len() > 4 {
                return Some(Err(FormulaError::Value));
            }
            let mut cur = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.floor() as i64,
                Err(e) => return Some(Err(e)),
            };
            let days = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let mask = match parse_weekend_mask(host, args.get(2)) {
                Ok(m) => m,
                Err(err) => return Some(Err(err)),
            };
            let hols = match parse_holiday_set(host, args.get(3)) {
                Ok(h) => h,
                Err(err) => return Some(Err(err)),
            };
            if mask.iter().all(|&b| b) {
                return Some(Err(FormulaError::Value));
            }
            let step = if days >= 0 { 1i64 } else { -1i64 };
            let mut rem = days.abs();
            let d1904 = host.date1904();
            while rem > 0 {
                cur += step;
                if !is_weekend_mask(cur, &mask, d1904) && !hols.contains(&cur) {
                    rem -= 1;
                }
            }
            Ok(num_val(cur as f64))
        }
        "TIMEVALUE" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            parse_timevalue_str(&s).map(num_val)
        }
        "TODAY" => {
            if !args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            Ok(num_val(now_serial(host.date1904()).floor()))
        }
        "NOW" => {
            if !args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            Ok(num_val(now_serial(host.date1904())))
        }
        _ => return None,
    })
}
