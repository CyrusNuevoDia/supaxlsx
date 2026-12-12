use std::f64::consts::{PI, SQRT_2};

use super::functions::{
    EvalHost, clamp_range, coerce_to_bool, coerce_to_number, eval_num_arg, eval_num_arg_opt,
    for_each_arg_scalar_sparse, for_each_scalar, num_val,
};
use super::types::{ArrayVal, Ast, FormulaError, FormulaScalar, FormulaValue};

/// Shifted single-pass variance/SSD accumulator.
/// Immune to catastrophic cancellation on `[1e9+1, 1e9+2, 1e9+3]` with zero divisions in the inner loop.
#[derive(Default)]
pub(super) struct ShiftedMoments {
    pub count: usize,
    shift: f64,
    sum_d: f64,
    sum_d2: f64,
}

impl ShiftedMoments {
    #[inline]
    pub fn push(&mut self, x: f64) {
        if self.count == 0 {
            self.shift = x;
            self.count = 1;
            return;
        }
        self.count += 1;
        let d = x - self.shift;
        self.sum_d += d;
        self.sum_d2 += d * d;
    }

    #[inline]
    pub fn mean(&self) -> f64 {
        self.shift + self.sum_d / (self.count as f64)
    }

    #[inline]
    pub fn ssd(&self) -> f64 {
        if self.count <= 1 {
            return 0.0;
        }
        (self.sum_d2 - (self.sum_d * self.sum_d) / (self.count as f64)).max(0.0)
    }
}

#[derive(Default)]
struct ShiftedPaired {
    count: usize,
    sx: f64,
    sy: f64,
    sum_dx: f64,
    sum_dy: f64,
    sum_dx2: f64,
    sum_dy2: f64,
    sum_dxy: f64,
}

impl ShiftedPaired {
    #[inline]
    fn push(&mut self, x: f64, y: f64) {
        if self.count == 0 {
            self.sx = x;
            self.sy = y;
            self.count = 1;
            return;
        }
        self.count += 1;
        let dx = x - self.sx;
        let dy = y - self.sy;
        self.sum_dx += dx;
        self.sum_dy += dy;
        self.sum_dx2 += dx * dx;
        self.sum_dy2 += dy * dy;
        self.sum_dxy += dx * dy;
    }

    #[inline]
    fn finish(&self) -> (f64, f64, f64, f64, f64) {
        let n = self.count as f64;
        let inv_n = 1.0 / n;
        let mx = self.sx + self.sum_dx * inv_n;
        let my = self.sy + self.sum_dy * inv_n;
        let sxx = (self.sum_dx2 - self.sum_dx * self.sum_dx * inv_n).max(0.0);
        let syy = (self.sum_dy2 - self.sum_dy * self.sum_dy * inv_n).max(0.0);
        let sxy = self.sum_dxy - self.sum_dx * self.sum_dy * inv_n;
        (mx, my, sxx, syy, sxy)
    }
}

pub(super) fn for_each_stat_number<F>(
    host: &mut dyn EvalHost,
    args: &[Ast],
    include_all: bool,
    mut f: F,
) -> Result<(), FormulaError>
where
    F: FnMut(f64) -> Result<(), FormulaError>,
{
    for a in args {
        for_each_arg_scalar_sparse(host, a, |v, from_range| {
            if let FormulaScalar::Error(e) = v {
                return Err(*e);
            }
            match v {
                FormulaScalar::Empty => {}
                FormulaScalar::Number(n) => {
                    if !n.is_finite() {
                        return Err(FormulaError::Num);
                    }
                    f(*n)?;
                }
                FormulaScalar::Bool(b) => {
                    if include_all || !from_range {
                        f(if *b { 1.0 } else { 0.0 })?;
                    }
                }
                FormulaScalar::Str(_) => {
                    if include_all {
                        if from_range {
                            f(0.0)?;
                        } else {
                            f(coerce_to_number(v)?)?;
                        }
                    } else if !from_range {
                        f(coerce_to_number(v)?)?;
                    }
                }
                FormulaScalar::Error(e) => return Err(*e),
            }
            Ok(())
        })?;
    }
    Ok(())
}

pub(super) fn collect_stat_numbers(
    host: &mut dyn EvalHost,
    args: &[Ast],
    include_all: bool,
) -> Result<Vec<f64>, FormulaError> {
    let mut vals = Vec::new();
    for_each_stat_number(host, args, include_all, |x| {
        vals.push(x);
        Ok(())
    })?;
    Ok(vals)
}

pub(super) fn collect_range_numbers(
    host: &mut dyn EvalHost,
    arg: &Ast,
) -> Result<Vec<f64>, FormulaError> {
    let mut vals = Vec::new();
    for_each_arg_scalar_sparse(host, arg, |v, _| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        if let FormulaScalar::Number(n) = v {
            if !n.is_finite() {
                return Err(FormulaError::Num);
            }
            vals.push(*n);
        }
        Ok(())
    })?;
    Ok(vals)
}

/// Shifted-mean two-pass `(mean, sum_of_squared_deviations)`.
/// Immune to catastrophic cancellation on inputs like `[1e9+1, 1e9+2, 1e9+3]`.
pub(super) fn mean_and_ssd(vals: &[f64]) -> (f64, f64) {
    let n = vals.len() as f64;
    let shift = vals[0];
    let mean = shift + vals.iter().map(|&x| x - shift).sum::<f64>() / n;
    let ssd = vals
        .iter()
        .map(|&x| {
            let d = x - mean;
            d * d
        })
        .sum::<f64>();
    (mean, ssd)
}

pub(super) fn percentile_inc_select(vals: &mut [f64], k: f64) -> Result<f64, FormulaError> {
    if vals.is_empty() || !(0.0..=1.0).contains(&k) {
        return Err(FormulaError::Num);
    }
    let n = vals.len();
    if n == 1 {
        return Ok(vals[0]);
    }
    let idx = k * ((n - 1) as f64);
    let lo = idx.floor() as usize;
    let hi = idx.ceil() as usize;
    let frac = idx - (lo as f64);
    let (_, lo_val, after) = vals.select_nth_unstable_by(lo, |a, b| a.total_cmp(b));
    let v_lo = *lo_val;
    if lo == hi {
        return Ok(v_lo);
    }
    let v_hi = after.iter().copied().fold(f64::INFINITY, f64::min);
    Ok(v_lo + frac * (v_hi - v_lo))
}

pub(super) fn percentile_exc_select(vals: &mut [f64], k: f64) -> Result<f64, FormulaError> {
    let n = vals.len();
    if n == 0 || k <= 0.0 || k >= 1.0 {
        return Err(FormulaError::Num);
    }
    let pos = k * ((n + 1) as f64);
    if pos < 1.0 || pos > (n as f64) {
        return Err(FormulaError::Num);
    }
    let lo = (pos.floor() as usize) - 1;
    let hi = (pos.ceil() as usize) - 1;
    let frac = pos - pos.floor();
    let (_, lo_val, after) = vals.select_nth_unstable_by(lo, |a, b| a.total_cmp(b));
    let v_lo = *lo_val;
    if lo == hi {
        return Ok(v_lo);
    }
    let v_hi = after.iter().copied().fold(f64::INFINITY, f64::min);
    Ok(v_lo + frac * (v_hi - v_lo))
}

pub(super) fn mode_single(vals: &[f64]) -> Result<f64, FormulaError> {
    if vals.is_empty() {
        return Err(FormulaError::Na);
    }
    let mut best_val = 0.0;
    let mut best_cnt = 1usize;
    let mut seen: Vec<(u64, f64, usize)> = Vec::new();
    for &v in vals {
        let bits = (if v == 0.0 { 0.0 } else { v }).to_bits();
        if let Some(entry) = seen.iter_mut().find(|e| e.0 == bits) {
            entry.2 += 1;
        } else {
            seen.push((bits, v, 1));
        }
    }
    for (_, v, cnt) in seen {
        if cnt > best_cnt {
            best_cnt = cnt;
            best_val = v;
        }
    }
    if best_cnt <= 1 {
        Err(FormulaError::Na)
    } else {
        Ok(best_val)
    }
}

fn stream_paired_moments(
    host: &mut dyn EvalHost,
    arg_x: &Ast,
    arg_y: &Ast,
) -> Result<ShiftedPaired, FormulaError> {
    if let (Some(rx), Some(ry)) = (host.resolve_ref(arg_x), host.resolve_ref(arg_y)) {
        let crx = clamp_range(host, rx?);
        let cry = clamp_range(host, ry?);
        let mut sp = ShiftedPaired::default();
        host.for_each_range_pair_numbers(crx, cry, &mut |x, y| {
            sp.push(x, y);
            Ok(())
        })?;
        return Ok(sp);
    }
    let mut a1 = Vec::new();
    let mut a2 = Vec::new();
    for_each_scalar(host, arg_x, |v| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        a1.push(v.clone());
        Ok(())
    })?;
    for_each_scalar(host, arg_y, |v| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        a2.push(v.clone());
        Ok(())
    })?;
    if a1.len() != a2.len() {
        return Err(FormulaError::Na);
    }
    let mut sp = ShiftedPaired::default();
    for (v1, v2) in a1.iter().zip(a2.iter()) {
        if let (FormulaScalar::Number(x), FormulaScalar::Number(y)) = (v1, v2) {
            if !x.is_finite() || !y.is_finite() {
                return Err(FormulaError::Num);
            }
            sp.push(*x, *y);
        }
    }
    Ok(sp)
}

/// High-precision complementary error function `erfc(x)` using Cody's (1969) rational Chebyshev approximation.
/// Accurate to ~1e-15 across the entire IEEE 754 f64 domain.
#[allow(clippy::excessive_precision)]
fn erfc_high_prec(x: f64) -> f64 {
    let ax = x.abs();
    if ax < 0.46875 {
        // Compute erf(x) directly, then 1 - erf(x)
        const A: [f64; 5] = [
            3.161_123_743_870_565_6e0,
            1.138_641_541_510_501_6e2,
            3.774_852_376_853_020_2e2,
            3.209_377_589_138_469_5e3,
            1.857_777_061_846_031_5e-1,
        ];
        const B: [f64; 4] = [
            2.360_129_095_234_412_1e1,
            2.440_246_379_344_441_7e2,
            1.282_616_526_077_372_3e3,
            2.844_236_833_439_170_6e3,
        ];
        let z2 = x * x;
        let mut xnum = A[4] * z2;
        let mut xden = z2;
        for i in 0..3 {
            xnum = (xnum + A[i]) * z2;
            xden = (xden + B[i]) * z2;
        }
        let erf_val = x * (xnum + A[3]) / (xden + B[3]);
        return 1.0 - erf_val;
    }

    let res = if ax <= 4.0 {
        const C: [f64; 9] = [
            5.641_884_969_886_700_9e-1,
            8.883_149_794_388_375_9e0,
            6.611_919_063_714_162_9e1,
            2.986_351_381_974_001_3e2,
            8.819_522_212_417_690_9e2,
            1.712_047_612_634_070_6e3,
            2.051_078_377_826_071_5e3,
            1.230_339_354_797_997_3e3,
            2.153_115_354_744_038_5e-8,
        ];
        const D: [f64; 8] = [
            1.574_492_611_070_983_5e1,
            1.176_939_508_913_124_9e2,
            5.371_811_018_620_098_6e2,
            1.621_389_574_566_690_2e3,
            3.290_799_235_733_459_6e3,
            4.362_619_090_143_247_2e3,
            3.439_367_674_143_721_6e3,
            1.230_339_354_803_749_4e3,
        ];
        let mut xnum = C[8] * ax;
        let mut xden = ax;
        for i in 0..7 {
            xnum = (xnum + C[i]) * ax;
            xden = (xden + D[i]) * ax;
        }
        let r = (xnum + C[7]) / (xden + D[7]);
        let ysq = (ax * 16.0).trunc() / 16.0;
        let del = (ax - ysq) * (ax + ysq);
        (-ysq * ysq).exp() * (-del).exp() * r
    } else if ax < 26.543 {
        const P: [f64; 6] = [
            3.053_266_349_612_323_4e-1,
            3.603_448_999_498_044_4e-1,
            1.257_817_261_112_292_5e-1,
            1.608_378_514_874_227_7e-2,
            6.587_491_615_298_378_0e-4,
            1.631_538_713_730_209_8e-2,
        ];
        const Q: [f64; 5] = [
            2.568_520_192_289_822_4e0,
            1.872_952_849_923_460_5e0,
            5.279_051_029_514_284_1e-1,
            6.051_834_131_244_131_9e-2,
            2.335_204_976_268_691_9e-3,
        ];
        let z2 = 1.0 / (ax * ax);
        let mut xnum = P[5] * z2;
        let mut xden = z2;
        for i in 0..4 {
            xnum = (xnum + P[i]) * z2;
            xden = (xden + Q[i]) * z2;
        }
        let r = z2 * (xnum + P[4]) / (xden + Q[4]);
        let inv_sqrt_pi = 0.564_189_583_547_756_3;
        let r = (inv_sqrt_pi - r) / ax;
        let ysq = (ax * 16.0).trunc() / 16.0;
        let del = (ax - ysq) * (ax + ysq);
        (-ysq * ysq).exp() * (-del).exp() * r
    } else {
        0.0
    };

    if x < 0.0 { 2.0 - res } else { res }
}

#[inline]
fn norm_s_pdf(z: f64) -> f64 {
    (-0.5 * z * z).exp() / (2.0 * PI).sqrt()
}

#[inline]
fn norm_s_cdf(z: f64) -> f64 {
    0.5 * erfc_high_prec(-z / SQRT_2)
}

/// Acklam rational approximation + Halley refinement for `NORM.S.INV`.
#[allow(clippy::excessive_precision)]
fn norm_s_inv(p: f64) -> Result<f64, FormulaError> {
    if p <= 0.0 || p >= 1.0 || !p.is_finite() {
        return Err(FormulaError::Num);
    }
    const A: [f64; 6] = [
        -3.969_683_028_665_376e1,
        2.209_460_984_245_205e2,
        -2.759_285_104_469_687e2,
        1.383_577_518_672_690e2,
        -3.066_479_806_614_716e1,
        2.506_628_277_459_239e0,
    ];
    const B: [f64; 5] = [
        -5.447_609_879_822_406e1,
        1.615_858_368_580_409e2,
        -1.556_989_798_598_866e2,
        6.680_131_188_771_972e1,
        -1.328_068_155_288_572e1,
    ];
    const C: [f64; 6] = [
        -7.784_894_002_430_293e-3,
        -3.223_964_580_411_365e-1,
        -2.400_758_277_161_838e0,
        -2.549_732_539_343_734e0,
        4.374_664_141_464_968e0,
        2.938_163_982_698_783e0,
    ];
    const D: [f64; 4] = [
        7.784_695_709_041_462e-3,
        3.224_671_290_700_398e-1,
        2.445_134_137_142_996e0,
        3.754_408_661_907_416e0,
    ];

    let p_low = 0.02425;
    let p_high = 1.0 - p_low;
    let mut x = if p < p_low {
        let q = (-2.0 * p.ln()).sqrt();
        (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    } else if p <= p_high {
        let q = p - 0.5;
        let r = q * q;
        (((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q
            / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1.0)
    } else {
        let q = (-2.0 * (1.0 - p).ln()).sqrt();
        -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    };

    // Halley refinement step for full f64 precision
    let e = norm_s_cdf(x) - p;
    let pdf = norm_s_pdf(x);
    if pdf > 0.0 {
        let u = e / pdf;
        x -= u / (1.0 + 0.5 * x * u);
    }
    Ok(x)
}

fn combin_calc(n: i64, k: i64) -> Result<f64, FormulaError> {
    if n < 0 || k < 0 || k > n {
        return Err(FormulaError::Num);
    }
    let kk = k.min(n - k);
    let mut res = 1.0_f64;
    for i in 0..kk {
        res = res * ((n - i) as f64) / ((i + 1) as f64);
        if !res.is_finite() {
            return Err(FormulaError::Num);
        }
    }
    Ok(res.round())
}

pub(super) fn eval_stats_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Option<Result<FormulaValue, FormulaError>> {
    Some(match fn_name {
        "STDEV" | "STDEV.S" | "STDEVP" | "STDEV.P" | "STDEVA" | "STDEVPA" | "VAR" | "VAR.S"
        | "VARP" | "VAR.P" | "VARA" | "VARPA" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let include_all = matches!(fn_name, "STDEVA" | "STDEVPA" | "VARA" | "VARPA");
            let is_pop = matches!(
                fn_name,
                "STDEVP" | "STDEV.P" | "STDEVPA" | "VARP" | "VAR.P" | "VARPA"
            );
            let is_stdev = fn_name.starts_with("STDEV");
            let mut sm = ShiftedMoments::default();
            if let Err(e) = for_each_stat_number(host, args, include_all, |x| {
                sm.push(x);
                Ok(())
            }) {
                return Some(Err(e));
            }
            let min_n = if is_pop { 1 } else { 2 };
            if sm.count < min_n {
                return Some(Err(FormulaError::Div0));
            }
            let denom = if is_pop {
                sm.count as f64
            } else {
                (sm.count - 1) as f64
            };
            let var = sm.ssd() / denom;
            Ok(num_val(if is_stdev { var.sqrt() } else { var }))
        }
        "AVEDEV" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            if args.iter().all(|a| host.resolve_ref(a).is_some()) {
                let mut sm = ShiftedMoments::default();
                if let Err(e) = for_each_stat_number(host, args, false, |x| {
                    sm.push(x);
                    Ok(())
                }) {
                    return Some(Err(e));
                }
                if sm.count == 0 {
                    return Some(Err(FormulaError::Num));
                }
                let mean = sm.mean();
                let mut sum_abs = 0.0;
                if let Err(e) = for_each_stat_number(host, args, false, |x| {
                    sum_abs += (x - mean).abs();
                    Ok(())
                }) {
                    return Some(Err(e));
                }
                return Some(Ok(num_val(sum_abs / (sm.count as f64))));
            }
            let vals = match collect_stat_numbers(host, args, false) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if vals.is_empty() {
                return Some(Err(FormulaError::Num));
            }
            let (mean, _) = mean_and_ssd(&vals);
            let sum_abs: f64 = vals.iter().map(|&x| (x - mean).abs()).sum();
            Ok(num_val(sum_abs / (vals.len() as f64)))
        }
        "DEVSQ" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let mut sm = ShiftedMoments::default();
            if let Err(e) = for_each_stat_number(host, args, false, |x| {
                sm.push(x);
                Ok(())
            }) {
                return Some(Err(e));
            }
            Ok(num_val(sm.ssd()))
        }
        "RANK" | "RANK.EQ" | "RANK.AVG" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let target = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let order = match eval_num_arg_opt(host, args, 2, 0.0) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let asc = order != 0.0;
            let mut better = 0usize;
            let mut ties = 0usize;
            if let Err(e) = for_each_arg_scalar_sparse(host, &args[1], |v, _| {
                if let FormulaScalar::Error(e) = v {
                    return Err(*e);
                }
                if let FormulaScalar::Number(n) = v {
                    if !n.is_finite() {
                        return Err(FormulaError::Num);
                    }
                    if (*n - target).abs() == 0.0 {
                        ties += 1;
                    } else if (asc && *n < target) || (!asc && *n > target) {
                        better += 1;
                    }
                }
                Ok(())
            }) {
                return Some(Err(e));
            }
            if ties == 0 {
                return Some(Err(FormulaError::Na));
            }
            if fn_name == "RANK.AVG" {
                Ok(num_val((better + 1) as f64 + ((ties - 1) as f64) * 0.5))
            } else {
                Ok(num_val((better + 1) as f64))
            }
        }
        "PERCENTILE" | "PERCENTILE.INC" | "PERCENTILE.EXC" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let mut vals = match collect_range_numbers(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let k = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let res = if fn_name == "PERCENTILE.EXC" {
                percentile_exc_select(&mut vals, k)
            } else {
                percentile_inc_select(&mut vals, k)
            };
            res.map(num_val)
        }
        "QUARTILE" | "QUARTILE.INC" | "QUARTILE.EXC" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let mut vals = match collect_range_numbers(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let q = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if fn_name == "QUARTILE.EXC" {
                if !(1..=3).contains(&q) {
                    return Some(Err(FormulaError::Num));
                }
                percentile_exc_select(&mut vals, (q as f64) / 4.0).map(num_val)
            } else {
                if !(0..=4).contains(&q) {
                    return Some(Err(FormulaError::Num));
                }
                percentile_inc_select(&mut vals, (q as f64) / 4.0).map(num_val)
            }
        }
        "PERCENTRANK" | "PERCENTRANK.INC" | "PERCENTRANK.EXC" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let mut vals = match collect_range_numbers(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let x = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sig = match eval_num_arg_opt(host, args, 2, 3.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if sig < 1 {
                return Some(Err(FormulaError::Num));
            }
            let n = vals.len();
            if n == 0 {
                return Some(Err(FormulaError::Num));
            }
            vals.sort_by(|a, b| a.total_cmp(b));
            if x < vals[0] || x > vals[n - 1] {
                return Some(Err(FormulaError::Na));
            }
            let is_exc = fn_name == "PERCENTRANK.EXC";
            let raw = if n == 1 {
                if is_exc { 0.5 } else { 1.0 }
            } else if let Some(idx) = vals.iter().position(|&v| v == x) {
                if is_exc {
                    ((idx + 1) as f64) / ((n + 1) as f64)
                } else {
                    (idx as f64) / ((n - 1) as f64)
                }
            } else {
                let hi = vals.partition_point(|&v| v < x);
                let lo = hi - 1;
                let t = (x - vals[lo]) / (vals[hi] - vals[lo]);
                if is_exc {
                    ((lo + 1) as f64 + t) / ((n + 1) as f64)
                } else {
                    (lo as f64 + t) / ((n - 1) as f64)
                }
            };
            let scale = 10.0_f64.powi(sig.min(15));
            let truncated = (raw * scale + 1e-12).floor() / scale;
            Ok(num_val(truncated))
        }
        "GEOMEAN" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let mut count = 0usize;
            let mut sum_ln = 0.0;
            if let Err(e) = for_each_stat_number(host, args, false, |v| {
                if v <= 0.0 {
                    return Err(FormulaError::Num);
                }
                count += 1;
                sum_ln += v.ln();
                Ok(())
            }) {
                return Some(Err(e));
            }
            if count == 0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val((sum_ln / (count as f64)).exp()))
        }
        "HARMEAN" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let mut count = 0usize;
            let mut sum_inv = 0.0;
            if let Err(e) = for_each_stat_number(host, args, false, |v| {
                if v <= 0.0 {
                    return Err(FormulaError::Num);
                }
                count += 1;
                sum_inv += 1.0 / v;
                Ok(())
            }) {
                return Some(Err(e));
            }
            if count == 0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val((count as f64) / sum_inv))
        }
        "TRIMMEAN" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let mut vals = match collect_range_numbers(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let pct = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let n = vals.len();
            if n == 0 || !(0.0..1.0).contains(&pct) {
                return Some(Err(FormulaError::Num));
            }
            vals.sort_by(|a, b| a.total_cmp(b));
            let trim = ((n as f64 * pct) / 2.0).floor() as usize;
            let slice = &vals[trim..n - trim];
            if slice.is_empty() {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val(slice.iter().sum::<f64>() / (slice.len() as f64)))
        }
        "MODE" | "MODE.SNGL" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let vals = match collect_stat_numbers(host, args, false) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            mode_single(&vals).map(num_val)
        }
        "CORREL" | "PEARSON" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let sp = match stream_paired_moments(host, &args[0], &args[1]) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            if sp.count < 2 {
                return Some(Err(FormulaError::Div0));
            }
            let (_, _, sxx, syy, sxy) = sp.finish();
            let denom = (sxx * syy).sqrt();
            if denom == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            Ok(num_val(sxy / denom))
        }
        "COVAR" | "COVARIANCE.P" | "COVARIANCE.S" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let sp = match stream_paired_moments(host, &args[0], &args[1]) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            let is_s = fn_name == "COVARIANCE.S";
            let min_n = if is_s { 2 } else { 1 };
            if sp.count < min_n {
                return Some(Err(FormulaError::Div0));
            }
            let (_, _, _, _, sxy) = sp.finish();
            let denom = if is_s {
                (sp.count - 1) as f64
            } else {
                sp.count as f64
            };
            Ok(num_val(sxy / denom))
        }
        "SLOPE" | "INTERCEPT" | "RSQ" | "STEYX" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            // Note: Excel signature is (known_y's, known_x's)
            let sp = match stream_paired_moments(host, &args[0], &args[1]) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            let min_n = if fn_name == "STEYX" { 3 } else { 2 };
            if sp.count < min_n {
                return Some(Err(FormulaError::Div0));
            }
            let (my, mx, syy, sxx, sxy) = sp.finish();
            if sxx == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            match fn_name {
                "SLOPE" => Ok(num_val(sxy / sxx)),
                "INTERCEPT" => Ok(num_val(my - (sxy / sxx) * mx)),
                "RSQ" => {
                    if syy == 0.0 {
                        return Some(Err(FormulaError::Div0));
                    }
                    let r = sxy / (sxx * syy).sqrt();
                    Ok(num_val(r * r))
                }
                "STEYX" => {
                    let sse = (syy - (sxy * sxy) / sxx).max(0.0);
                    Ok(num_val((sse / ((sp.count - 2) as f64)).sqrt()))
                }
                _ => unreachable!(),
            }
        }
        "FORECAST" | "FORECAST.LINEAR" => {
            if args.len() != 3 {
                return Some(Err(FormulaError::Value));
            }
            let x_val = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sp = match stream_paired_moments(host, &args[1], &args[2]) {
                Ok(p) => p,
                Err(e) => return Some(Err(e)),
            };
            if sp.count < 2 {
                return Some(Err(FormulaError::Div0));
            }
            let (my, mx, _, sxx, sxy) = sp.finish();
            if sxx == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            let slope = sxy / sxx;
            let intercept = my - slope * mx;
            Ok(num_val(intercept + slope * x_val))
        }
        "STANDARDIZE" => {
            if args.len() != 3 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mean = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sd = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if sd <= 0.0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val((x - mean) / sd))
        }
        "NORM.DIST" | "NORMDIST" => {
            if args.len() != 4 {
                return Some(Err(FormulaError::Value));
            }
            let x = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mean = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sd = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sc = host.eval_expr(&args[3]).into_scalar();
            let cum = match coerce_to_bool(&sc) {
                Ok(b) => b,
                Err(e) => return Some(Err(e)),
            };
            if sd <= 0.0 {
                return Some(Err(FormulaError::Num));
            }
            let z = (x - mean) / sd;
            if cum {
                Ok(num_val(norm_s_cdf(z)))
            } else {
                Ok(num_val(norm_s_pdf(z) / sd))
            }
        }
        "NORM.S.DIST" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let z = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sc = host.eval_expr(&args[1]).into_scalar();
            let cum = match coerce_to_bool(&sc) {
                Ok(b) => b,
                Err(e) => return Some(Err(e)),
            };
            Ok(num_val(if cum { norm_s_cdf(z) } else { norm_s_pdf(z) }))
        }
        "NORMSDIST" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let z = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            Ok(num_val(norm_s_cdf(z)))
        }
        "NORM.INV" | "NORMINV" => {
            if args.len() != 3 {
                return Some(Err(FormulaError::Value));
            }
            let p = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mean = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let sd = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if sd <= 0.0 {
                return Some(Err(FormulaError::Num));
            }
            norm_s_inv(p).map(|z| num_val(mean + sd * z))
        }
        "NORM.S.INV" | "NORMSINV" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let p = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            norm_s_inv(p).map(num_val)
        }
        "COMBIN" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let k = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            combin_calc(n, k).map(num_val)
        }
        "COMBINA" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let k = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            if n < 0 || k < 0 {
                return Some(Err(FormulaError::Num));
            }
            if n == 0 && k == 0 {
                return Some(Ok(num_val(1.0)));
            }
            if n == 0 {
                return Some(Err(FormulaError::Num));
            }
            combin_calc(n + k - 1, k).map(num_val)
        }
        "PERMUT" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let k = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            if n < 0 || k < 0 || k > n {
                return Some(Err(FormulaError::Num));
            }
            let mut res = 1.0_f64;
            for i in 0..k {
                res *= (n - i) as f64;
                if !res.is_finite() {
                    return Some(Err(FormulaError::Num));
                }
            }
            Ok(num_val(res))
        }
        "PERMUTATIONA" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            let k = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            if n < 0.0 || k < 0.0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val(n.powf(k)))
        }
        "FACTDOUBLE" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            if n < 0 {
                return Some(Err(FormulaError::Num));
            }
            let mut res = 1.0_f64;
            let mut k = n;
            while k > 1 {
                res *= k as f64;
                if !res.is_finite() {
                    return Some(Err(FormulaError::Num));
                }
                k -= 2;
            }
            Ok(num_val(res))
        }
        "SKEW" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let vals = match collect_stat_numbers(host, args, false) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let n = vals.len();
            if n < 3 {
                return Some(Err(FormulaError::Div0));
            }
            let (mean, ssd) = mean_and_ssd(&vals);
            let sd = (ssd / ((n - 1) as f64)).sqrt();
            if sd == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            let sum3: f64 = vals.iter().map(|&x| ((x - mean) / sd).powi(3)).sum();
            let nf = n as f64;
            Ok(num_val((nf / ((nf - 1.0) * (nf - 2.0))) * sum3))
        }
        "KURT" => {
            if args.is_empty() {
                return Some(Err(FormulaError::Value));
            }
            let vals = match collect_stat_numbers(host, args, false) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let n = vals.len();
            if n < 4 {
                return Some(Err(FormulaError::Div0));
            }
            let (mean, ssd) = mean_and_ssd(&vals);
            let sd = (ssd / ((n - 1) as f64)).sqrt();
            if sd == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            let sum4: f64 = vals.iter().map(|&x| ((x - mean) / sd).powi(4)).sum();
            let nf = n as f64;
            let term1 = (nf * (nf + 1.0)) / ((nf - 1.0) * (nf - 2.0) * (nf - 3.0)) * sum4;
            let term2 = (3.0 * (nf - 1.0) * (nf - 1.0)) / ((nf - 2.0) * (nf - 3.0));
            Ok(num_val(term1 - term2))
        }
        "FREQUENCY" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let data = match collect_range_numbers(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let bins = match collect_range_numbers(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mut indexed_bins: Vec<(f64, usize)> = bins
                .iter()
                .copied()
                .enumerate()
                .map(|(i, b)| (b, i))
                .collect();
            indexed_bins.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut counts = vec![0usize; bins.len() + 1];
            for &x in &data {
                let pos = indexed_bins.partition_point(|&(b, _)| b < x);
                if pos < indexed_bins.len() {
                    counts[indexed_bins[pos].1] += 1;
                } else {
                    counts[bins.len()] += 1;
                }
            }
            let rows = counts.len();
            let items = counts
                .into_iter()
                .map(|c| FormulaScalar::Number(c as f64))
                .collect();
            Ok(FormulaValue::Array(ArrayVal {
                rows,
                cols: 1,
                items,
            }))
        }
        _ => return None,
    })
}
