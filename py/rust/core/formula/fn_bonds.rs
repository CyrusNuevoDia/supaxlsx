use super::functions::{
    EvalHost, coerce_to_bool, days_in_month, eval_num_arg, eval_num_arg_opt, for_each_scalar,
    num_val, serial_to_ymd, ymd_to_serial,
};
use super::types::{Ast, FormulaError, FormulaScalar, FormulaValue};

pub const BONDS_FN_NAMES: &[&str] = &[
    // Treasury Bills & Discounted / Maturity Securities (10)
    "TBILLEQ",
    "TBILLPRICE",
    "TBILLYIELD",
    "DISC",
    "INTRATE",
    "RECEIVED",
    "PRICEDISC",
    "YIELDDISC",
    "PRICEMAT",
    "YIELDMAT",
    // Accrued Interest (2)
    "ACCRINT",
    "ACCRINTM",
    // Fractional Dollars, Rates & Schedules (6)
    "DOLLARDE",
    "DOLLARFR",
    "FVSCHEDULE",
    "ISPMT",
    "PDURATION",
    "RRI",
    // Variable & French Depreciation (3)
    "VDB",
    "AMORDEGRC",
    "AMORLINC",
    // Coupon Dates & Counts (6)
    "COUPDAYBS",
    "COUPDAYS",
    "COUPDAYSNC",
    "COUPNCD",
    "COUPNUM",
    "COUPPCD",
    // Bonds, Duration & Odd-Period Bonds (8)
    "PRICE",
    "YIELD",
    "DURATION",
    "MDURATION",
    "ODDFPRICE",
    "ODDFYIELD",
    "ODDLPRICE",
    "ODDLYIELD",
];

// ---------- Argument & Validation Helpers ----------

fn eval_bool_arg_opt(
    host: &mut dyn EvalHost,
    args: &[Ast],
    idx: usize,
    def: bool,
) -> Result<bool, FormulaError> {
    if let Some(a) = args.get(idx)
        && !matches!(a, Ast::Lit(FormulaScalar::Empty))
    {
        let s = host.eval_expr(a).into_scalar();
        return coerce_to_bool(&s);
    }
    Ok(def)
}

#[inline]
fn eval_date_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<f64, FormulaError> {
    let v = eval_num_arg(host, ast)?.trunc();
    if !v.is_finite() || v < 0.0 {
        return Err(FormulaError::Num);
    }
    Ok(v)
}

#[inline]
fn eval_basis_opt(host: &mut dyn EvalHost, args: &[Ast], idx: usize) -> Result<i32, FormulaError> {
    let raw = eval_num_arg_opt(host, args, idx, 0.0)?.trunc();
    if !raw.is_finite() || raw < 0.0 || raw > 4.0 {
        return Err(FormulaError::Num);
    }
    Ok(raw as i32)
}

#[inline]
fn eval_freq_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<i32, FormulaError> {
    let raw = eval_num_arg(host, ast)?.trunc();
    if raw == 1.0 || raw == 2.0 || raw == 4.0 {
        Ok(raw as i32)
    } else {
        Err(FormulaError::Num)
    }
}

#[inline]
fn finite_num_val(v: f64) -> Result<FormulaValue, FormulaError> {
    if v.is_finite() {
        Ok(num_val(v))
    } else {
        Err(FormulaError::Num)
    }
}

// ---------- Date & Day-Count Basis Helpers ----------

#[inline]
fn is_leap_year(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days_360_us(s: f64, e: f64, date1904: bool) -> i64 {
    let (y1, m1, mut d1) = serial_to_ymd(s, date1904);
    let (y2, m2, mut d2) = serial_to_ymd(e, date1904);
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
    (y2 as i64 - y1 as i64) * 360 + (m2 as i64 - m1 as i64) * 30 + (d2 as i64 - d1 as i64)
}

fn days_360_eu(s: f64, e: f64, date1904: bool) -> i64 {
    let (y1, m1, mut d1) = serial_to_ymd(s, date1904);
    let (y2, m2, mut d2) = serial_to_ymd(e, date1904);
    if d1 == 31 {
        d1 = 30;
    }
    if d2 == 31 {
        d2 = 30;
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

fn days_between_basis(s: f64, e: f64, basis: i32, date1904: bool) -> f64 {
    match basis {
        0 => days_360_us(s, e, date1904) as f64,
        4 => days_360_eu(s, e, date1904) as f64,
        _ => e - s,
    }
}

fn days_in_year_basis(s: f64, e: f64, basis: i32, date1904: bool) -> f64 {
    match basis {
        0 | 2 | 4 => 360.0,
        3 => 365.0,
        1 => {
            let (s, e) = if s <= e { (s, e) } else { (e, s) };
            let (y1, m1, d1) = serial_to_ymd(s, date1904);
            let (y2, m2, d2) = serial_to_ymd(e, date1904);
            if y1 == y2 {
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
            }
        }
        _ => 360.0,
    }
}

fn yearfrac_calc(s: f64, e: f64, basis: i32, date1904: bool) -> f64 {
    if (e - s).abs() < 1e-12 {
        return 0.0;
    }
    let (s, e) = if s <= e { (s, e) } else { (e, s) };
    days_between_basis(s, e, basis, date1904) / days_in_year_basis(s, e, basis, date1904)
}

fn add_months_eom(
    y: i32,
    m: u8,
    d: u8,
    delta_months: i32,
    eom: bool,
    date1904: bool,
) -> Result<f64, FormulaError> {
    let total = (y as i64) * 12 + (m as i64 - 1) + (delta_months as i64);
    let ny = total.div_euclid(12) as i32;
    let nm = (total.rem_euclid(12) + 1) as u8;
    let dim = days_in_month(ny, nm);
    let nd = if eom { dim } else { d.min(dim) };
    ymd_to_serial(ny, nm as i32, nd as i32, date1904)
}

// ---------- Coupon Schedule Helpers ----------

struct CouponSchedule {
    pcd: f64,
    ncd: f64,
    num: i64,
}

fn coupon_schedule(
    settlement: f64,
    maturity: f64,
    freq: i32,
    date1904: bool,
) -> Result<CouponSchedule, FormulaError> {
    if settlement >= maturity {
        return Err(FormulaError::Num);
    }
    let step = 12 / freq;
    let (sy, sm, _) = serial_to_ymd(settlement, date1904);
    let (my, mm, md) = serial_to_ymd(maturity, date1904);
    let eom = md == days_in_month(my, mm);

    let month_diff = (my - sy) * 12 + (mm as i32 - sm as i32);
    let mut k = (month_diff / step).max(1);

    // Adjust k so that date(-k*step) <= settlement < date(-(k-1)*step).
    let mut pcd = add_months_eom(my, mm, md, -k * step, eom, date1904)?;
    while pcd > settlement {
        k += 1;
        pcd = add_months_eom(my, mm, md, -k * step, eom, date1904)?;
    }
    let mut ncd = add_months_eom(my, mm, md, -(k - 1) * step, eom, date1904)?;
    while ncd <= settlement && k > 1 {
        k -= 1;
        pcd = ncd;
        ncd = add_months_eom(my, mm, md, -(k - 1) * step, eom, date1904)?;
    }

    Ok(CouponSchedule {
        pcd,
        ncd,
        num: k as i64,
    })
}

fn coup_days_calc(sched: &CouponSchedule, freq: i32, basis: i32) -> f64 {
    match basis {
        0 | 2 | 4 => 360.0 / (freq as f64),
        3 => 365.0 / (freq as f64),
        1 => sched.ncd - sched.pcd,
        _ => 360.0 / (freq as f64),
    }
}

fn coup_daybs_calc(sched: &CouponSchedule, settlement: f64, basis: i32, date1904: bool) -> f64 {
    days_between_basis(sched.pcd, settlement, basis, date1904)
}

fn coup_daysnc_calc(
    sched: &CouponSchedule,
    settlement: f64,
    freq: i32,
    basis: i32,
    date1904: bool,
) -> f64 {
    match basis {
        0 | 4 => {
            coup_days_calc(sched, freq, basis) - coup_daybs_calc(sched, settlement, basis, date1904)
        }
        _ => sched.ncd - settlement,
    }
}

// ---------- Root Finder (Newton-Raphson Safeguarded by Bisection) ----------

fn solve_yield<F>(
    target: f64,
    freq: i32,
    initial_guess: f64,
    mut eval_price_and_deriv: F,
) -> Result<f64, FormulaError>
where
    F: FnMut(f64) -> Option<(f64, f64)>,
{
    let freq_f = freq as f64;
    let f = |y: f64, eval: &mut F| -> Option<(f64, f64)> {
        let (p, dp) = eval(y)?;
        Some((p - target, dp))
    };

    // Bracket root: price(y) is strictly decreasing in y, so f(lo) >= 0 >= f(hi).
    let mut lo = -freq_f + 1e-6;
    let mut f_lo = None;
    for candidate in [
        0.0,
        -0.25 * freq_f,
        -0.5 * freq_f,
        -0.9 * freq_f,
        -freq_f + 1e-6,
    ] {
        if let Some((val, _)) = f(candidate, &mut eval_price_and_deriv)
            && val >= 0.0
        {
            lo = candidate;
            f_lo = Some(val);
            break;
        }
    }
    if f_lo.is_none() {
        return Err(FormulaError::Num);
    }

    let mut hi = initial_guess.max(0.1);
    let mut f_hi = None;
    for _ in 0..40 {
        if let Some((val, _)) = f(hi, &mut eval_price_and_deriv)
            && val <= 0.0
        {
            f_hi = Some(val);
            break;
        }
        hi *= 2.0;
        if hi > 1e6 {
            break;
        }
    }
    if f_hi.is_none() {
        return Err(FormulaError::Num);
    }

    let mut y = if initial_guess > lo && initial_guess < hi {
        initial_guess
    } else {
        0.5 * (lo + hi)
    };

    for _ in 0..100 {
        let (fv, dfv) = match f(y, &mut eval_price_and_deriv) {
            Some(v) => v,
            None => {
                y = 0.5 * (lo + hi);
                continue;
            }
        };
        if fv.abs() < 1e-12 {
            return Ok(y);
        }
        if fv > 0.0 {
            lo = y;
        } else {
            hi = y;
        }
        if (hi - lo).abs() < 1e-12 * (1.0 + y.abs()) {
            return Ok(0.5 * (lo + hi));
        }

        let y_next = if dfv.is_finite() && dfv.abs() > 1e-18 {
            let cand = y - fv / dfv;
            if cand > lo && cand < hi {
                cand
            } else {
                0.5 * (lo + hi)
            }
        } else {
            0.5 * (lo + hi)
        };

        if (y_next - y).abs() < 1e-12 * (1.0 + y_next.abs())
            && let Some((chk, _)) = f(y_next, &mut eval_price_and_deriv)
            && chk.abs() < 1e-9
        {
            return Ok(y_next);
        }
        y = y_next;
    }

    let final_y = 0.5 * (lo + hi);
    if let Some((chk, _)) = f(final_y, &mut eval_price_and_deriv)
        && chk.abs() < 1e-7
    {
        Ok(final_y)
    } else {
        Err(FormulaError::Num)
    }
}

// ---------- Regular Bond Pricing & Duration ----------

struct BondPriceParams {
    num: i64,
    freq_f: f64,
    c: f64,
    frac: f64,
    accrued: f64,
    redemption: f64,
}

impl BondPriceParams {
    fn new(
        sched: &CouponSchedule,
        settlement: f64,
        rate: f64,
        redemption: f64,
        freq: i32,
        basis: i32,
        date1904: bool,
    ) -> Option<Self> {
        let e = coup_days_calc(sched, freq, basis);
        if e <= 0.0 {
            return None;
        }
        let a = coup_daybs_calc(sched, settlement, basis, date1904);
        let dsc = coup_daysnc_calc(sched, settlement, freq, basis, date1904);
        let freq_f = freq as f64;
        let c = 100.0 * rate / freq_f;
        Some(Self {
            num: sched.num,
            freq_f,
            c,
            frac: dsc / e,
            accrued: c * (a / e),
            redemption,
        })
    }

    fn price_and_deriv(&self, yld: f64) -> Option<(f64, f64)> {
        if self.num == 1 {
            let den = 1.0 + self.frac * (yld / self.freq_f);
            if den <= 0.0 || !den.is_finite() {
                return None;
            }
            let num = self.c + self.redemption;
            let price = num / den - self.accrued;
            let dprice = -num * (self.frac / self.freq_f) / (den * den);
            return if price.is_finite() && dprice.is_finite() {
                Some((price, dprice))
            } else {
                None
            };
        }

        let base = 1.0 + yld / self.freq_f;
        if base <= 0.0 {
            return None;
        }
        let inv_base = 1.0 / base;
        let inv_freq_base = 1.0 / (self.freq_f * base);
        let mut disc = base.powf(-self.frac);
        if !disc.is_finite() {
            return None;
        }
        let n = self.num;
        let mut pv = 0.0;
        let mut dpv = 0.0;
        for k in 1..=n {
            let t = (k - 1) as f64 + self.frac;
            let cf = if k == n {
                self.c + self.redemption
            } else {
                self.c
            };
            let term = cf * disc;
            pv += term;
            dpv -= t * term * inv_freq_base;
            if k < n {
                disc *= inv_base;
                if !disc.is_finite() {
                    return None;
                }
            }
        }
        let price = pv - self.accrued;
        if price.is_finite() && dpv.is_finite() {
            Some((price, dpv))
        } else {
            None
        }
    }
}

fn bond_duration(
    settlement: f64,
    maturity: f64,
    coupon: f64,
    yld: f64,
    freq: i32,
    basis: i32,
    date1904: bool,
) -> Result<f64, FormulaError> {
    if settlement >= maturity || coupon < 0.0 || yld < 0.0 {
        return Err(FormulaError::Num);
    }
    let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
    let freq_f = freq as f64;
    let e = coup_days_calc(&sched, freq, basis);
    let dsc = coup_daysnc_calc(&sched, settlement, freq, basis, date1904);
    if e <= 0.0 {
        return Err(FormulaError::Num);
    }
    let frac = dsc / e;
    let c = 100.0 * coupon / freq_f;
    let base = 1.0 + yld / freq_f;
    let inv_base = 1.0 / base;
    let inv_freq = 1.0 / freq_f;
    let n = sched.num;

    let mut pv_total = 0.0;
    let mut weighted_sum = 0.0;
    let mut disc = base.powf(-frac);
    for k in 1..=n {
        let t_yr = ((k - 1) as f64 + frac) * inv_freq;
        let cf = if k == n { c + 100.0 } else { c };
        let pv = cf * disc;
        pv_total += pv;
        weighted_sum += t_yr * pv;
        if k < n {
            disc *= inv_base;
        }
    }
    if pv_total <= 0.0 || !pv_total.is_finite() || !weighted_sum.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(weighted_sum / pv_total)
}

// ---------- Odd First / Odd Last Coupon Bond Helpers ----------

struct OddFirstParams {
    n_total: i64,
    t_first: f64,
    sum_dc_nl: f64,
    sum_a_nl: f64,
}

fn odd_first_params(
    settlement: f64,
    maturity: f64,
    issue: f64,
    first_coupon: f64,
    freq: i32,
    basis: i32,
    date1904: bool,
) -> Result<OddFirstParams, FormulaError> {
    if issue > settlement || settlement >= first_coupon || first_coupon > maturity {
        return Err(FormulaError::Num);
    }
    let freq_f = freq as f64;
    let step = 12 / freq;

    let n_total = if (first_coupon - maturity).abs() < 1e-12 {
        1
    } else {
        coupon_schedule(first_coupon, maturity, freq, date1904)?.num + 1
    };

    let (fy, fm, fd) = serial_to_ymd(first_coupon, date1904);
    let (my, mm, md) = serial_to_ymd(maturity, date1904);
    let eom = md == days_in_month(my, mm);

    let prev_quasi = add_months_eom(fy, fm, fd, -step, eom, date1904)?;
    let e_first = match basis {
        0 | 2 | 4 => 360.0 / freq_f,
        3 => 365.0 / freq_f,
        1 => first_coupon - prev_quasi,
        _ => 360.0 / freq_f,
    };
    if e_first <= 0.0 {
        return Err(FormulaError::Num);
    }

    let dfc = days_between_basis(issue, first_coupon, basis, date1904);

    // Short odd first coupon: issue falls inside the single quasi-coupon period before first_coupon.
    let is_short = if basis == 1 {
        issue >= prev_quasi
    } else {
        dfc < e_first
    };

    if is_short {
        let dsc = days_between_basis(settlement, first_coupon, basis, date1904);
        let a = days_between_basis(issue, settlement, basis, date1904);
        return Ok(OddFirstParams {
            n_total,
            t_first: dsc / e_first,
            sum_dc_nl: dfc / e_first,
            sum_a_nl: a / e_first,
        });
    }

    // Long odd first coupon: roll quasi-coupon dates backward from first_coupon until <= issue.
    let mut q_dates = vec![first_coupon];
    let mut k = 1i32;
    loop {
        let q = add_months_eom(fy, fm, fd, -k * step, eom, date1904)?;
        q_dates.push(q);
        if q <= issue {
            break;
        }
        k += 1;
        if k > 2000 {
            return Err(FormulaError::Num);
        }
    }

    // q_dates[0] = first_coupon, q_dates[1] = -step, ..., q_dates[nc] <= issue.
    let nc = q_dates.len() - 1;
    let mut sum_dc_nl = 0.0;
    let mut sum_a_nl = 0.0;
    let mut n_q = 0i64;
    let mut dsc = 0.0;
    let mut e_s = e_first;

    for i in 1..=nc {
        let q_end = q_dates[i - 1];
        let q_start = q_dates[i];
        let nl = match basis {
            0 | 2 | 4 => 360.0 / freq_f,
            3 => 365.0 / freq_f,
            1 => q_end - q_start,
            _ => 360.0 / freq_f,
        };
        if nl <= 0.0 {
            return Err(FormulaError::Num);
        }

        let dc_start = q_start.max(issue);
        let dc_i = if dc_start < q_end {
            days_between_basis(dc_start, q_end, basis, date1904)
        } else {
            0.0
        };
        sum_dc_nl += dc_i / nl;

        let a_start = q_start.max(issue);
        let a_end = q_end.min(settlement);
        if a_end > a_start {
            sum_a_nl += days_between_basis(a_start, a_end, basis, date1904) / nl;
        }

        if settlement >= q_start && settlement < q_end {
            n_q = (i - 1) as i64;
            dsc = days_between_basis(settlement, q_end, basis, date1904);
            e_s = nl;
        }
    }

    Ok(OddFirstParams {
        n_total,
        t_first: (n_q as f64) + dsc / e_s,
        sum_dc_nl,
        sum_a_nl,
    })
}

fn oddf_price_and_deriv(
    params: &OddFirstParams,
    rate: f64,
    yld: f64,
    redemption: f64,
    freq: i32,
) -> Option<(f64, f64)> {
    let freq_f = freq as f64;
    let base = 1.0 + yld / freq_f;
    if base <= 0.0 {
        return None;
    }
    let c = 100.0 * rate / freq_f;
    let n = params.n_total;

    let t1 = params.t_first;
    let disc1 = base.powf(-t1);
    if !disc1.is_finite() {
        return None;
    }
    let cf1 = c * params.sum_dc_nl;
    let mut pv = cf1 * disc1;
    let mut dpv = -(t1 / freq_f) * cf1 * disc1 / base;

    for k in 2..=n {
        let tk = (k - 1) as f64 + t1;
        let disc = base.powf(-tk);
        if !disc.is_finite() {
            return None;
        }
        pv += c * disc;
        dpv -= (tk / freq_f) * c * disc / base;
    }

    let tn = (n - 1) as f64 + t1;
    let disc_n = base.powf(-tn);
    if !disc_n.is_finite() {
        return None;
    }
    pv += redemption * disc_n;
    dpv -= (tn / freq_f) * redemption * disc_n / base;

    let price = pv - c * params.sum_a_nl;
    if price.is_finite() && dpv.is_finite() {
        Some((price, dpv))
    } else {
        None
    }
}

struct OddLastParams {
    t_dm: f64,
    t_a: f64,
    t_dsc: f64,
}

fn odd_last_params(
    settlement: f64,
    maturity: f64,
    last_interest: f64,
    freq: i32,
    basis: i32,
    date1904: bool,
) -> Result<OddLastParams, FormulaError> {
    if last_interest > settlement || settlement >= maturity {
        return Err(FormulaError::Num);
    }
    let freq_f = freq as f64;
    let step = 12 / freq;
    let (ly, lm, ld) = serial_to_ymd(last_interest, date1904);
    let eom = ld == days_in_month(ly, lm);

    let mut q_dates = vec![last_interest];
    let mut k = 1i32;
    loop {
        let q = add_months_eom(ly, lm, ld, k * step, eom, date1904)?;
        q_dates.push(q);
        if q >= maturity {
            break;
        }
        k += 1;
        if k > 2000 {
            return Err(FormulaError::Num);
        }
    }

    let mut t_dm = 0.0;
    let mut t_a = 0.0;
    let mut t_dsc = 0.0;

    for i in 1..q_dates.len() {
        let q_start = q_dates[i - 1];
        let q_end = q_dates[i];
        let nl = match basis {
            0 | 2 | 4 => 360.0 / freq_f,
            3 => 365.0 / freq_f,
            1 => q_end - q_start,
            _ => 360.0 / freq_f,
        };
        if nl <= 0.0 {
            return Err(FormulaError::Num);
        }

        let dc_end = q_end.min(maturity);
        let dc_i = if dc_end > q_start {
            days_between_basis(q_start, dc_end, basis, date1904)
        } else {
            0.0
        };

        let a_end = q_end.min(settlement);
        let a_i = if a_end > q_start {
            days_between_basis(q_start, a_end, basis, date1904)
        } else {
            0.0
        };

        let dsc_i = dc_i - a_i;

        t_dm += dc_i / nl;
        t_a += a_i / nl;
        t_dsc += dsc_i / nl;
    }

    Ok(OddLastParams { t_dm, t_a, t_dsc })
}

// ---------- Accrued Interest Helper ----------

#[allow(clippy::too_many_arguments)]
fn accrint_calc(
    issue: f64,
    first_interest: f64,
    settlement: f64,
    rate: f64,
    par: f64,
    freq: i32,
    basis: i32,
    calc_method: bool,
    date1904: bool,
) -> Result<f64, FormulaError> {
    if issue >= settlement || rate <= 0.0 || par <= 0.0 {
        return Err(FormulaError::Num);
    }
    let start_date = if !calc_method && settlement > first_interest {
        first_interest
    } else {
        issue
    };
    if start_date >= settlement {
        return Ok(0.0);
    }

    if basis != 1 {
        return Ok(par * rate * yearfrac_calc(start_date, settlement, basis, date1904));
    }

    // Basis 1 (Actual/Actual): sum A_i / NL_i over quasi-coupon periods anchored at first_interest.
    let freq_f = freq as f64;
    let step = 12 / freq;
    let (fy, fm, fd) = serial_to_ymd(first_interest, date1904);
    let eom = fd == days_in_month(fy, fm);

    // Find k_start such that q(k_start) <= start_date < q(k_start + 1).
    let (sy, sm, _) = serial_to_ymd(start_date, date1904);
    let mut k_start = ((sy - fy) * 12 + (sm as i32 - fm as i32)) / step;
    while add_months_eom(fy, fm, fd, k_start * step, eom, date1904)? > start_date {
        k_start -= 1;
    }
    while add_months_eom(fy, fm, fd, (k_start + 1) * step, eom, date1904)? <= start_date {
        k_start += 1;
    }

    let mut sum_frac = 0.0;
    let mut p_start = add_months_eom(fy, fm, fd, k_start * step, eom, date1904)?;
    for k in (k_start..).take(4000) {
        let p_end = add_months_eom(fy, fm, fd, (k + 1) * step, eom, date1904)?;
        let nl = p_end - p_start;
        if nl <= 0.0 {
            return Err(FormulaError::Num);
        }
        let ov_start = p_start.max(start_date);
        let ov_end = p_end.min(settlement);
        if ov_end > ov_start {
            sum_frac += (ov_end - ov_start) / nl;
        }
        if p_end >= settlement {
            break;
        }
        p_start = p_end;
    }
    Ok(par * (rate / freq_f) * sum_frac)
}

// ---------- Depreciation Helpers ----------

fn vdb_calc(
    cost: f64,
    salvage: f64,
    life: f64,
    start_period: f64,
    end_period: f64,
    factor: f64,
    no_switch: bool,
) -> Result<f64, FormulaError> {
    if cost < 0.0
        || salvage < 0.0
        || life <= 0.0
        || start_period < 0.0
        || end_period < start_period
        || end_period > life
        || factor <= 0.0
    {
        return Err(FormulaError::Num);
    }
    if (end_period - start_period).abs() < 1e-15 || cost <= salvage {
        return Ok(0.0);
    }

    let db_rate = (factor / life).min(1.0);
    let total_periods = life.ceil() as i64;
    let end_limit = end_period.ceil() as i64;
    let max_p = total_periods.min(end_limit);

    let mut book = cost;
    let mut total_dep = 0.0;
    let mut switched = false;

    for p in 0..max_p {
        let p_start = p as f64;
        let p_end = ((p + 1) as f64).min(life);
        let p_len = p_end - p_start;
        if p_len <= 0.0 {
            break;
        }

        let rem_dep = (book - salvage).max(0.0);
        let rem_life = life - p_start;
        let ddb_full = (book * db_rate).min(rem_dep);
        let sln_full = if rem_life > 0.0 {
            (rem_dep / rem_life).min(rem_dep)
        } else {
            0.0
        };

        let period_dep_unit = if no_switch {
            ddb_full
        } else {
            if !switched && sln_full > ddb_full {
                switched = true;
            }
            if switched { sln_full } else { ddb_full }
        };

        let period_dep = (period_dep_unit * p_len).min(rem_dep);
        let ov_start = start_period.max(p_start);
        let ov_end = end_period.min(p_end);
        if ov_end > ov_start {
            total_dep += period_dep * ((ov_end - ov_start) / p_len);
        }
        book -= period_dep;
    }

    Ok(total_dep)
}

#[allow(clippy::too_many_arguments)]
fn amordegrc_calc(
    cost: f64,
    date_purchased: f64,
    first_period: f64,
    salvage: f64,
    period: f64,
    rate: f64,
    basis: i32,
    date1904: bool,
) -> Result<f64, FormulaError> {
    if cost < 0.0
        || salvage < 0.0
        || salvage > cost
        || period < 0.0
        || rate <= 0.0
        || date_purchased > first_period
    {
        return Err(FormulaError::Num);
    }
    let life = 1.0 / rate;
    let coeff = if life < 3.0 {
        1.0
    } else if life < 5.0 {
        1.5
    } else if life <= 6.0 {
        2.0
    } else {
        2.5
    };
    let eff_rate = rate * coeff;
    let period_i = period.trunc() as i64;
    let yf0 = yearfrac_calc(date_purchased, first_period, basis, date1904);

    let dep0 = (cost * eff_rate * yf0)
        .round()
        .min((cost - salvage).max(0.0));
    if period_i == 0 {
        return Ok(dep0);
    }

    let mut book = cost - dep0;
    let mut rem_periods = ((1.0 / rate) - yf0).round() as i64;
    let mut dep = 0.0;

    for _ in 1..=period_i {
        let max_dep = (book - salvage).max(0.0);
        if max_dep <= 0.0 || rem_periods <= 0 {
            dep = 0.0;
        } else if rem_periods == 2 {
            dep = (0.5 * book).round().min(max_dep);
        } else if rem_periods == 1 {
            dep = max_dep.round().min(max_dep);
        } else {
            dep = (book * eff_rate).round().min(max_dep);
        }
        book -= dep;
        rem_periods -= 1;
    }
    Ok(dep)
}

#[allow(clippy::too_many_arguments)]
fn amorlinc_calc(
    cost: f64,
    date_purchased: f64,
    first_period: f64,
    salvage: f64,
    period: f64,
    rate: f64,
    basis: i32,
    date1904: bool,
) -> Result<f64, FormulaError> {
    if cost < 0.0
        || salvage < 0.0
        || salvage > cost
        || period < 0.0
        || rate <= 0.0
        || date_purchased > first_period
    {
        return Err(FormulaError::Num);
    }
    let period_i = period.trunc() as i64;
    let yf0 = yearfrac_calc(date_purchased, first_period, basis, date1904);
    let dep0 = cost * rate * yf0;
    let dep_full = cost * rate;
    let depreciable = (cost - salvage).max(0.0);

    if period_i == 0 {
        return Ok(dep0.min(depreciable));
    }
    let dep_before = dep0 + ((period_i - 1) as f64) * dep_full;
    let remaining = (depreciable - dep_before).max(0.0);
    Ok(dep_full.min(remaining))
}

// ---------- Main Dispatch Entry Point ----------

pub fn eval_bonds_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Result<FormulaValue, FormulaError> {
    let date1904 = host.date1904();

    match fn_name {
        // ===== 1. Treasury Bills & Discounted / Maturity Securities =====
        "TBILLPRICE" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let discount = eval_num_arg(host, &args[2])?;
            let dsm = maturity - settlement;
            if discount <= 0.0 || dsm <= 0.0 || dsm > 365.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(100.0 * (1.0 - discount * dsm / 360.0))
        }
        "TBILLYIELD" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let pr = eval_num_arg(host, &args[2])?;
            let dsm = maturity - settlement;
            if pr <= 0.0 || dsm <= 0.0 || dsm > 365.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(((100.0 - pr) / pr) * (360.0 / dsm))
        }
        "TBILLEQ" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let discount = eval_num_arg(host, &args[2])?;
            let dsm = maturity - settlement;
            if discount <= 0.0 || dsm <= 0.0 || dsm > 365.0 {
                return Err(FormulaError::Num);
            }
            let res = if dsm <= 182.0 {
                let denom = 360.0 - discount * dsm;
                if denom <= 0.0 {
                    return Err(FormulaError::Num);
                }
                (365.0 * discount) / denom
            } else {
                let price = 1.0 - discount * dsm / 360.0;
                if price <= 0.0 {
                    return Err(FormulaError::Num);
                }
                let t = dsm / 365.0;
                let disc_val = t * t - (2.0 * t - 1.0) * (1.0 - 1.0 / price);
                if disc_val < 0.0 {
                    return Err(FormulaError::Num);
                }
                (-2.0 * t + 2.0 * disc_val.sqrt()) / (2.0 * t - 1.0)
            };
            finite_num_val(res)
        }
        "DISC" => {
            if !(4..=5).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let pr = eval_num_arg(host, &args[2])?;
            let redemption = eval_num_arg(host, &args[3])?;
            let basis = eval_basis_opt(host, args, 4)?;
            if settlement >= maturity || pr <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let dsm = days_between_basis(settlement, maturity, basis, date1904);
            let b = days_in_year_basis(settlement, maturity, basis, date1904);
            if dsm <= 0.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(((redemption - pr) / redemption) * (b / dsm))
        }
        "PRICEDISC" => {
            if !(4..=5).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let discount = eval_num_arg(host, &args[2])?;
            let redemption = eval_num_arg(host, &args[3])?;
            let basis = eval_basis_opt(host, args, 4)?;
            if settlement >= maturity || discount <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let dsm = days_between_basis(settlement, maturity, basis, date1904);
            let b = days_in_year_basis(settlement, maturity, basis, date1904);
            finite_num_val(redemption - discount * redemption * (dsm / b))
        }
        "YIELDDISC" => {
            if !(4..=5).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let pr = eval_num_arg(host, &args[2])?;
            let redemption = eval_num_arg(host, &args[3])?;
            let basis = eval_basis_opt(host, args, 4)?;
            if settlement >= maturity || pr <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let dsm = days_between_basis(settlement, maturity, basis, date1904);
            let b = days_in_year_basis(settlement, maturity, basis, date1904);
            if dsm <= 0.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(((redemption - pr) / pr) * (b / dsm))
        }
        "INTRATE" => {
            if !(4..=5).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let investment = eval_num_arg(host, &args[2])?;
            let redemption = eval_num_arg(host, &args[3])?;
            let basis = eval_basis_opt(host, args, 4)?;
            if settlement >= maturity || investment <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let dim = days_between_basis(settlement, maturity, basis, date1904);
            let b = days_in_year_basis(settlement, maturity, basis, date1904);
            if dim <= 0.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(((redemption - investment) / investment) * (b / dim))
        }
        "RECEIVED" => {
            if !(4..=5).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let investment = eval_num_arg(host, &args[2])?;
            let discount = eval_num_arg(host, &args[3])?;
            let basis = eval_basis_opt(host, args, 4)?;
            if settlement >= maturity || investment <= 0.0 || discount <= 0.0 {
                return Err(FormulaError::Num);
            }
            let dim = days_between_basis(settlement, maturity, basis, date1904);
            let b = days_in_year_basis(settlement, maturity, basis, date1904);
            let denom = 1.0 - discount * (dim / b);
            if denom <= 0.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(investment / denom)
        }
        "PRICEMAT" => {
            if !(5..=6).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let issue = eval_date_arg(host, &args[2])?;
            let rate = eval_num_arg(host, &args[3])?;
            let yld = eval_num_arg(host, &args[4])?;
            let basis = eval_basis_opt(host, args, 5)?;
            if settlement >= maturity || issue > settlement || rate < 0.0 || yld < 0.0 {
                return Err(FormulaError::Num);
            }
            let b = days_in_year_basis(issue, maturity, basis, date1904);
            let dim = days_between_basis(issue, maturity, basis, date1904);
            let a = days_between_basis(issue, settlement, basis, date1904);
            let dsm = days_between_basis(settlement, maturity, basis, date1904);
            let denom = 1.0 + (dsm / b) * yld;
            if denom <= 0.0 {
                return Err(FormulaError::Num);
            }
            let price = ((100.0 + (dim / b) * rate * 100.0) / denom) - (a / b) * rate * 100.0;
            finite_num_val(price)
        }
        "YIELDMAT" => {
            if !(5..=6).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let issue = eval_date_arg(host, &args[2])?;
            let rate = eval_num_arg(host, &args[3])?;
            let pr = eval_num_arg(host, &args[4])?;
            let basis = eval_basis_opt(host, args, 5)?;
            if settlement >= maturity || issue > settlement || rate < 0.0 || pr <= 0.0 {
                return Err(FormulaError::Num);
            }
            let b = days_in_year_basis(issue, maturity, basis, date1904);
            let dim = days_between_basis(issue, maturity, basis, date1904);
            let a = days_between_basis(issue, settlement, basis, date1904);
            let dsm = days_between_basis(settlement, maturity, basis, date1904);
            let denom = pr + (a / b) * rate * 100.0;
            if denom <= 0.0 || dsm <= 0.0 {
                return Err(FormulaError::Num);
            }
            let yld = (((100.0 + (dim / b) * rate * 100.0) / denom) - 1.0) * (b / dsm);
            finite_num_val(yld)
        }

        // ===== 2. Accrued Interest =====
        "ACCRINT" => {
            if !(6..=8).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let issue = eval_date_arg(host, &args[0])?;
            let first_interest = eval_date_arg(host, &args[1])?;
            let settlement = eval_date_arg(host, &args[2])?;
            let rate = eval_num_arg(host, &args[3])?;
            let par = eval_num_arg(host, &args[4])?;
            let freq = eval_freq_arg(host, &args[5])?;
            let basis = eval_basis_opt(host, args, 6)?;
            let calc_method = eval_bool_arg_opt(host, args, 7, true)?;
            finite_num_val(accrint_calc(
                issue,
                first_interest,
                settlement,
                rate,
                par,
                freq,
                basis,
                calc_method,
                date1904,
            )?)
        }
        "ACCRINTM" => {
            if !(3..=5).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let issue = eval_date_arg(host, &args[0])?;
            let settlement = eval_date_arg(host, &args[1])?;
            let rate = eval_num_arg(host, &args[2])?;
            let par = eval_num_arg_opt(host, args, 3, 1000.0)?;
            let basis = eval_basis_opt(host, args, 4)?;
            if issue >= settlement || rate <= 0.0 || par <= 0.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val(par * rate * yearfrac_calc(issue, settlement, basis, date1904))
        }

        // ===== 3. Fractional Dollars, Rates & Schedules =====
        "DOLLARDE" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let fractional_dollar = eval_num_arg(host, &args[0])?;
            let fraction = eval_num_arg(host, &args[1])?;
            if fraction < 0.0 {
                return Err(FormulaError::Num);
            }
            let frac_int = fraction.trunc();
            if frac_int == 0.0 {
                return Err(FormulaError::Div0);
            }
            let sign = if fractional_dollar < 0.0 { -1.0 } else { 1.0 };
            let val = fractional_dollar.abs();
            let int_part = val.trunc();
            let frac_part = val - int_part;
            let scale = 10.0_f64.powf(frac_int.log10().ceil());
            finite_num_val(sign * (int_part + frac_part * scale / frac_int))
        }
        "DOLLARFR" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let decimal_dollar = eval_num_arg(host, &args[0])?;
            let fraction = eval_num_arg(host, &args[1])?;
            if fraction < 0.0 {
                return Err(FormulaError::Num);
            }
            let frac_int = fraction.trunc();
            if frac_int == 0.0 {
                return Err(FormulaError::Div0);
            }
            let sign = if decimal_dollar < 0.0 { -1.0 } else { 1.0 };
            let val = decimal_dollar.abs();
            let int_part = val.trunc();
            let frac_part = val - int_part;
            let scale = 10.0_f64.powf(frac_int.log10().ceil());
            finite_num_val(sign * (int_part + frac_part * frac_int / scale))
        }
        "FVSCHEDULE" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let mut acc = eval_num_arg(host, &args[0])?;
            for_each_scalar(host, &args[1], |v| match v {
                FormulaScalar::Error(e) => Err(*e),
                FormulaScalar::Empty => Ok(()),
                FormulaScalar::Number(r) => {
                    acc *= 1.0 + *r;
                    Ok(())
                }
                FormulaScalar::Bool(_) | FormulaScalar::Str(_) => Err(FormulaError::Value),
            })?;
            finite_num_val(acc)
        }
        "ISPMT" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            let per = eval_num_arg(host, &args[1])?;
            let nper = eval_num_arg(host, &args[2])?;
            let pv = eval_num_arg(host, &args[3])?;
            if nper == 0.0 {
                return Err(FormulaError::Div0);
            }
            finite_num_val(-pv * rate * (1.0 - per / nper))
        }
        "PDURATION" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            let pv = eval_num_arg(host, &args[1])?;
            let fv = eval_num_arg(host, &args[2])?;
            if rate <= 0.0 || pv <= 0.0 || fv <= 0.0 {
                return Err(FormulaError::Num);
            }
            finite_num_val((fv.ln() - pv.ln()) / (1.0 + rate).ln())
        }
        "RRI" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let nper = eval_num_arg(host, &args[0])?;
            let pv = eval_num_arg(host, &args[1])?;
            let fv = eval_num_arg(host, &args[2])?;
            if nper <= 0.0 || pv == 0.0 {
                return Err(FormulaError::Num);
            }
            let ratio = fv / pv;
            if ratio < 0.0 {
                return Err(FormulaError::Num);
            }
            if ratio == 0.0 {
                return Ok(num_val(-1.0));
            }
            finite_num_val(ratio.powf(1.0 / nper) - 1.0)
        }

        // ===== 4. Variable & French Depreciation =====
        "VDB" => {
            if !(5..=7).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let cost = eval_num_arg(host, &args[0])?;
            let salvage = eval_num_arg(host, &args[1])?;
            let life = eval_num_arg(host, &args[2])?;
            let start_period = eval_num_arg(host, &args[3])?;
            let end_period = eval_num_arg(host, &args[4])?;
            let factor = eval_num_arg_opt(host, args, 5, 2.0)?;
            let no_switch = eval_bool_arg_opt(host, args, 6, false)?;
            finite_num_val(vdb_calc(
                cost,
                salvage,
                life,
                start_period,
                end_period,
                factor,
                no_switch,
            )?)
        }
        "AMORDEGRC" => {
            if !(6..=7).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let cost = eval_num_arg(host, &args[0])?;
            let date_purchased = eval_date_arg(host, &args[1])?;
            let first_period = eval_date_arg(host, &args[2])?;
            let salvage = eval_num_arg(host, &args[3])?;
            let period = eval_num_arg(host, &args[4])?;
            let rate = eval_num_arg(host, &args[5])?;
            let basis = eval_basis_opt(host, args, 6)?;
            finite_num_val(amordegrc_calc(
                cost,
                date_purchased,
                first_period,
                salvage,
                period,
                rate,
                basis,
                date1904,
            )?)
        }
        "AMORLINC" => {
            if !(6..=7).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let cost = eval_num_arg(host, &args[0])?;
            let date_purchased = eval_date_arg(host, &args[1])?;
            let first_period = eval_date_arg(host, &args[2])?;
            let salvage = eval_num_arg(host, &args[3])?;
            let period = eval_num_arg(host, &args[4])?;
            let rate = eval_num_arg(host, &args[5])?;
            let basis = eval_basis_opt(host, args, 6)?;
            finite_num_val(amorlinc_calc(
                cost,
                date_purchased,
                first_period,
                salvage,
                period,
                rate,
                basis,
                date1904,
            )?)
        }

        // ===== 5. Coupon Dates & Counts =====
        "COUPPCD" => {
            if !(3..=4).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let freq = eval_freq_arg(host, &args[2])?;
            let _basis = eval_basis_opt(host, args, 3)?;
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            Ok(num_val(sched.pcd))
        }
        "COUPNCD" => {
            if !(3..=4).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let freq = eval_freq_arg(host, &args[2])?;
            let _basis = eval_basis_opt(host, args, 3)?;
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            Ok(num_val(sched.ncd))
        }
        "COUPNUM" => {
            if !(3..=4).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let freq = eval_freq_arg(host, &args[2])?;
            let _basis = eval_basis_opt(host, args, 3)?;
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            Ok(num_val(sched.num as f64))
        }
        "COUPDAYS" => {
            if !(3..=4).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let freq = eval_freq_arg(host, &args[2])?;
            let basis = eval_basis_opt(host, args, 3)?;
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            Ok(num_val(coup_days_calc(&sched, freq, basis)))
        }
        "COUPDAYBS" => {
            if !(3..=4).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let freq = eval_freq_arg(host, &args[2])?;
            let basis = eval_basis_opt(host, args, 3)?;
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            Ok(num_val(coup_daybs_calc(
                &sched, settlement, basis, date1904,
            )))
        }
        "COUPDAYSNC" => {
            if !(3..=4).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let freq = eval_freq_arg(host, &args[2])?;
            let basis = eval_basis_opt(host, args, 3)?;
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            Ok(num_val(coup_daysnc_calc(
                &sched, settlement, freq, basis, date1904,
            )))
        }

        // ===== 6. Bonds, Duration & Odd-Period Bonds =====
        "PRICE" => {
            if !(6..=7).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let rate = eval_num_arg(host, &args[2])?;
            let yld = eval_num_arg(host, &args[3])?;
            let redemption = eval_num_arg(host, &args[4])?;
            let freq = eval_freq_arg(host, &args[5])?;
            let basis = eval_basis_opt(host, args, 6)?;
            if settlement >= maturity || rate < 0.0 || yld < 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            let params =
                BondPriceParams::new(&sched, settlement, rate, redemption, freq, basis, date1904)
                    .ok_or(FormulaError::Num)?;
            let (price, _) = params.price_and_deriv(yld).ok_or(FormulaError::Num)?;
            finite_num_val(price)
        }
        "YIELD" => {
            if !(6..=7).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let rate = eval_num_arg(host, &args[2])?;
            let pr = eval_num_arg(host, &args[3])?;
            let redemption = eval_num_arg(host, &args[4])?;
            let freq = eval_freq_arg(host, &args[5])?;
            let basis = eval_basis_opt(host, args, 6)?;
            if settlement >= maturity || rate < 0.0 || pr <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let sched = coupon_schedule(settlement, maturity, freq, date1904)?;
            if sched.num == 1 {
                let freq_f = freq as f64;
                let e = coup_days_calc(&sched, freq, basis);
                let a = coup_daybs_calc(&sched, settlement, basis, date1904);
                let dsc = coup_daysnc_calc(&sched, settlement, freq, basis, date1904);
                let den = pr / 100.0 + (a / e) * (rate / freq_f);
                if den <= 0.0 || dsc <= 0.0 || e <= 0.0 {
                    return Err(FormulaError::Num);
                }
                let num = (redemption / 100.0 + rate / freq_f) - den;
                return finite_num_val((num / den) * freq_f * (e / dsc));
            }
            let params =
                BondPriceParams::new(&sched, settlement, rate, redemption, freq, basis, date1904)
                    .ok_or(FormulaError::Num)?;
            let guess = rate.max(0.05);
            let yld = solve_yield(pr, freq, guess, |y| params.price_and_deriv(y))?;
            finite_num_val(yld)
        }
        "DURATION" => {
            if !(5..=6).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let coupon = eval_num_arg(host, &args[2])?;
            let yld = eval_num_arg(host, &args[3])?;
            let freq = eval_freq_arg(host, &args[4])?;
            let basis = eval_basis_opt(host, args, 5)?;
            finite_num_val(bond_duration(
                settlement, maturity, coupon, yld, freq, basis, date1904,
            )?)
        }
        "MDURATION" => {
            if !(5..=6).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let coupon = eval_num_arg(host, &args[2])?;
            let yld = eval_num_arg(host, &args[3])?;
            let freq = eval_freq_arg(host, &args[4])?;
            let basis = eval_basis_opt(host, args, 5)?;
            let dur = bond_duration(settlement, maturity, coupon, yld, freq, basis, date1904)?;
            finite_num_val(dur / (1.0 + yld / (freq as f64)))
        }
        "ODDFPRICE" => {
            if !(8..=9).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let issue = eval_date_arg(host, &args[2])?;
            let first_coupon = eval_date_arg(host, &args[3])?;
            let rate = eval_num_arg(host, &args[4])?;
            let yld = eval_num_arg(host, &args[5])?;
            let redemption = eval_num_arg(host, &args[6])?;
            let freq = eval_freq_arg(host, &args[7])?;
            let basis = eval_basis_opt(host, args, 8)?;
            if rate < 0.0 || yld < 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let params = odd_first_params(
                settlement,
                maturity,
                issue,
                first_coupon,
                freq,
                basis,
                date1904,
            )?;
            let (price, _) = oddf_price_and_deriv(&params, rate, yld, redemption, freq)
                .ok_or(FormulaError::Num)?;
            finite_num_val(price)
        }
        "ODDFYIELD" => {
            if !(8..=9).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let issue = eval_date_arg(host, &args[2])?;
            let first_coupon = eval_date_arg(host, &args[3])?;
            let rate = eval_num_arg(host, &args[4])?;
            let pr = eval_num_arg(host, &args[5])?;
            let redemption = eval_num_arg(host, &args[6])?;
            let freq = eval_freq_arg(host, &args[7])?;
            let basis = eval_basis_opt(host, args, 8)?;
            if rate < 0.0 || pr <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let params = odd_first_params(
                settlement,
                maturity,
                issue,
                first_coupon,
                freq,
                basis,
                date1904,
            )?;
            let guess = rate.max(0.05);
            let yld = solve_yield(pr, freq, guess, |y| {
                oddf_price_and_deriv(&params, rate, y, redemption, freq)
            })?;
            finite_num_val(yld)
        }
        "ODDLPRICE" => {
            if !(7..=8).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let last_interest = eval_date_arg(host, &args[2])?;
            let rate = eval_num_arg(host, &args[3])?;
            let yld = eval_num_arg(host, &args[4])?;
            let redemption = eval_num_arg(host, &args[5])?;
            let freq = eval_freq_arg(host, &args[6])?;
            let basis = eval_basis_opt(host, args, 7)?;
            if rate < 0.0 || yld < 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let params =
                odd_last_params(settlement, maturity, last_interest, freq, basis, date1904)?;
            let freq_f = freq as f64;
            let c = 100.0 * rate / freq_f;
            let den = 1.0 + (yld / freq_f) * params.t_dsc;
            if den <= 0.0 {
                return Err(FormulaError::Num);
            }
            let price = (redemption + c * params.t_dm) / den - c * params.t_a;
            finite_num_val(price)
        }
        "ODDLYIELD" => {
            if !(7..=8).contains(&args.len()) {
                return Err(FormulaError::Value);
            }
            let settlement = eval_date_arg(host, &args[0])?;
            let maturity = eval_date_arg(host, &args[1])?;
            let last_interest = eval_date_arg(host, &args[2])?;
            let rate = eval_num_arg(host, &args[3])?;
            let pr = eval_num_arg(host, &args[4])?;
            let redemption = eval_num_arg(host, &args[5])?;
            let freq = eval_freq_arg(host, &args[6])?;
            let basis = eval_basis_opt(host, args, 7)?;
            if rate < 0.0 || pr <= 0.0 || redemption <= 0.0 {
                return Err(FormulaError::Num);
            }
            let params =
                odd_last_params(settlement, maturity, last_interest, freq, basis, date1904)?;
            let freq_f = freq as f64;
            let c = 100.0 * rate / freq_f;
            let den = pr + c * params.t_a;
            if den <= 0.0 || params.t_dsc <= 0.0 {
                return Err(FormulaError::Num);
            }
            let num = (redemption + c * params.t_dm) - den;
            finite_num_val((num / den) * (freq_f / params.t_dsc))
        }

        _ => Err(FormulaError::Name),
    }
}
