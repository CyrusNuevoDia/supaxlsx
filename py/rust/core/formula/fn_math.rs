use std::f64::consts::PI;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use super::fn_stats::{ShiftedMoments, mode_single, percentile_exc_select, percentile_inc_select};
use super::functions::{
    EvalHost, check_array_dims, clamp_range, coerce_to_number, eval_num_arg, eval_num_arg_opt,
    eval_str_arg, for_each_scalar, get_matrix, num_val, str_val,
};
use super::types::{ArrayVal, Ast, FormulaError, FormulaScalar, FormulaValue};

const BIT48_MAX: u64 = (1u64 << 48) - 1;

static RNG_STATE: AtomicU64 = AtomicU64::new(0);

fn next_rand_f64() -> f64 {
    let mut cur = RNG_STATE.load(Ordering::Relaxed);
    if cur == 0 {
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9E37_79B9_7F4A_7C15);
        cur = seed ^ 0xA076_1D64_78BD_642F;
        if cur == 0 {
            cur = 0x9E37_79B9_7F4A_7C15;
        }
    }
    loop {
        let mut x = cur;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        match RNG_STATE.compare_exchange_weak(cur, x, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => {
                let mixed = x.wrapping_mul(0x2545_F491_4F6C_DD1D);
                return ((mixed >> 11) as f64) * (1.0 / ((1u64 << 53) as f64));
            }
            Err(actual) => cur = actual,
        }
    }
}

fn gcd_u128(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

fn collect_nonneg_ints(host: &mut dyn EvalHost, args: &[Ast]) -> Result<Vec<u128>, FormulaError> {
    let mut out = Vec::new();
    for a in args {
        for_each_scalar(host, a, |v| {
            if let FormulaScalar::Error(e) = v {
                return Err(*e);
            }
            if matches!(v, FormulaScalar::Empty) {
                return Ok(());
            }
            let n = coerce_to_number(v)?;
            if n < 0.0 || n > 9_007_199_254_740_991.0 {
                return Err(FormulaError::Num);
            }
            out.push(n.trunc() as u128);
            Ok(())
        })?;
    }
    Ok(out)
}

fn collect_paired_for_sumx(
    host: &mut dyn EvalHost,
    a1: &Ast,
    a2: &Ast,
) -> Result<(Vec<f64>, Vec<f64>), FormulaError> {
    let mut v1 = Vec::new();
    let mut v2 = Vec::new();
    for_each_scalar(host, a1, |v| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        v1.push(v.clone());
        Ok(())
    })?;
    for_each_scalar(host, a2, |v| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        v2.push(v.clone());
        Ok(())
    })?;
    if v1.len() != v2.len() {
        return Err(FormulaError::Na);
    }
    let mut xs = Vec::with_capacity(v1.len());
    let mut ys = Vec::with_capacity(v1.len());
    for (s1, s2) in v1.iter().zip(v2.iter()) {
        if let (FormulaScalar::Number(x), FormulaScalar::Number(y)) = (s1, s2) {
            xs.push(*x);
            ys.push(*y);
        }
    }
    Ok((xs, ys))
}

fn read_numeric_matrix(
    host: &mut dyn EvalHost,
    arg: &Ast,
) -> Result<(usize, usize, Vec<f64>), FormulaError> {
    let m = get_matrix(host, arg)?;
    let rows = m.rows();
    let cols = m.cols();
    if rows == 0 || cols == 0 {
        return Err(FormulaError::Value);
    }
    let total = check_array_dims(rows, cols)?;
    let mut out = Vec::with_capacity(total);
    for r in 0..rows {
        for c in 0..cols {
            let sc = m.get(host, r, c);
            match sc {
                FormulaScalar::Error(e) => return Err(e),
                FormulaScalar::Number(n) if n.is_finite() => out.push(n),
                _ => return Err(FormulaError::Value),
            }
        }
    }
    Ok((rows, cols, out))
}

fn matrix_det(n: usize, mut a: Vec<f64>) -> Result<f64, FormulaError> {
    let mut det = 1.0_f64;
    for col in 0..n {
        let mut pivot_row = col;
        let mut max_abs = a[col * n + col].abs();
        for r in (col + 1)..n {
            let v = a[r * n + col].abs();
            if v > max_abs {
                max_abs = v;
                pivot_row = r;
            }
        }
        if max_abs < 1e-15 {
            return Ok(0.0);
        }
        if pivot_row != col {
            for c in col..n {
                a.swap(col * n + c, pivot_row * n + c);
            }
            det = -det;
        }
        let pivot = a[col * n + col];
        det *= pivot;
        for r in (col + 1)..n {
            let factor = a[r * n + col] / pivot;
            for c in (col + 1)..n {
                a[r * n + c] -= factor * a[col * n + c];
            }
        }
    }
    if det.is_finite() {
        Ok(det)
    } else {
        Err(FormulaError::Num)
    }
}

fn matrix_inverse(n: usize, a: Vec<f64>) -> Result<Vec<f64>, FormulaError> {
    let mut aug = vec![0.0_f64; n * 2 * n];
    for r in 0..n {
        for c in 0..n {
            aug[r * 2 * n + c] = a[r * n + c];
        }
        aug[r * 2 * n + n + r] = 1.0;
    }
    for col in 0..n {
        let mut pivot_row = col;
        let mut max_abs = aug[col * 2 * n + col].abs();
        for r in (col + 1)..n {
            let v = aug[r * 2 * n + col].abs();
            if v > max_abs {
                max_abs = v;
                pivot_row = r;
            }
        }
        if max_abs < 1e-12 {
            return Err(FormulaError::Num);
        }
        if pivot_row != col {
            for c in 0..(2 * n) {
                aug.swap(col * 2 * n + c, pivot_row * 2 * n + c);
            }
        }
        let pivot = aug[col * 2 * n + col];
        for c in 0..(2 * n) {
            aug[col * 2 * n + c] /= pivot;
        }
        for r in 0..n {
            if r == col {
                continue;
            }
            let factor = aug[r * 2 * n + col];
            if factor != 0.0 {
                for c in 0..(2 * n) {
                    aug[r * 2 * n + c] -= factor * aug[col * 2 * n + c];
                }
            }
        }
    }
    let mut inv = Vec::with_capacity(n * n);
    for r in 0..n {
        for c in 0..n {
            let v = aug[r * 2 * n + n + c];
            if !v.is_finite() {
                return Err(FormulaError::Num);
            }
            inv.push(if v == 0.0 { 0.0 } else { v });
        }
    }
    Ok(inv)
}

fn formula_is_nested_agg(formula: &str) -> bool {
    let t = formula.trim_start().trim_start_matches('=').trim_start();
    let up = t.as_bytes();
    (up.len() >= 9 && up[..9].eq_ignore_ascii_case(b"SUBTOTAL("))
        || (up.len() >= 10 && up[..10].eq_ignore_ascii_case(b"AGGREGATE("))
}

fn eval_aggregate(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() < 3 {
        return Err(FormulaError::Value);
    }
    let fn_num = eval_num_arg(host, &args[0])?.trunc() as i32;
    let opts = eval_num_arg(host, &args[1])?.trunc() as i32;
    if !(1..=19).contains(&fn_num) || !(0..=7).contains(&opts) {
        return Err(FormulaError::Num);
    }
    let ignore_nested = matches!(opts, 0..=3);
    let ignore_errors = matches!(opts, 2 | 3 | 6 | 7);

    let is_k_fn = fn_num >= 14;
    let ref_args = if is_k_fn {
        if args.len() != 4 {
            return Err(FormulaError::Value);
        }
        &args[2..3]
    } else {
        &args[2..]
    };

    let needs_vec = fn_num >= 12;
    let mut nums: Vec<f64> = Vec::new();
    let mut non_empty_count = 0usize;
    let mut num_count = 0usize;
    let mut sum = 0.0_f64;
    let mut prod = 1.0_f64;
    let mut max_v = f64::NEG_INFINITY;
    let mut min_v = f64::INFINITY;
    let mut moments = ShiftedMoments::default();
    let use_moments = matches!(fn_num, 7 | 8 | 10 | 11);

    let mut accept = |cell: &FormulaScalar| -> Result<(), FormulaError> {
        match cell {
            FormulaScalar::Empty => {}
            FormulaScalar::Error(e) => {
                if !ignore_errors {
                    return Err(*e);
                }
            }
            FormulaScalar::Number(n) => {
                non_empty_count += 1;
                if needs_vec {
                    nums.push(*n);
                } else {
                    num_count += 1;
                    if use_moments {
                        moments.push(*n);
                    } else {
                        sum += *n;
                        prod *= *n;
                        if *n > max_v {
                            max_v = *n;
                        }
                        if *n < min_v {
                            min_v = *n;
                        }
                    }
                }
            }
            _ => {
                non_empty_count += 1;
            }
        }
        Ok(())
    };

    for a in ref_args {
        if let Some(res) = host.resolve_ref(a) {
            let rr = res?;
            let cr = clamp_range(host, rr);
            if !ignore_nested {
                host.for_each_range_non_empty(cr, &mut accept)?;
            } else {
                for s in cr.sheet_start..=cr.sheet_end {
                    let (mr, mc) = host.get_used_bounds(s);
                    if mr < 0 || mc < 0 {
                        continue;
                    }
                    let r_end = cr.r1.min(mr as usize);
                    let c_end = cr.c1.min(mc as usize);
                    if r_end < cr.r0 || c_end < cr.c0 {
                        continue;
                    }
                    for r in cr.r0..=r_end {
                        for c in cr.c0..=c_end {
                            if let Some(f) = host.get_cell_formula(s, r, c)
                                && formula_is_nested_agg(f)
                            {
                                continue;
                            }
                            let cell = host.get_cell_scalar(s, r, c);
                            accept(&cell)?;
                        }
                    }
                }
            }
        } else {
            match host.eval_expr(a) {
                FormulaValue::Array(arr) => {
                    for item in &arr.items {
                        accept(item)?;
                    }
                }
                FormulaValue::Scalar(s) => accept(&s)?,
                FormulaValue::Lambda(_) => return Err(FormulaError::Value),
            }
        }
    }

    match fn_num {
        1 => {
            if num_count == 0 {
                Err(FormulaError::Div0)
            } else {
                Ok(num_val(sum / (num_count as f64)))
            }
        }
        2 => Ok(num_val(num_count as f64)),
        3 => Ok(num_val(non_empty_count as f64)),
        4 => Ok(num_val(if num_count == 0 { 0.0 } else { max_v })),
        5 => Ok(num_val(if num_count == 0 { 0.0 } else { min_v })),
        6 => Ok(num_val(if num_count == 0 { 0.0 } else { prod })),
        7 | 10 => {
            if moments.count < 2 {
                return Err(FormulaError::Div0);
            }
            let var = moments.ssd() / ((moments.count - 1) as f64);
            Ok(num_val(if fn_num == 7 { var.sqrt() } else { var }))
        }
        8 | 11 => {
            if moments.count == 0 {
                return Err(FormulaError::Div0);
            }
            let var = moments.ssd() / (moments.count as f64);
            Ok(num_val(if fn_num == 8 { var.sqrt() } else { var }))
        }
        9 => Ok(num_val(sum)),
        12 => {
            let n = nums.len();
            if n == 0 {
                return Err(FormulaError::Num);
            }
            let mid = n / 2;
            let (before, mid_val, _) = nums.select_nth_unstable_by(mid, |a, b| a.total_cmp(b));
            let med = if n % 2 == 1 {
                *mid_val
            } else {
                let prev = before.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                0.5 * (prev + *mid_val)
            };
            Ok(num_val(med))
        }
        13 => mode_single(&nums).map(num_val),
        14 | 15 => {
            let k = eval_num_arg(host, &args[3])?.trunc() as isize;
            if k < 1 || (k as usize) > nums.len() {
                return Err(FormulaError::Num);
            }
            let idx = if fn_num == 14 {
                nums.len() - (k as usize)
            } else {
                (k as usize) - 1
            };
            let (_, val, _) = nums.select_nth_unstable_by(idx, |a, b| a.total_cmp(b));
            Ok(num_val(*val))
        }
        16 | 18 => {
            let k = eval_num_arg(host, &args[3])?;
            if fn_num == 16 {
                percentile_inc_select(&mut nums, k).map(num_val)
            } else {
                percentile_exc_select(&mut nums, k).map(num_val)
            }
        }
        17 | 19 => {
            let q = eval_num_arg(host, &args[3])?.trunc() as i32;
            if fn_num == 17 {
                if !(0..=4).contains(&q) {
                    return Err(FormulaError::Num);
                }
                percentile_inc_select(&mut nums, (q as f64) / 4.0).map(num_val)
            } else {
                if !(1..=3).contains(&q) {
                    return Err(FormulaError::Num);
                }
                percentile_exc_select(&mut nums, (q as f64) / 4.0).map(num_val)
            }
        }
        _ => Err(FormulaError::Num),
    }
}

fn format_base(mut n: u64, radix: u32, min_len: usize) -> String {
    const DIGITS: &[u8; 36] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let mut buf = Vec::new();
    if n == 0 {
        buf.push(b'0');
    } else {
        let r = radix as u64;
        while n > 0 {
            buf.push(DIGITS[(n % r) as usize]);
            n /= r;
        }
        buf.reverse();
    }
    while buf.len() < min_len {
        buf.insert(0, b'0');
    }
    String::from_utf8(buf).unwrap_or_default()
}

fn pad_radix_str(s: String, places: Option<usize>, max_len: usize) -> Result<String, FormulaError> {
    if let Some(p) = places {
        if p > max_len || p < s.len() {
            return Err(FormulaError::Num);
        }
        let mut out = String::with_capacity(p);
        for _ in 0..(p - s.len()) {
            out.push('0');
        }
        out.push_str(&s);
        Ok(out)
    } else {
        Ok(s)
    }
}

fn roman_calc(mut n: i32, form: i32) -> Result<String, FormulaError> {
    if !(0..=3999).contains(&n) || !(0..=4).contains(&form) {
        return Err(FormulaError::Value);
    }
    if n == 0 {
        return Ok(String::new());
    }
    // Progressive subtraction tables matching Excel ROMAN(n, form) for form 0..=4
    const TABLE: &[(i32, &str, i32)] = &[
        (1000, "M", 0),
        (999, "IM", 4),
        (995, "VM", 3),
        (990, "XM", 2),
        (950, "LM", 1),
        (900, "CM", 0),
        (500, "D", 0),
        (499, "ID", 4),
        (495, "VD", 3),
        (490, "XD", 2),
        (450, "LD", 1),
        (400, "CD", 0),
        (100, "C", 0),
        (99, "IC", 4),
        (95, "VC", 3),
        (90, "XC", 0),
        (50, "L", 0),
        (49, "IL", 4),
        (45, "VL", 3),
        (40, "XL", 0),
        (10, "X", 0),
        (9, "IX", 0),
        (5, "V", 0),
        (4, "IV", 0),
        (1, "I", 0),
    ];
    let mut out = String::new();
    for &(val, sym, min_form) in TABLE {
        if form >= min_form {
            while n >= val {
                out.push_str(sym);
                n -= val;
            }
        }
    }
    Ok(out)
}

fn arabic_calc(raw: &str) -> Result<f64, FormulaError> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(0.0);
    }
    let (neg, body) = if let Some(rest) = s.strip_prefix('-') {
        (true, rest)
    } else {
        (false, s)
    };
    if body.is_empty() {
        return Err(FormulaError::Value);
    }
    let mut vals = Vec::with_capacity(body.len());
    for b in body.bytes() {
        let v = match b.to_ascii_uppercase() {
            b'I' => 1i64,
            b'V' => 5,
            b'X' => 10,
            b'L' => 50,
            b'C' => 100,
            b'D' => 500,
            b'M' => 1000,
            _ => return Err(FormulaError::Value),
        };
        vals.push(v);
    }
    let mut total = 0i64;
    let mut i = 0usize;
    while i < vals.len() {
        if i + 1 < vals.len() && vals[i] < vals[i + 1] {
            total -= vals[i];
        } else {
            total += vals[i];
        }
        i += 1;
    }
    Ok(if neg { -(total as f64) } else { total as f64 })
}

fn eval_bit48_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<u64, FormulaError> {
    let n = eval_num_arg(host, ast)?;
    if n < 0.0 || n > (BIT48_MAX as f64) || n.fract() != 0.0 {
        return Err(FormulaError::Num);
    }
    Ok(n as u64)
}

pub(super) fn eval_math_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Option<Result<FormulaValue, FormulaError>> {
    Some(match fn_name {
        "ASIN" | "ACOS" | "ATAN" | "SINH" | "COSH" | "TANH" | "ASINH" | "ACOSH" | "ATANH"
        | "COT" | "CSC" | "SEC" | "EVEN" | "ODD" | "SQRTPI" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let res = match fn_name {
                "ASIN" => {
                    if !(-1.0..=1.0).contains(&x) {
                        return Some(Err(FormulaError::Num));
                    }
                    x.asin()
                }
                "ACOS" => {
                    if !(-1.0..=1.0).contains(&x) {
                        return Some(Err(FormulaError::Num));
                    }
                    x.acos()
                }
                "ATAN" => x.atan(),
                "SINH" => x.sinh(),
                "COSH" => x.cosh(),
                "TANH" => x.tanh(),
                "ASINH" => x.asinh(),
                "ACOSH" => {
                    if x < 1.0 {
                        return Some(Err(FormulaError::Num));
                    }
                    x.acosh()
                }
                "ATANH" => {
                    if x <= -1.0 || x >= 1.0 {
                        return Some(Err(FormulaError::Num));
                    }
                    x.atanh()
                }
                "COT" => {
                    let s = x.sin();
                    if s.abs() < 1e-15 {
                        return Some(Err(FormulaError::Div0));
                    }
                    x.cos() / s
                }
                "CSC" => {
                    let s = x.sin();
                    if s.abs() < 1e-15 {
                        return Some(Err(FormulaError::Div0));
                    }
                    1.0 / s
                }
                "SEC" => {
                    let c = x.cos();
                    if c.abs() < 1e-15 {
                        return Some(Err(FormulaError::Div0));
                    }
                    1.0 / c
                }
                "EVEN" => {
                    if x == 0.0 {
                        0.0
                    } else {
                        let sign = if x < 0.0 { -1.0 } else { 1.0 };
                        let mut c = x.abs().ceil();
                        if (c as i64) % 2 != 0 {
                            c += 1.0;
                        }
                        sign * c
                    }
                }
                "ODD" => {
                    if x == 0.0 {
                        1.0
                    } else {
                        let sign = if x < 0.0 { -1.0 } else { 1.0 };
                        let mut c = x.abs().ceil();
                        if (c as i64) % 2 == 0 {
                            c += 1.0;
                        }
                        sign * c
                    }
                }
                "SQRTPI" => {
                    if x < 0.0 {
                        return Some(Err(FormulaError::Num));
                    }
                    (x * PI).sqrt()
                }
                _ => unreachable!(),
            };
            Ok(num_val(res))
        }
        "ATAN2" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let y = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if x == 0.0 && y == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            Ok(num_val(y.atan2(x)))
        }
        "GCD" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let vals = match collect_nonneg_ints(host, args) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mut g = 0u128;
            for v in vals {
                g = gcd_u128(g, v);
            }
            Ok(num_val(g as f64))
        }
        "LCM" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let vals = match collect_nonneg_ints(host, args) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mut l = 1u128;
            for v in vals {
                if v == 0 {
                    return Some(Ok(num_val(0.0)));
                }
                let g = gcd_u128(l, v);
                l = match (l / g).checked_mul(v) {
                    Some(prod) => prod,
                    None => return Some(Err(FormulaError::Num)),
                };
            }
            Ok(num_val(l as f64))
        }
        "QUOTIENT" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let num = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let den = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if den == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            Ok(num_val((num / den).trunc()))
        }
        "ISO.CEILING" | "CEILING.PRECISE" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sig = match eval_num_arg_opt(host, args, 1, 1.0) {
                Ok(v) => v.abs(),
                Err(e) => return Some(Err(e)),
            };
            if sig == 0.0 {
                return Some(Ok(num_val(0.0)));
            }
            Ok(num_val((x / sig).ceil() * sig))
        }
        "FLOOR.PRECISE" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sig = match eval_num_arg_opt(host, args, 1, 1.0) {
                Ok(v) => v.abs(),
                Err(e) => return Some(Err(e)),
            };
            if sig == 0.0 {
                return Some(Ok(num_val(0.0)));
            }
            Ok(num_val((x / sig).floor() * sig))
        }
        "SUMX2MY2" | "SUMX2PY2" | "SUMXMY2" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let (xs, ys) = match collect_paired_for_sumx(host, &args[0], &args[1]) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            let sum: f64 = xs
                .iter()
                .zip(ys.iter())
                .map(|(&x, &y)| match fn_name {
                    "SUMX2MY2" => x * x - y * y,
                    "SUMX2PY2" => x * x + y * y,
                    _ => (x - y) * (x - y),
                })
                .sum();
            Ok(num_val(sum))
        }
        "SERIESSUM" => {
            if args.len() != 4 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let n = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let m = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mut coeffs = Vec::new();
            if let Err(e) = for_each_scalar(host, &args[3], |v| {
                if let FormulaScalar::Error(err) = v {
                    return Err(*err);
                }
                if let FormulaScalar::Number(c) = v {
                    coeffs.push(*c);
                }
                Ok(())
            }) {
                return Some(Err(e));
            }
            let mut total = 0.0;
            for (i, &c) in coeffs.iter().enumerate() {
                total += c * x.powf(n + (i as f64) * m);
            }
            Ok(num_val(total))
        }
        "MULTINOMIAL" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let vals = match collect_nonneg_ints(host, args) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mut res = 1.0_f64;
            let mut total = 0u128;
            for v in vals {
                for j in 1..=v {
                    total += 1;
                    res = res * (total as f64) / (j as f64);
                    if !res.is_finite() {
                        return Some(Err(FormulaError::Num));
                    }
                }
            }
            Ok(num_val(res.round()))
        }
        "MMULT" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let (r1, c1, a) = match read_numeric_matrix(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let (r2, c2, b) = match read_numeric_matrix(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if c1 != r2 {
                return Some(Err(FormulaError::Value));
            }
            let total = match check_array_dims(r1, c2) {
                Ok(t) => t,
                Err(e) => return Some(Err(e)),
            };
            let mut out = vec![0.0_f64; total];
            for i in 0..r1 {
                let a_row = &a[i * c1..(i + 1) * c1];
                let out_row = &mut out[i * c2..(i + 1) * c2];
                for (k, &aik) in a_row.iter().enumerate() {
                    if aik == 0.0 {
                        continue;
                    }
                    let b_row = &b[k * c2..(k + 1) * c2];
                    for (dst, &bkj) in out_row.iter_mut().zip(b_row.iter()) {
                        *dst += aik * bkj;
                    }
                }
            }
            let items = out
                .into_iter()
                .map(|sum| FormulaScalar::Number(if sum == 0.0 { 0.0 } else { sum }))
                .collect();
            Ok(FormulaValue::Array(ArrayVal {
                rows: r1,
                cols: c2,
                items,
            }))
        }
        "MDETERM" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let (r, c, a) = match read_numeric_matrix(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if r != c {
                return Some(Err(FormulaError::Value));
            }
            matrix_det(r, a).map(num_val)
        }
        "MINVERSE" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let (r, c, a) = match read_numeric_matrix(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if r != c {
                return Some(Err(FormulaError::Value));
            }
            matrix_inverse(r, a).map(|inv| {
                FormulaValue::Array(ArrayVal {
                    rows: r,
                    cols: r,
                    items: inv.into_iter().map(FormulaScalar::Number).collect(),
                })
            })
        }
        "AGGREGATE" => eval_aggregate(host, args),
        "BASE" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            let radix = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            let min_len = match eval_num_arg_opt(host, args, 2, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if n < 0.0
                || n >= 9_007_199_254_740_992.0
                || !(2..=36).contains(&radix)
                || !(0..=255).contains(&min_len)
            {
                return Some(Err(FormulaError::Num));
            }
            Ok(str_val(format_base(
                n as u64,
                radix as u32,
                min_len as usize,
            )))
        }
        "DECIMAL" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let text = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let radix = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as u32,
                Err(e) => return Some(Err(e)),
            };
            if !(2..=36).contains(&radix) {
                return Some(Err(FormulaError::Num));
            }
            let trimmed = text.trim();
            if trimmed.is_empty() || trimmed.len() > 255 {
                return Some(Err(FormulaError::Num));
            }
            let mut acc = 0.0_f64;
            for b in trimmed.bytes() {
                let d = match b {
                    b'0'..=b'9' => (b - b'0') as u32,
                    b'a'..=b'z' => (b - b'a' + 10) as u32,
                    b'A'..=b'Z' => (b - b'A' + 10) as u32,
                    _ => return Some(Err(FormulaError::Num)),
                };
                if d >= radix {
                    return Some(Err(FormulaError::Num));
                }
                acc = acc * (radix as f64) + (d as f64);
            }
            Ok(num_val(acc))
        }
        "BIN2DEC" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v.trim().to_owned(),
                Err(e) => return Some(Err(e)),
            };
            if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| b == b'0' || b == b'1') {
                return Some(Err(FormulaError::Num));
            }
            let raw = i64::from_str_radix(&s, 2).map_err(|_| FormulaError::Num);
            raw.map(|v| {
                let signed = if s.len() == 10 && s.starts_with('1') {
                    v - (1i64 << 10)
                } else {
                    v
                };
                num_val(signed as f64)
            })
        }
        "DEC2BIN" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let places = if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let p = match eval_num_arg(host, a) {
                    Ok(v) => v.trunc() as i64,
                    Err(e) => return Some(Err(e)),
                };
                if p <= 0 || p > 10 {
                    return Some(Err(FormulaError::Num));
                }
                Some(p as usize)
            } else {
                None
            };
            if !(-512..=511).contains(&n) {
                return Some(Err(FormulaError::Num));
            }
            if n < 0 {
                Ok(str_val(format!("{:010b}", (n + 1024) as u64)))
            } else {
                pad_radix_str(format!("{n:b}"), places, 10).map(str_val)
            }
        }
        "HEX2DEC" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v.trim().to_ascii_uppercase(),
                Err(e) => return Some(Err(e)),
            };
            if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Some(Err(FormulaError::Num));
            }
            let raw = i64::from_str_radix(&s, 16).map_err(|_| FormulaError::Num);
            raw.map(|v| {
                let first = s.as_bytes()[0];
                let neg = s.len() == 10 && (b'8'..=b'9').contains(&first)
                    || (s.len() == 10 && (b'A'..=b'F').contains(&first));
                let signed = if neg { v - (1i64 << 40) } else { v };
                num_val(signed as f64)
            })
        }
        "DEC2HEX" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let places = if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let p = match eval_num_arg(host, a) {
                    Ok(v) => v.trunc() as i64,
                    Err(e) => return Some(Err(e)),
                };
                if p <= 0 || p > 10 {
                    return Some(Err(FormulaError::Num));
                }
                Some(p as usize)
            } else {
                None
            };
            const MIN_H: i64 = -(1i64 << 39);
            const MAX_H: i64 = (1i64 << 39) - 1;
            if !(MIN_H..=MAX_H).contains(&n) {
                return Some(Err(FormulaError::Num));
            }
            if n < 0 {
                Ok(str_val(format!("{:010X}", (n as u64) & 0xFF_FFFF_FFFF)))
            } else {
                pad_radix_str(format!("{n:X}"), places, 10).map(str_val)
            }
        }
        "OCT2DEC" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v.trim().to_owned(),
                Err(e) => return Some(Err(e)),
            };
            if s.is_empty() || s.len() > 10 || !s.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
                return Some(Err(FormulaError::Num));
            }
            let raw = i64::from_str_radix(&s, 8).map_err(|_| FormulaError::Num);
            raw.map(|v| {
                let first = s.as_bytes()[0];
                let signed = if s.len() == 10 && first >= b'4' {
                    v - (1i64 << 30)
                } else {
                    v
                };
                num_val(signed as f64)
            })
        }
        "DEC2OCT" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let places = if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let p = match eval_num_arg(host, a) {
                    Ok(v) => v.trunc() as i64,
                    Err(e) => return Some(Err(e)),
                };
                if p <= 0 || p > 10 {
                    return Some(Err(FormulaError::Num));
                }
                Some(p as usize)
            } else {
                None
            };
            const MIN_O: i64 = -(1i64 << 29);
            const MAX_O: i64 = (1i64 << 29) - 1;
            if !(MIN_O..=MAX_O).contains(&n) {
                return Some(Err(FormulaError::Num));
            }
            if n < 0 {
                Ok(str_val(format!("{:010o}", (n as u64) & 0x3FFF_FFFF)))
            } else {
                pad_radix_str(format!("{n:o}"), places, 10).map(str_val)
            }
        }
        "ROMAN" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            let form = if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let sc = host.eval_expr(a).into_scalar();
                match sc {
                    FormulaScalar::Error(e) => return Some(Err(e)),
                    FormulaScalar::Bool(true) => 0,
                    FormulaScalar::Bool(false) => 4,
                    _ => match coerce_to_number(&sc) {
                        Ok(v) => v.trunc() as i32,
                        Err(e) => return Some(Err(e)),
                    },
                }
            } else {
                0
            };
            roman_calc(n, form).map(str_val)
        }
        "ARABIC" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            arabic_calc(&s).map(num_val)
        }
        "DELTA" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let a = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let b = match eval_num_arg_opt(host, args, 1, 0.0) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            Ok(num_val(if a == b { 1.0 } else { 0.0 }))
        }
        "GESTEP" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let a = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let step = match eval_num_arg_opt(host, args, 1, 0.0) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            Ok(num_val(if a >= step { 1.0 } else { 0.0 }))
        }
        "BITAND" | "BITOR" | "BITXOR" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let a = match eval_bit48_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let b = match eval_bit48_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let res = match fn_name {
                "BITAND" => a & b,
                "BITOR" => a | b,
                _ => a ^ b,
            };
            Ok(num_val(res as f64))
        }
        "BITLSHIFT" | "BITRSHIFT" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let a = match eval_bit48_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let shift = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if shift.abs() > 53 {
                return Some(Err(FormulaError::Num));
            }
            let left_amount = if fn_name == "BITLSHIFT" {
                shift
            } else {
                -shift
            };
            if left_amount >= 0 {
                let s = left_amount as u32;
                if a == 0 {
                    Ok(num_val(0.0))
                } else if s >= 48 {
                    Err(FormulaError::Num)
                } else {
                    let res = a << s;
                    if res > BIT48_MAX {
                        Err(FormulaError::Num)
                    } else {
                        Ok(num_val(res as f64))
                    }
                }
            } else {
                let s = (-left_amount) as u32;
                let res = if s >= 64 { 0 } else { a >> s };
                Ok(num_val(res as f64))
            }
        }
        "RAND" => {
            if !args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            Ok(num_val(next_rand_f64()))
        }
        "RANDBETWEEN" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let lo = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.ceil(),
                Err(e) => return Some(Err(e)),
            };
            let hi = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.floor(),
                Err(e) => return Some(Err(e)),
            };
            if lo > hi {
                return Some(Err(FormulaError::Num));
            }
            let span = hi - lo + 1.0;
            let pick = lo + (next_rand_f64() * span).floor();
            Ok(num_val(pick.min(hi)))
        }
        _ => return None,
    })
}
