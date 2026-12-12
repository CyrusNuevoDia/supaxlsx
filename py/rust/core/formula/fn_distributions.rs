use std::f64::consts::{PI, SQRT_2};

use super::fn_stats::{ShiftedMoments, collect_range_numbers, collect_stat_numbers};
use super::functions::{
    EvalHost, coerce_to_bool, coerce_to_number, eval_num_arg, eval_num_arg_opt, for_each_scalar,
    get_matrix, num_val,
};
use super::types::{ArrayVal, Ast, FormulaError, FormulaScalar, FormulaValue};

/// All 75 Excel distribution, hypothesis test, regression, and ETS function names.
pub const DISTRIBUTION_FN_NAMES: &[&str] = &[
    // Gamma / Beta / Chi-Sq (19)
    "GAMMA",
    "GAMMALN",
    "GAMMALN.PRECISE",
    "GAMMA.DIST",
    "GAMMADIST",
    "GAMMA.INV",
    "GAMMAINV",
    "BETA.DIST",
    "BETADIST",
    "BETA.INV",
    "BETAINV",
    "CHISQ.DIST",
    "CHISQ.DIST.RT",
    "CHIDIST",
    "CHISQ.INV",
    "CHISQ.INV.RT",
    "CHIINV",
    "CHISQ.TEST",
    "CHITEST",
    // Student's t / F (17)
    "T.DIST",
    "T.DIST.2T",
    "T.DIST.RT",
    "TDIST",
    "T.INV",
    "T.INV.2T",
    "TINV",
    "T.TEST",
    "TTEST",
    "F.DIST",
    "F.DIST.RT",
    "FDIST",
    "F.INV",
    "F.INV.RT",
    "FINV",
    "F.TEST",
    "FTEST",
    // Discrete & Continuous Distributions (19)
    "BINOM.DIST",
    "BINOMDIST",
    "BINOM.DIST.RANGE",
    "BINOM.INV",
    "CRITBINOM",
    "NEGBINOM.DIST",
    "NEGBINOMDIST",
    "HYPGEOM.DIST",
    "HYPGEOMDIST",
    "POISSON.DIST",
    "POISSON",
    "EXPON.DIST",
    "EXPONDIST",
    "WEIBULL.DIST",
    "WEIBULL",
    "LOGNORM.DIST",
    "LOGNORMDIST",
    "LOGNORM.INV",
    "LOGINV",
    // Normal Helpers & Inference (12)
    "PHI",
    "GAUSS",
    "CONFIDENCE",
    "CONFIDENCE.NORM",
    "CONFIDENCE.T",
    "FISHER",
    "FISHERINV",
    "Z.TEST",
    "ZTEST",
    "PROB",
    "SKEW.P",
    "MODE.MULT",
    // Regression & ETS (8)
    "LINEST",
    "LOGEST",
    "TREND",
    "GROWTH",
    "FORECAST.ETS",
    "FORECAST.ETS.CONFINT",
    "FORECAST.ETS.SEASONALITY",
    "FORECAST.ETS.STAT",
];

// =============================================================================
// Core Special Functions (Lanczos Gamma, Incomplete Gamma, Incomplete Beta,
// Cody erfc, Acklam+Halley Normal Inverse, Safeguarded Root-Finding)
// =============================================================================

const LANCZOS_G: f64 = 7.0;
#[allow(clippy::excessive_precision)]
const LANCZOS_COEFFS: [f64; 9] = [
    0.999_999_999_999_809_93,
    676.520_368_121_885_1,
    -1_259.139_216_722_402_8,
    771.323_428_777_653_13,
    -176.615_029_162_140_59,
    12.507_343_278_686_905,
    -0.138_571_095_265_720_12,
    9.984_369_578_019_571_6e-6,
    1.505_632_735_149_311_6e-7,
];

/// Log-gamma `ln(Gamma(x))` for `x > 0` via Lanczos (`g = 7`, 9 coefficients) with Euler reflection.
fn lgamma_pos(x: f64) -> f64 {
    if x < 0.5 {
        return (PI / (PI * x).sin()).ln() - lgamma_pos(1.0 - x);
    }
    let z = x - 1.0;
    let mut acc = LANCZOS_COEFFS[0];
    for (i, &c) in LANCZOS_COEFFS.iter().enumerate().skip(1) {
        acc += c / (z + i as f64);
    }
    let t = z + LANCZOS_G + 0.5;
    0.5 * (2.0 * PI).ln() + (z + 0.5) * t.ln() - t + acc.ln()
}

/// Real gamma function `Gamma(x)` with Euler reflection for `x < 0.5`.
fn gamma_fn(x: f64) -> Result<f64, FormulaError> {
    if !x.is_finite() {
        return Err(FormulaError::Num);
    }
    if x <= 0.0 && x == x.trunc() {
        return Err(FormulaError::Num);
    }
    let val = if x < 0.5 {
        let sin_px = (PI * x).sin();
        if sin_px == 0.0 {
            return Err(FormulaError::Num);
        }
        PI / (sin_px * lgamma_pos(1.0 - x).exp())
    } else {
        lgamma_pos(x).exp()
    };
    if !val.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(val)
}

#[inline]
fn log_comb(n: i64, k: i64) -> f64 {
    if k == 0 || k == n {
        return 0.0;
    }
    lgamma_pos((n + 1) as f64) - lgamma_pos((k + 1) as f64) - lgamma_pos((n - k + 1) as f64)
}

/// Regularized incomplete gamma `(P(a, x), Q(a, x))` where `P + Q = 1`.
/// Uses series expansion when `x < a + 1` and Modified Lentz continued fraction when `x >= a + 1`.
fn gamma_pq(a: f64, x: f64) -> (f64, f64) {
    if x <= 0.0 {
        return (0.0, 1.0);
    }
    let log_pref = -x + a * x.ln() - lgamma_pos(a);
    if x < a + 1.0 {
        let mut ap = a;
        let mut del = 1.0 / a;
        let mut sum = del;
        for _ in 0..1000 {
            ap += 1.0;
            del *= x / ap;
            sum += del;
            if del.abs() < sum.abs() * 1e-15 {
                break;
            }
        }
        let p = (sum * log_pref.exp()).clamp(0.0, 1.0);
        (p, (1.0 - p).clamp(0.0, 1.0))
    } else {
        const FPMIN: f64 = 1e-300;
        let mut b = x + 1.0 - a;
        let mut c = 1.0 / FPMIN;
        let mut d = 1.0 / b;
        let mut h = d;
        for i in 1..=1000 {
            let fi = i as f64;
            let an = -fi * (fi - a);
            b += 2.0;
            d = an * d + b;
            if d.abs() < FPMIN {
                d = FPMIN;
            }
            c = b + an / c;
            if c.abs() < FPMIN {
                c = FPMIN;
            }
            d = 1.0 / d;
            let del = d * c;
            h *= del;
            if (del - 1.0).abs() < 1e-15 {
                break;
            }
        }
        let q = (log_pref.exp() * h).clamp(0.0, 1.0);
        ((1.0 - q).clamp(0.0, 1.0), q)
    }
}

/// Lentz continued fraction for regularized incomplete beta `I_x(a, b)`.
fn betacf(a: f64, b: f64, x: f64) -> f64 {
    const FPMIN: f64 = 1e-300;
    let qab = a + b;
    let qap = a + 1.0;
    let qam = a - 1.0;
    let mut c = 1.0;
    let mut d = 1.0 - qab * x / qap;
    if d.abs() < FPMIN {
        d = FPMIN;
    }
    d = 1.0 / d;
    let mut h = d;
    for m in 1..=1000 {
        let mf = m as f64;
        let m2 = 2.0 * mf;
        let aa = mf * (b - mf) * x / ((qam + m2) * (a + m2));
        d = 1.0 + aa * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        h *= d * c;

        let aa = -(a + mf) * (qab + mf) * x / ((a + m2) * (qap + m2));
        d = 1.0 + aa * d;
        if d.abs() < FPMIN {
            d = FPMIN;
        }
        c = 1.0 + aa / c;
        if c.abs() < FPMIN {
            c = FPMIN;
        }
        d = 1.0 / d;
        let del = d * c;
        h *= del;
        if (del - 1.0).abs() < 1e-15 {
            break;
        }
    }
    h
}

/// Regularized incomplete beta function `I_x(a, b)` with symmetry transform.
fn betai(a: f64, b: f64, x: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    if x >= 1.0 {
        return 1.0;
    }
    let bt =
        (lgamma_pos(a + b) - lgamma_pos(a) - lgamma_pos(b) + a * x.ln() + b * (1.0 - x).ln()).exp();
    if x < (a + 1.0) / (a + b + 2.0) {
        (bt * betacf(a, b, x) / a).clamp(0.0, 1.0)
    } else {
        (1.0 - bt * betacf(b, a, 1.0 - x) / b).clamp(0.0, 1.0)
    }
}

/// High-precision complementary error function `erfc(x)` using Cody's (1969) Chebyshev rational approx.
#[allow(clippy::excessive_precision)]
fn erfc_high_prec(x: f64) -> f64 {
    let ax = x.abs();
    if ax < 0.46875 {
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
        return 1.0 - x * (xnum + A[3]) / (xden + B[3]);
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

/// Acklam rational approximation + Halley refinement for standard normal quantile.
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
    let e = norm_s_cdf(x) - p;
    let pdf = norm_s_pdf(x);
    if pdf > 0.0 {
        let u = e / pdf;
        x -= u / (1.0 + 0.5 * x * u);
    }
    Ok(x)
}

/// Safeguarded Newton-Raphson + bisection solver for monotonically increasing `f(x) = target`.
fn invert_increasing<F, DF>(target: f64, mut lo: f64, mut hi: f64, mut x: f64, f: F, df: DF) -> f64
where
    F: Fn(f64) -> f64,
    DF: Fn(f64) -> f64,
{
    if !(x > lo && x < hi) {
        x = 0.5 * (lo + hi);
    }
    for _ in 0..120 {
        let fx = f(x) - target;
        if fx.abs() < 1e-14 || (hi - lo) <= 1e-13 * (1.0 + x.abs()) {
            return x;
        }
        if fx < 0.0 {
            lo = x;
        } else {
            hi = x;
        }
        let dfx = df(x);
        let next = if dfx.is_finite() && dfx > 1e-300 {
            x - fx / dfx
        } else {
            0.5 * (lo + hi)
        };
        if next.is_finite() && next > lo && next < hi {
            x = next;
        } else {
            x = 0.5 * (lo + hi);
        }
    }
    x
}

// =============================================================================
// Distribution Math Helpers
// =============================================================================

fn gamma_pdf_std(x: f64, alpha: f64) -> Result<f64, FormulaError> {
    if x < 0.0 || alpha <= 0.0 {
        return Err(FormulaError::Num);
    }
    if x == 0.0 {
        if (alpha - 1.0).abs() == 0.0 {
            return Ok(1.0);
        } else if alpha > 1.0 {
            return Ok(0.0);
        } else {
            return Err(FormulaError::Num);
        }
    }
    let val = ((alpha - 1.0) * x.ln() - x - lgamma_pos(alpha)).exp();
    if !val.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(val)
}

/// Inverse of standard Gamma CDF `P(alpha, x) = p` (or `Q(alpha, x) = q` when `upper` is true).
fn gamma_inv_std(prob: f64, alpha: f64, upper: bool) -> Result<f64, FormulaError> {
    if alpha <= 0.0 || !alpha.is_finite() || !prob.is_finite() {
        return Err(FormulaError::Num);
    }
    if upper {
        if prob <= 0.0 || prob > 1.0 {
            return Err(FormulaError::Num);
        }
        if prob == 1.0 {
            return Ok(0.0);
        }
    } else {
        if prob < 0.0 || prob >= 1.0 {
            return Err(FormulaError::Num);
        }
        if prob == 0.0 {
            return Ok(0.0);
        }
    }
    let p_lower = if upper { 1.0 - prob } else { prob };
    let z = norm_s_inv(p_lower.clamp(1e-15, 1.0 - 1e-15)).unwrap_or(0.0);
    let mut guess = if alpha > 0.5 {
        let a1 = 1.0 / (9.0 * alpha);
        let t = 1.0 - a1 + z * a1.sqrt();
        if t > 0.0 {
            alpha * t * t * t
        } else {
            alpha * 0.5
        }
    } else {
        (p_lower * alpha * lgamma_pos(alpha).exp()).powf(1.0 / alpha)
    };
    if !guess.is_finite() || guess <= 0.0 {
        guess = alpha.max(1e-6);
    }
    let eval_f = |x: f64| -> f64 {
        if upper {
            1.0 - gamma_pq(alpha, x).1
        } else {
            gamma_pq(alpha, x).0
        }
    };
    let target = if upper { 1.0 - prob } else { prob };
    let mut hi = guess.max(alpha + 1.0);
    while eval_f(hi) < target && hi < 1e150 {
        hi *= 2.0;
    }
    let lo = 0.0;
    let x = invert_increasing(target, lo, hi, guess, eval_f, |v| {
        gamma_pdf_std(v, alpha).unwrap_or(0.0)
    });
    if !x.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(x)
}

fn beta_pdf_unit(u: f64, a: f64, b: f64) -> Result<f64, FormulaError> {
    if u < 0.0 || u > 1.0 || a <= 0.0 || b <= 0.0 {
        return Err(FormulaError::Num);
    }
    if u == 0.0 {
        if a > 1.0 {
            return Ok(0.0);
        } else if (a - 1.0).abs() == 0.0 {
            return Ok(b);
        } else {
            return Err(FormulaError::Num);
        }
    }
    if u == 1.0 {
        if b > 1.0 {
            return Ok(0.0);
        } else if (b - 1.0).abs() == 0.0 {
            return Ok(a);
        } else {
            return Err(FormulaError::Num);
        }
    }
    let val = ((a - 1.0) * u.ln() + (b - 1.0) * (1.0 - u).ln() + lgamma_pos(a + b)
        - lgamma_pos(a)
        - lgamma_pos(b))
    .exp();
    if !val.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(val)
}

fn beta_inv_unit(p: f64, a: f64, b: f64) -> Result<f64, FormulaError> {
    if p <= 0.0 || p >= 1.0 || a <= 0.0 || b <= 0.0 || !p.is_finite() {
        return Err(FormulaError::Num);
    }
    let guess = a / (a + b);
    let u = invert_increasing(
        p,
        0.0,
        1.0,
        guess,
        |v| betai(a, b, v),
        |v| beta_pdf_unit(v, a, b).unwrap_or(0.0),
    );
    Ok(u)
}

fn t_pdf(x: f64, df: f64) -> f64 {
    let log_c = lgamma_pos(0.5 * (df + 1.0)) - lgamma_pos(0.5 * df) - 0.5 * (df * PI).ln();
    (log_c - 0.5 * (df + 1.0) * (1.0 + x * x / df).ln()).exp()
}

fn t_cdf(x: f64, df: f64) -> f64 {
    let u = df / (df + x * x);
    let ib = 0.5 * betai(0.5 * df, 0.5, u);
    if x >= 0.0 { 1.0 - ib } else { ib }
}

fn t_rt(x: f64, df: f64) -> f64 {
    let u = df / (df + x * x);
    let ib = 0.5 * betai(0.5 * df, 0.5, u);
    if x >= 0.0 { ib } else { 1.0 - ib }
}

fn t_2t(x: f64, df: f64) -> f64 {
    let u = df / (df + x * x);
    betai(0.5 * df, 0.5, u)
}

fn t_inv_2t(p: f64, df: f64) -> Result<f64, FormulaError> {
    if p <= 0.0 || p > 1.0 || df < 1.0 || !p.is_finite() || !df.is_finite() {
        return Err(FormulaError::Num);
    }
    if p == 1.0 {
        return Ok(0.0);
    }
    let u = beta_inv_unit(p, 0.5 * df, 0.5)?;
    let x = (df * (1.0 - u) / u).sqrt();
    if !x.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(x)
}

fn f_pdf(x: f64, d1: f64, d2: f64) -> Result<f64, FormulaError> {
    if x < 0.0 || d1 < 1.0 || d2 < 1.0 {
        return Err(FormulaError::Num);
    }
    if x == 0.0 {
        if (d1 - 2.0).abs() == 0.0 {
            return Ok(1.0);
        } else if d1 > 2.0 {
            return Ok(0.0);
        } else {
            return Err(FormulaError::Num);
        }
    }
    let log_val = lgamma_pos(0.5 * (d1 + d2)) - lgamma_pos(0.5 * d1) - lgamma_pos(0.5 * d2)
        + 0.5 * d1 * (d1 / d2).ln()
        + (0.5 * d1 - 1.0) * x.ln()
        - 0.5 * (d1 + d2) * (1.0 + d1 * x / d2).ln();
    let val = log_val.exp();
    if !val.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(val)
}

#[inline]
fn f_cdf(x: f64, d1: f64, d2: f64) -> f64 {
    if x <= 0.0 {
        return 0.0;
    }
    let u = (d1 * x) / (d1 * x + d2);
    betai(0.5 * d1, 0.5 * d2, u)
}

#[inline]
fn f_rt(x: f64, d1: f64, d2: f64) -> f64 {
    if x <= 0.0 {
        return 1.0;
    }
    let v = d2 / (d1 * x + d2);
    betai(0.5 * d2, 0.5 * d1, v)
}

fn binom_pmf(k: i64, n: i64, p: f64) -> f64 {
    if p == 0.0 {
        return if k == 0 { 1.0 } else { 0.0 };
    }
    if p == 1.0 {
        return if k == n { 1.0 } else { 0.0 };
    }
    (log_comb(n, k) + (k as f64) * p.ln() + ((n - k) as f64) * (1.0 - p).ln()).exp()
}

fn binom_cdf(k: i64, n: i64, p: f64) -> f64 {
    if k >= n {
        return 1.0;
    }
    if k < 0 {
        return 0.0;
    }
    if p == 0.0 {
        return 1.0;
    }
    if p == 1.0 {
        return 0.0;
    }
    betai((n - k) as f64, (k + 1) as f64, 1.0 - p)
}

// =============================================================================
// Argument Helpers
// =============================================================================

fn eval_bool_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<bool, FormulaError> {
    let s = host.eval_expr(ast).into_scalar();
    coerce_to_bool(&s)
}

fn eval_bool_arg_opt(
    host: &mut dyn EvalHost,
    args: &[Ast],
    idx: usize,
    def: bool,
) -> Result<bool, FormulaError> {
    if let Some(a) = args.get(idx)
        && !matches!(a, Ast::Lit(FormulaScalar::Empty))
    {
        return eval_bool_arg(host, a);
    }
    Ok(def)
}

fn collect_numeric_matrix(
    host: &mut dyn EvalHost,
    ast: &Ast,
) -> Result<(usize, usize, Vec<f64>), FormulaError> {
    let mat = get_matrix(host, ast)?;
    let rows = mat.rows();
    let cols = mat.cols();
    let mut vals = Vec::with_capacity(rows * cols);
    for r in 0..rows {
        for c in 0..cols {
            let s = mat.get(host, r, c);
            match s {
                FormulaScalar::Error(e) => return Err(e),
                FormulaScalar::Number(n) => {
                    if !n.is_finite() {
                        return Err(FormulaError::Num);
                    }
                    vals.push(n);
                }
                _ => return Err(FormulaError::Value),
            }
        }
    }
    Ok((rows, cols, vals))
}

fn collect_all_scalars(
    host: &mut dyn EvalHost,
    ast: &Ast,
) -> Result<Vec<FormulaScalar>, FormulaError> {
    let mut out = Vec::new();
    for_each_scalar(host, ast, |s| {
        if let FormulaScalar::Error(e) = s {
            return Err(*e);
        }
        out.push(s.clone());
        Ok(())
    })?;
    Ok(out)
}

// =============================================================================
// Linear Regression (Gauss-Jordan with Partial Pivoting): LINEST / LOGEST / TREND / GROWTH
// =============================================================================

/// Solves `(A^T A) beta = A^T y` and computes `(A^T A)^{-1}` via Gauss-Jordan with partial pivoting.
/// `a` is flat row-major of shape `n x k`.
/// Returns `(beta, diag_inv, rank)`.
fn solve_normal_equations(a: &[f64], n: usize, k: usize, y: &[f64]) -> (Vec<f64>, Vec<f64>, usize) {
    let stride = 2 * k + 1;
    // Build flat row-major augmented matrix [A^T A | A^T y | I_k] of size k x (2k + 1)
    let mut mat = vec![0.0_f64; k * stride];
    for i in 0..n {
        let row = &a[i * k..(i + 1) * k];
        let yi = y[i];
        for r in 0..k {
            let ar = row[r];
            let mrow = &mut mat[r * stride..(r + 1) * stride];
            for c in r..k {
                mrow[c] += ar * row[c];
            }
            mrow[k] += ar * yi;
        }
    }
    for r in 0..k {
        for c in (r + 1)..k {
            mat[c * stride + r] = mat[r * stride + c];
        }
        mat[r * stride + k + 1 + r] = 1.0;
    }

    let max_diag = (0..k)
        .map(|i| mat[i * stride + i].abs())
        .fold(0.0_f64, f64::max);
    let tol = 1e-12 * max_diag.max(1.0);
    let mut active = vec![false; k];
    let mut rank = 0usize;

    for col in 0..k {
        let mut piv_row = col;
        let mut piv_val = mat[col * stride + col].abs();
        for r in (col + 1)..k {
            let v = mat[r * stride + col].abs();
            if v > piv_val {
                piv_val = v;
                piv_row = r;
            }
        }
        if piv_val <= tol {
            continue;
        }
        if piv_row != col {
            let (head, tail) = mat.split_at_mut(piv_row * stride);
            let r_col = &mut head[col * stride..(col + 1) * stride];
            let r_piv = &mut tail[..stride];
            r_col.swap_with_slice(r_piv);
        }
        active[col] = true;
        rank += 1;
        let piv_start = col * stride;
        let piv = mat[piv_start + col];
        for entry in &mut mat[piv_start + col..piv_start + stride] {
            *entry /= piv;
        }
        // Eliminate rows above `col`
        if col > 0 {
            let (above, rest) = mat.split_at_mut(piv_start);
            let piv_tail = &rest[col..stride];
            for r in 0..col {
                let dst = &mut above[r * stride + col..(r + 1) * stride];
                let factor = dst[0];
                if factor != 0.0 {
                    for (d, &s) in dst.iter_mut().zip(piv_tail.iter()) {
                        *d -= factor * s;
                    }
                }
            }
        }
        // Eliminate rows below `col`
        if col + 1 < k {
            let (_, from_piv) = mat.split_at_mut(piv_start);
            let (piv_row_full, below) = from_piv.split_at_mut(stride);
            let piv_tail = &piv_row_full[col..stride];
            for r in 0..(k - col - 1) {
                let dst = &mut below[r * stride + col..(r + 1) * stride];
                let factor = dst[0];
                if factor != 0.0 {
                    for (d, &s) in dst.iter_mut().zip(piv_tail.iter()) {
                        *d -= factor * s;
                    }
                }
            }
        }
    }

    let mut beta = vec![0.0; k];
    let mut diag_inv = vec![0.0; k];
    for i in 0..k {
        if active[i] {
            beta[i] = mat[i * stride + k];
            diag_inv[i] = mat[i * stride + k + 1 + i].max(0.0);
        }
    }
    (beta, diag_inv, rank)
}

struct RegressionData {
    n: usize,
    p: usize,
    /// Flat row-major `n x p`: `x_obs[i * p + j]` is predictor `j` (0..p) for observation `i` (0..n).
    x_obs: Vec<f64>,
    y: Vec<f64>,
    /// True if `known_y` was a single row (1 x n) so predictors are rows of `known_x`.
    row_oriented: bool,
    /// Shape of `known_y` (useful when `new_x` is omitted in TREND/GROWTH).
    y_shape: (usize, usize),
}

fn parse_regression_inputs(
    host: &mut dyn EvalHost,
    arg_y: &Ast,
    arg_x: Option<&Ast>,
    log_y: bool,
) -> Result<RegressionData, FormulaError> {
    let (ry, cy, mut y) = collect_numeric_matrix(host, arg_y)?;
    let n = ry * cy;
    if n == 0 {
        return Err(FormulaError::Value);
    }
    if log_y {
        for v in &mut y {
            if *v <= 0.0 {
                return Err(FormulaError::Num);
            }
            *v = v.ln();
        }
    }

    let has_x = arg_x.is_some_and(|a| !matches!(a, Ast::Lit(FormulaScalar::Empty)));
    if !has_x {
        let x_obs = (1..=n).map(|i| i as f64).collect();
        return Ok(RegressionData {
            n,
            p: 1,
            x_obs,
            y,
            row_oriented: ry == 1 && cy > 1,
            y_shape: (ry, cy),
        });
    }

    let (rx, cx, xv) = collect_numeric_matrix(host, arg_x.unwrap())?;
    if ry == 1 && cy > 1 {
        if cx != cy {
            return Err(FormulaError::Ref);
        }
        let p = rx;
        let mut x_obs = vec![0.0; n * p];
        for j in 0..p {
            for i in 0..n {
                x_obs[i * p + j] = xv[j * cx + i];
            }
        }
        Ok(RegressionData {
            n,
            p,
            x_obs,
            y,
            row_oriented: true,
            y_shape: (ry, cy),
        })
    } else if cy == 1 {
        if rx != ry {
            return Err(FormulaError::Ref);
        }
        let p = cx;
        Ok(RegressionData {
            n,
            p,
            x_obs: xv,
            y,
            row_oriented: false,
            y_shape: (ry, cy),
        })
    } else {
        // 2D known_y: known_x must match exact shape (1 predictor)
        if rx != ry || cx != cy {
            return Err(FormulaError::Ref);
        }
        Ok(RegressionData {
            n,
            p: 1,
            x_obs: xv,
            y,
            row_oriented: false,
            y_shape: (ry, cy),
        })
    }
}

fn eval_linest_logest(
    host: &mut dyn EvalHost,
    args: &[Ast],
    is_log: bool,
) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 4 {
        return Err(FormulaError::Value);
    }
    let data = parse_regression_inputs(host, &args[0], args.get(1), is_log)?;
    let include_const = eval_bool_arg_opt(host, args, 2, true)?;
    let include_stats = eval_bool_arg_opt(host, args, 3, false)?;

    let k = data.p + if include_const { 1 } else { 0 };
    // Design matrix columns in Excel output order: [x_p, x_{p-1}, ..., x_1, (1)]
    let mut a = vec![0.0; data.n * k];
    for i in 0..data.n {
        let src = &data.x_obs[i * data.p..(i + 1) * data.p];
        let dst = &mut a[i * k..(i + 1) * k];
        for j in 0..data.p {
            dst[j] = src[data.p - 1 - j];
        }
        if include_const {
            dst[data.p] = 1.0;
        }
    }

    let (beta, diag_inv, rank) = solve_normal_equations(&a, data.n, k, &data.y);
    let cols = data.p + 1;

    let mut row0 = Vec::with_capacity(cols);
    for &bj in beta.iter().take(data.p) {
        let c = if is_log { bj.exp() } else { bj };
        row0.push(FormulaScalar::Number(c));
    }
    let b_val = if include_const {
        if is_log {
            beta[data.p].exp()
        } else {
            beta[data.p]
        }
    } else if is_log {
        1.0
    } else {
        0.0
    };
    row0.push(FormulaScalar::Number(b_val));

    if !include_stats {
        return Ok(FormulaValue::Array(ArrayVal {
            rows: 1,
            cols,
            items: row0,
        }));
    }

    // Compute residual and total sum of squares
    let mut ss_resid = 0.0;
    for i in 0..data.n {
        let row = &a[i * k..(i + 1) * k];
        let mut y_hat = 0.0;
        for j in 0..k {
            y_hat += row[j] * beta[j];
        }
        let d = data.y[i] - y_hat;
        ss_resid += d * d;
    }
    let ss_total = if include_const {
        let mean_y = data.y.iter().sum::<f64>() / (data.n as f64);
        data.y
            .iter()
            .map(|&v| (v - mean_y) * (v - mean_y))
            .sum::<f64>()
    } else {
        data.y.iter().map(|&v| v * v).sum::<f64>()
    };
    let ss_reg = (ss_total - ss_resid).max(0.0);
    let df = (data.n as isize) - (rank as isize);
    let r2 = if ss_total == 0.0 {
        1.0
    } else {
        (ss_reg / ss_total).clamp(0.0, 1.0)
    };
    let mse = if df > 0 {
        ss_resid / (df as f64)
    } else {
        f64::NAN
    };
    let se_y = if df > 0 {
        FormulaScalar::Number(mse.sqrt())
    } else {
        FormulaScalar::Error(FormulaError::Div0)
    };

    let df_reg = if include_const {
        rank.saturating_sub(1)
    } else {
        rank
    };
    let f_stat = if df > 0 && df_reg > 0 {
        if ss_resid <= 1e-30 {
            FormulaScalar::Error(FormulaError::Num)
        } else {
            FormulaScalar::Number((ss_reg / (df_reg as f64)) / mse)
        }
    } else {
        FormulaScalar::Error(FormulaError::Na)
    };

    let mut items = Vec::with_capacity(5 * cols);
    // Row 0: coefficients
    items.extend(row0);
    // Row 1: standard errors
    for &d in diag_inv.iter().take(data.p) {
        if df > 0 {
            items.push(FormulaScalar::Number((mse * d).sqrt()));
        } else {
            items.push(FormulaScalar::Error(FormulaError::Na));
        }
    }
    if include_const {
        if df > 0 {
            items.push(FormulaScalar::Number((mse * diag_inv[data.p]).sqrt()));
        } else {
            items.push(FormulaScalar::Error(FormulaError::Na));
        }
    } else {
        items.push(FormulaScalar::Error(FormulaError::Na));
    }
    // Row 2: r2, se_y, #N/A...
    items.push(FormulaScalar::Number(r2));
    items.push(se_y);
    for _ in 2..cols {
        items.push(FormulaScalar::Error(FormulaError::Na));
    }
    // Row 3: F, df, #N/A...
    items.push(f_stat);
    items.push(FormulaScalar::Number(df.max(0) as f64));
    for _ in 2..cols {
        items.push(FormulaScalar::Error(FormulaError::Na));
    }
    // Row 4: ss_reg, ss_resid, #N/A...
    items.push(FormulaScalar::Number(ss_reg));
    items.push(FormulaScalar::Number(ss_resid));
    for _ in 2..cols {
        items.push(FormulaScalar::Error(FormulaError::Na));
    }

    Ok(FormulaValue::Array(ArrayVal {
        rows: 5,
        cols,
        items,
    }))
}

fn eval_trend_growth(
    host: &mut dyn EvalHost,
    args: &[Ast],
    is_growth: bool,
) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 4 {
        return Err(FormulaError::Value);
    }
    let data = parse_regression_inputs(host, &args[0], args.get(1), is_growth)?;
    let include_const = eval_bool_arg_opt(host, args, 3, true)?;

    let k = data.p + if include_const { 1 } else { 0 };
    let (beta, _, _) = if include_const {
        let mut a = vec![0.0; data.n * k];
        for i in 0..data.n {
            let src = &data.x_obs[i * data.p..(i + 1) * data.p];
            let dst = &mut a[i * k..(i + 1) * k];
            dst[..data.p].copy_from_slice(src);
            dst[data.p] = 1.0;
        }
        solve_normal_equations(&a, data.n, k, &data.y)
    } else {
        solve_normal_equations(&data.x_obs, data.n, k, &data.y)
    };
    let b = if include_const { beta[data.p] } else { 0.0 };

    let has_new_x = args
        .get(2)
        .is_some_and(|ast| !matches!(ast, Ast::Lit(FormulaScalar::Empty)));

    let (out_rows, out_cols, preds): (usize, usize, Vec<f64>) = if !has_new_x {
        let mut ps = Vec::with_capacity(data.n);
        for i in 0..data.n {
            let row = &data.x_obs[i * data.p..(i + 1) * data.p];
            let mut v = b;
            for j in 0..data.p {
                v += beta[j] * row[j];
            }
            ps.push(if is_growth { v.exp() } else { v });
        }
        (data.y_shape.0, data.y_shape.1, ps)
    } else {
        let (rn, cn, nv) = collect_numeric_matrix(host, &args[2])?;
        if data.p == 1 {
            let ps = nv
                .into_iter()
                .map(|x| {
                    let v = b + beta[0] * x;
                    if is_growth { v.exp() } else { v }
                })
                .collect();
            (rn, cn, ps)
        } else if data.row_oriented {
            if rn != data.p {
                return Err(FormulaError::Ref);
            }
            let mut ps = Vec::with_capacity(cn);
            for i in 0..cn {
                let mut v = b;
                for j in 0..data.p {
                    v += beta[j] * nv[j * cn + i];
                }
                ps.push(if is_growth { v.exp() } else { v });
            }
            (1, cn, ps)
        } else {
            if cn != data.p {
                return Err(FormulaError::Ref);
            }
            let mut ps = Vec::with_capacity(rn);
            for i in 0..rn {
                let mut v = b;
                for j in 0..data.p {
                    v += beta[j] * nv[i * cn + j];
                }
                ps.push(if is_growth { v.exp() } else { v });
            }
            (rn, 1, ps)
        }
    };

    if out_rows == 1 && out_cols == 1 {
        return Ok(num_val(preds[0]));
    }
    Ok(FormulaValue::Array(ArrayVal {
        rows: out_rows,
        cols: out_cols,
        items: preds.into_iter().map(FormulaScalar::Number).collect(),
    }))
}

// =============================================================================
// FORECAST.ETS Family (Holt-Winters Additive Exponential Smoothing)
// =============================================================================

struct EtsSeries {
    t_start: f64,
    step: f64,
    y: Vec<f64>,
}

fn prepare_ets_series(
    host: &mut dyn EvalHost,
    arg_values: &Ast,
    arg_timeline: &Ast,
    data_completion: i64,
    aggregation: i64,
) -> Result<EtsSeries, FormulaError> {
    if data_completion != 0 && data_completion != 1 {
        return Err(FormulaError::Num);
    }
    if !(1..=7).contains(&aggregation) {
        return Err(FormulaError::Num);
    }
    let val_scalars = collect_all_scalars(host, arg_values)?;
    let time_scalars = collect_all_scalars(host, arg_timeline)?;
    if val_scalars.len() != time_scalars.len() || val_scalars.len() < 2 {
        return Err(FormulaError::Na);
    }

    let mut pairs: Vec<(f64, Option<f64>)> = Vec::with_capacity(val_scalars.len());
    for (ts, vs) in time_scalars.iter().zip(val_scalars.iter()) {
        let t = coerce_to_number(ts)?;
        let y_opt = match vs {
            FormulaScalar::Empty => None,
            FormulaScalar::Number(n) => {
                if !n.is_finite() {
                    return Err(FormulaError::Num);
                }
                Some(*n)
            }
            _ => return Err(FormulaError::Value),
        };
        pairs.push((t, y_opt));
    }

    // Sort by timeline ascending
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));

    // Aggregate duplicates
    let mut dedup: Vec<(f64, Option<f64>)> = Vec::with_capacity(pairs.len());
    let mut i = 0;
    while i < pairs.len() {
        let t0 = pairs[i].0;
        let mut group_vals = Vec::new();
        let mut count_all = 0usize;
        while i < pairs.len() && (pairs[i].0 - t0).abs() <= 1e-12 {
            if let Some(v) = pairs[i].1 {
                group_vals.push(v);
                count_all += 1;
            }
            i += 1;
        }
        let agg_val = if group_vals.is_empty() {
            None
        } else {
            let v = match aggregation {
                1 => group_vals.iter().sum::<f64>() / (group_vals.len() as f64), // AVERAGE
                2 => group_vals.len() as f64,                                    // COUNT
                3 => count_all as f64,                                           // COUNTA
                4 => group_vals.iter().copied().fold(f64::NEG_INFINITY, f64::max), // MAX
                5 => {
                    group_vals.sort_by(f64::total_cmp);
                    let m = group_vals.len();
                    if m % 2 == 1 {
                        group_vals[m / 2]
                    } else {
                        0.5 * (group_vals[m / 2 - 1] + group_vals[m / 2])
                    }
                }
                6 => group_vals.iter().copied().fold(f64::INFINITY, f64::min), // MIN
                7 => group_vals.iter().sum::<f64>(),                           // SUM
                _ => return Err(FormulaError::Num),
            };
            Some(v)
        };
        dedup.push((t0, agg_val));
    }

    if dedup.len() < 2 {
        return Err(FormulaError::Num);
    }

    // Detect regular step size (minimum positive gap / modal gap)
    let mut diffs: Vec<f64> = dedup
        .windows(2)
        .map(|w| w[1].0 - w[0].0)
        .filter(|&d| d > 1e-12)
        .collect();
    if diffs.is_empty() {
        return Err(FormulaError::Num);
    }
    diffs.sort_by(f64::total_cmp);
    // Find most frequent step within tolerance; fall back to smallest positive diff
    let mut best_step = diffs[0];
    let mut best_count = 0usize;
    let mut idx = 0;
    while idx < diffs.len() {
        let base = diffs[idx];
        let mut cnt = 0;
        while idx < diffs.len() && (diffs[idx] - base).abs() <= 1e-6 * base.max(1.0) {
            cnt += 1;
            idx += 1;
        }
        if cnt > best_count {
            best_count = cnt;
            best_step = base;
        }
    }
    let step = best_step;
    let t_start = dedup[0].0;
    let t_end = dedup[dedup.len() - 1].0;
    let n_slots_f = ((t_end - t_start) / step).round() + 1.0;
    if !n_slots_f.is_finite() || n_slots_f < 2.0 || n_slots_f > 100_000.0 {
        return Err(FormulaError::Num);
    }
    let n_slots = n_slots_f as usize;
    let mut grid: Vec<Option<f64>> = vec![None; n_slots];
    for &(t, y_opt) in &dedup {
        let slot = ((t - t_start) / step).round() as isize;
        if slot >= 0 && (slot as usize) < n_slots {
            grid[slot as usize] = y_opt;
        }
    }

    // Fill missing points
    let mut y = vec![0.0_f64; n_slots];
    if data_completion == 0 {
        for (i, slot) in grid.iter().enumerate() {
            y[i] = slot.unwrap_or(0.0);
        }
    } else {
        // Linear interpolation between nearest known points
        let mut prev_known: Option<usize> = None;
        for i in 0..n_slots {
            if let Some(v) = grid[i] {
                y[i] = v;
                if let Some(p) = prev_known {
                    if i > p + 1 {
                        let v0 = y[p];
                        let span = (i - p) as f64;
                        for (k, yk) in y.iter_mut().enumerate().take(i).skip(p + 1) {
                            *yk = v0 + (v - v0) * ((k - p) as f64) / span;
                        }
                    }
                } else {
                    for yk in y.iter_mut().take(i) {
                        *yk = v;
                    }
                }
                prev_known = Some(i);
            }
        }
        if let Some(p) = prev_known {
            for k in (p + 1)..n_slots {
                y[k] = y[p];
            }
        } else {
            return Err(FormulaError::Num);
        }
    }

    Ok(EtsSeries { t_start, step, y })
}

/// Detect seasonal period using autocorrelation on linearly detrended series.
fn detect_ets_seasonality(y: &[f64]) -> usize {
    let n = y.len();
    if n < 6 {
        return 0;
    }
    // Linear detrending so trend doesn't mask periodic autocorrelation
    let nf = n as f64;
    let mean_t = 0.5 * (nf - 1.0);
    let mean_y = y.iter().sum::<f64>() / nf;
    let mut sxx = 0.0;
    let mut sxy = 0.0;
    for (i, &yi) in y.iter().enumerate() {
        let dt = (i as f64) - mean_t;
        sxx += dt * dt;
        sxy += dt * (yi - mean_y);
    }
    let slope = if sxx > 0.0 { sxy / sxx } else { 0.0 };
    let intercept = mean_y - slope * mean_t;
    let detrended: Vec<f64> = y
        .iter()
        .enumerate()
        .map(|(i, &yi)| yi - (intercept + slope * (i as f64)))
        .collect();

    let denom: f64 = detrended.iter().map(|&v| v * v).sum();
    if denom <= 1e-24 {
        return 0;
    }

    let max_lag = (n / 2).min(256);
    if max_lag < 2 {
        return 0;
    }
    let mut acf = vec![0.0_f64; max_lag + 1];
    for lag in 1..=max_lag {
        let mut num = 0.0;
        let mut d1 = 0.0;
        let mut d2 = 0.0;
        for i in 0..(n - lag) {
            num += detrended[i] * detrended[i + lag];
            d1 += detrended[i] * detrended[i];
            d2 += detrended[i + lag] * detrended[i + lag];
        }
        let d = (d1 * d2).sqrt();
        acf[lag] = if d > 1e-24 { num / d } else { 0.0 };
    }

    // Find strongest local maximum for lag >= 2
    let mut max_r = 0.0_f64;
    for lag in 2..=max_lag {
        let left = acf[lag - 1];
        let right = if lag < max_lag { acf[lag + 1] } else { -1.0 };
        if acf[lag] >= left && acf[lag] >= right && acf[lag] > max_r {
            max_r = acf[lag];
        }
    }
    if max_r < 0.3 {
        return 0;
    }
    // Prefer the smallest fundamental lag achieving >= 95% of max_r
    for lag in 2..=max_lag {
        let left = acf[lag - 1];
        let right = if lag < max_lag { acf[lag + 1] } else { -1.0 };
        if acf[lag] >= left && acf[lag] >= right && acf[lag] >= 0.95 * max_r {
            return lag;
        }
    }
    0
}

struct EtsFit {
    alpha: f64,
    beta: f64,
    gamma: f64,
    period: usize,
    level: f64,
    trend: f64,
    seasonal: Vec<f64>,
    mase: f64,
    smape: f64,
    mae: f64,
    rmse: f64,
}

fn init_holt_winters(y: &[f64], m: usize) -> (bool, f64, f64, Vec<f64>) {
    let n = y.len();
    let seasonal_active = m >= 2 && n >= 2 * m;
    if seasonal_active {
        let mf = m as f64;
        let mean1 = y[..m].iter().sum::<f64>() / mf;
        let mean2 = y[m..2 * m].iter().sum::<f64>() / mf;
        let b0 = (mean2 - mean1) / mf;
        let half_m_minus_1 = 0.5 * ((m - 1) as f64);
        let mut s: Vec<f64> = (0..m)
            .map(|j| {
                let offset = b0 * ((j as f64) - half_m_minus_1);
                let d1 = y[j] - (mean1 + offset);
                let d2 = y[m + j] - (mean2 + offset);
                0.5 * (d1 + d2)
            })
            .collect();
        let s_mean = s.iter().sum::<f64>() / mf;
        for v in &mut s {
            *v -= s_mean;
        }
        let l0 = mean1 - b0 * 0.5 * ((m + 1) as f64);
        (true, l0, b0, s)
    } else {
        let l0 = y[0];
        let b0 = if n >= 2 { y[1] - y[0] } else { 0.0 };
        (false, l0, b0, Vec::new())
    }
}

#[allow(clippy::too_many_arguments)]
fn holt_winters_rmse(
    y: &[f64],
    m: usize,
    seasonal_active: bool,
    l0: f64,
    b0: f64,
    s_init: &[f64],
    seasonal: &mut [f64],
    alpha: f64,
    beta: f64,
    gamma: f64,
) -> f64 {
    let mut level = l0;
    let mut trend = b0;
    let one_minus_a = 1.0 - alpha;
    let one_minus_b = 1.0 - beta;
    let mut sum_se = 0.0;

    if seasonal_active {
        seasonal.copy_from_slice(s_init);
        let one_minus_g = 1.0 - gamma;
        let mut s_idx = 0usize;
        for &yt in y {
            let s_prev = seasonal[s_idx];
            let y_hat = level + trend + s_prev;
            let err = yt - y_hat;
            sum_se += err * err;

            let prev_level = level;
            level = alpha * (yt - s_prev) + one_minus_a * (prev_level + trend);
            trend = beta * (level - prev_level) + one_minus_b * trend;
            seasonal[s_idx] = gamma * (yt - level) + one_minus_g * s_prev;
            s_idx += 1;
            if s_idx == m {
                s_idx = 0;
            }
        }
    } else {
        for &yt in y {
            let y_hat = level + trend;
            let err = yt - y_hat;
            sum_se += err * err;

            let prev_level = level;
            level = alpha * yt + one_minus_a * (prev_level + trend);
            trend = beta * (level - prev_level) + one_minus_b * trend;
        }
    }

    (sum_se / (y.len() as f64)).sqrt()
}

#[allow(clippy::too_many_arguments)]
fn run_holt_winters_from_init(
    y: &[f64],
    m: usize,
    seasonal_active: bool,
    l0: f64,
    b0: f64,
    mut seasonal: Vec<f64>,
    alpha: f64,
    beta: f64,
    gamma: f64,
) -> EtsFit {
    let n = y.len();
    let mut level = l0;
    let mut trend = b0;
    let mut sum_ae = 0.0;
    let mut sum_se = 0.0;
    let mut sum_smape = 0.0;
    let mut smape_cnt = 0usize;
    let mut s_idx = 0usize;

    for &yt in y {
        let s_prev = if seasonal_active {
            seasonal[s_idx]
        } else {
            0.0
        };
        let y_hat = level + trend + s_prev;
        let err = yt - y_hat;
        sum_ae += err.abs();
        sum_se += err * err;
        let denom = yt.abs() + y_hat.abs();
        if denom > 1e-15 {
            sum_smape += 2.0 * err.abs() / denom;
            smape_cnt += 1;
        }

        let prev_level = level;
        level = alpha * (yt - s_prev) + (1.0 - alpha) * (prev_level + trend);
        trend = beta * (level - prev_level) + (1.0 - beta) * trend;
        if seasonal_active {
            seasonal[s_idx] = gamma * (yt - level) + (1.0 - gamma) * s_prev;
            s_idx += 1;
            if s_idx == m {
                s_idx = 0;
            }
        }
    }

    let nf = n as f64;
    let mae = sum_ae / nf;
    let rmse = (sum_se / nf).sqrt();
    let smape = if smape_cnt > 0 {
        sum_smape / (smape_cnt as f64)
    } else {
        0.0
    };
    let naive_lag = if seasonal_active { m } else { 1 };
    let naive_mae = if n > naive_lag {
        y.iter()
            .skip(naive_lag)
            .zip(y.iter())
            .map(|(&a, &b)| (a - b).abs())
            .sum::<f64>()
            / ((n - naive_lag) as f64)
    } else {
        0.0
    };
    let mase = if naive_mae > 1e-15 {
        mae / naive_mae
    } else {
        0.0
    };

    EtsFit {
        alpha,
        beta,
        gamma: if seasonal_active { gamma } else { 0.0 },
        period: if seasonal_active { m } else { 0 },
        level,
        trend,
        seasonal,
        mase,
        smape,
        mae,
        rmse,
    }
}

fn fit_ets(y: &[f64], seasonality_arg: i64) -> Result<EtsFit, FormulaError> {
    if seasonality_arg < 0 {
        return Err(FormulaError::Num);
    }
    let m = match seasonality_arg {
        0 => 0,
        1 => detect_ets_seasonality(y),
        k => k as usize,
    };
    let (seasonal_active, l0, b0, s_init) = init_holt_winters(y, m);
    let mut seasonal_buf = vec![0.0_f64; s_init.len()];

    const GRID: [f64; 5] = [0.05, 0.25, 0.5, 0.75, 0.95];
    let mut best_a = 0.5;
    let mut best_b = 0.25;
    let mut best_g = if seasonal_active { 0.25 } else { 0.0 };
    let mut best_rmse = f64::INFINITY;

    let g_iter: &[f64] = if seasonal_active { &GRID } else { &[0.0] };
    for &a in &GRID {
        for &b in &GRID {
            for &g in g_iter {
                let rmse = holt_winters_rmse(
                    y,
                    m,
                    seasonal_active,
                    l0,
                    b0,
                    &s_init,
                    &mut seasonal_buf,
                    a,
                    b,
                    g,
                );
                if rmse < best_rmse {
                    best_rmse = rmse;
                    best_a = a;
                    best_b = b;
                    best_g = g;
                }
            }
        }
    }

    // Coordinate descent refinement
    for &step in &[0.1, 0.05, 0.02, 0.01, 0.005] {
        for _ in 0..3 {
            let mut improved = false;
            for &da in &[-step, step] {
                let na = (best_a + da).clamp(0.001, 0.999);
                let r = holt_winters_rmse(
                    y,
                    m,
                    seasonal_active,
                    l0,
                    b0,
                    &s_init,
                    &mut seasonal_buf,
                    na,
                    best_b,
                    best_g,
                );
                if r < best_rmse - 1e-12 {
                    best_rmse = r;
                    best_a = na;
                    improved = true;
                }
            }
            for &db in &[-step, step] {
                let nb = (best_b + db).clamp(0.001, 0.999);
                let r = holt_winters_rmse(
                    y,
                    m,
                    seasonal_active,
                    l0,
                    b0,
                    &s_init,
                    &mut seasonal_buf,
                    best_a,
                    nb,
                    best_g,
                );
                if r < best_rmse - 1e-12 {
                    best_rmse = r;
                    best_b = nb;
                    improved = true;
                }
            }
            if seasonal_active {
                for &dg in &[-step, step] {
                    let ng = (best_g + dg).clamp(0.001, 0.999);
                    let r = holt_winters_rmse(
                        y,
                        m,
                        seasonal_active,
                        l0,
                        b0,
                        &s_init,
                        &mut seasonal_buf,
                        best_a,
                        best_b,
                        ng,
                    );
                    if r < best_rmse - 1e-12 {
                        best_rmse = r;
                        best_g = ng;
                        improved = true;
                    }
                }
            }
            if !improved {
                break;
            }
        }
    }

    Ok(run_holt_winters_from_init(
        y,
        m,
        seasonal_active,
        l0,
        b0,
        s_init,
        best_a,
        best_b,
        best_g,
    ))
}

// =============================================================================
// Public Dispatcher
// =============================================================================

pub fn eval_distribution_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Result<FormulaValue, FormulaError> {
    match fn_name {
        // ---------------------------------------------------------------------
        // Gamma / Beta / Chi-Sq (19)
        // ---------------------------------------------------------------------
        "GAMMA" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            Ok(num_val(gamma_fn(x)?))
        }
        "GAMMALN" | "GAMMALN.PRECISE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x <= 0.0 || !x.is_finite() {
                return Err(FormulaError::Num);
            }
            Ok(num_val(lgamma_pos(x)))
        }
        "GAMMA.DIST" | "GAMMADIST" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let alpha = eval_num_arg(host, &args[1])?;
            let beta = eval_num_arg(host, &args[2])?;
            let cumulative = eval_bool_arg(host, &args[3])?;
            if x < 0.0 || alpha <= 0.0 || beta <= 0.0 {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                gamma_pq(alpha, x / beta).0
            } else {
                gamma_pdf_std(x / beta, alpha)? / beta
            };
            Ok(num_val(val))
        }
        "GAMMA.INV" | "GAMMAINV" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let alpha = eval_num_arg(host, &args[1])?;
            let beta = eval_num_arg(host, &args[2])?;
            if beta <= 0.0 {
                return Err(FormulaError::Num);
            }
            let std_x = gamma_inv_std(p, alpha, false)?;
            Ok(num_val(std_x * beta))
        }
        "BETA.DIST" => {
            if args.len() < 4 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let alpha = eval_num_arg(host, &args[1])?;
            let beta = eval_num_arg(host, &args[2])?;
            let cumulative = eval_bool_arg(host, &args[3])?;
            let a = eval_num_arg_opt(host, args, 4, 0.0)?;
            let b = eval_num_arg_opt(host, args, 5, 1.0)?;
            if alpha <= 0.0 || beta <= 0.0 || b <= a || x < a || x > b {
                return Err(FormulaError::Num);
            }
            let u = (x - a) / (b - a);
            let val = if cumulative {
                betai(alpha, beta, u)
            } else {
                beta_pdf_unit(u, alpha, beta)? / (b - a)
            };
            Ok(num_val(val))
        }
        "BETADIST" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let alpha = eval_num_arg(host, &args[1])?;
            let beta = eval_num_arg(host, &args[2])?;
            let a = eval_num_arg_opt(host, args, 3, 0.0)?;
            let b = eval_num_arg_opt(host, args, 4, 1.0)?;
            if alpha <= 0.0 || beta <= 0.0 || b <= a || x < a || x > b {
                return Err(FormulaError::Num);
            }
            let u = (x - a) / (b - a);
            Ok(num_val(betai(alpha, beta, u)))
        }
        "BETA.INV" | "BETAINV" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let alpha = eval_num_arg(host, &args[1])?;
            let beta = eval_num_arg(host, &args[2])?;
            let a = eval_num_arg_opt(host, args, 3, 0.0)?;
            let b = eval_num_arg_opt(host, args, 4, 1.0)?;
            if b <= a {
                return Err(FormulaError::Num);
            }
            let u = beta_inv_unit(p, alpha, beta)?;
            Ok(num_val(a + u * (b - a)))
        }
        "CHISQ.DIST" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            let cumulative = eval_bool_arg(host, &args[2])?;
            if x < 0.0 || df < 1.0 || df > 1e10 {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                gamma_pq(0.5 * df, 0.5 * x).0
            } else {
                gamma_pdf_std(0.5 * x, 0.5 * df)? * 0.5
            };
            Ok(num_val(val))
        }
        "CHISQ.DIST.RT" | "CHIDIST" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            if x < 0.0 || df < 1.0 || df > 1e10 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(gamma_pq(0.5 * df, 0.5 * x).1))
        }
        "CHISQ.INV" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            if df < 1.0 || df > 1e10 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(2.0 * gamma_inv_std(p, 0.5 * df, false)?))
        }
        "CHISQ.INV.RT" | "CHIINV" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            if df < 1.0 || df > 1e10 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(2.0 * gamma_inv_std(p, 0.5 * df, true)?))
        }
        "CHISQ.TEST" | "CHITEST" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let m_act = get_matrix(host, &args[0])?;
            let m_exp = get_matrix(host, &args[1])?;
            let rows = m_act.rows();
            let cols = m_act.cols();
            if rows != m_exp.rows() || cols != m_exp.cols() {
                return Err(FormulaError::Na);
            }
            if rows == 1 && cols == 1 {
                return Err(FormulaError::Na);
            }
            let mut chi2 = 0.0;
            let mut count = 0usize;
            for r in 0..rows {
                for c in 0..cols {
                    let s1 = m_act.get(host, r, c);
                    let s2 = m_exp.get(host, r, c);
                    if let FormulaScalar::Error(e) = s1 {
                        return Err(e);
                    }
                    if let FormulaScalar::Error(e) = s2 {
                        return Err(e);
                    }
                    if let (FormulaScalar::Number(o), FormulaScalar::Number(e)) = (s1, s2) {
                        if !o.is_finite() || !e.is_finite() {
                            return Err(FormulaError::Num);
                        }
                        if e == 0.0 {
                            return Err(FormulaError::Div0);
                        }
                        let d = o - e;
                        chi2 += (d * d) / e;
                        count += 1;
                    }
                }
            }
            if count == 0 {
                return Err(FormulaError::Div0);
            }
            let df = if rows > 1 && cols > 1 {
                ((rows - 1) * (cols - 1)) as f64
            } else if rows == 1 {
                (cols - 1) as f64
            } else {
                (rows - 1) as f64
            };
            Ok(num_val(gamma_pq(0.5 * df, 0.5 * chi2).1))
        }

        // ---------------------------------------------------------------------
        // Student's t / F (17)
        // ---------------------------------------------------------------------
        "T.DIST" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            let cumulative = eval_bool_arg(host, &args[2])?;
            if df < 1.0 {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                t_cdf(x, df)
            } else {
                t_pdf(x, df)
            };
            Ok(num_val(val))
        }
        "T.DIST.2T" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            if x < 0.0 || df < 1.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(t_2t(x, df)))
        }
        "T.DIST.RT" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            if df < 1.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(t_rt(x, df)))
        }
        "TDIST" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            let tails = eval_num_arg(host, &args[2])?.trunc() as i64;
            if x < 0.0 || df < 1.0 || (tails != 1 && tails != 2) {
                return Err(FormulaError::Num);
            }
            let val = if tails == 1 { t_rt(x, df) } else { t_2t(x, df) };
            Ok(num_val(val))
        }
        "T.INV" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            if p <= 0.0 || p >= 1.0 || df < 1.0 {
                return Err(FormulaError::Num);
            }
            if (p - 0.5).abs() == 0.0 {
                return Ok(num_val(0.0));
            }
            let val = if p > 0.5 {
                t_inv_2t(2.0 * (1.0 - p), df)?
            } else {
                -t_inv_2t(2.0 * p, df)?
            };
            Ok(num_val(val))
        }
        "T.INV.2T" | "TINV" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let df = eval_num_arg(host, &args[1])?.trunc();
            Ok(num_val(t_inv_2t(p, df)?))
        }
        "T.TEST" | "TTEST" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let tails = eval_num_arg(host, &args[2])?.trunc() as i64;
            let test_type = eval_num_arg(host, &args[3])?.trunc() as i64;
            if (tails != 1 && tails != 2) || !(1..=3).contains(&test_type) {
                return Err(FormulaError::Num);
            }
            let (t_abs, df) = match test_type {
                1 => {
                    // Paired
                    let s1 = collect_all_scalars(host, &args[0])?;
                    let s2 = collect_all_scalars(host, &args[1])?;
                    if s1.len() != s2.len() {
                        return Err(FormulaError::Na);
                    }
                    let mut sm = ShiftedMoments::default();
                    for (v1, v2) in s1.iter().zip(s2.iter()) {
                        if let (FormulaScalar::Number(x), FormulaScalar::Number(y)) = (v1, v2) {
                            if !x.is_finite() || !y.is_finite() {
                                return Err(FormulaError::Num);
                            }
                            sm.push(x - y);
                        }
                    }
                    if sm.count < 2 {
                        return Err(FormulaError::Div0);
                    }
                    let n = sm.count as f64;
                    let var = sm.ssd() / (n - 1.0);
                    if var == 0.0 {
                        return Err(FormulaError::Div0);
                    }
                    let se = (var / n).sqrt();
                    ((sm.mean() / se).abs(), n - 1.0)
                }
                2 => {
                    // Two-sample equal variance (homoscedastic)
                    let a1 = collect_range_numbers(host, &args[0])?;
                    let a2 = collect_range_numbers(host, &args[1])?;
                    if a1.is_empty() || a2.is_empty() || a1.len() + a2.len() <= 2 {
                        return Err(FormulaError::Div0);
                    }
                    let mut sm1 = ShiftedMoments::default();
                    for x in a1 {
                        sm1.push(x);
                    }
                    let mut sm2 = ShiftedMoments::default();
                    for x in a2 {
                        sm2.push(x);
                    }
                    let n1 = sm1.count as f64;
                    let n2 = sm2.count as f64;
                    let df = n1 + n2 - 2.0;
                    let sp2 = (sm1.ssd() + sm2.ssd()) / df;
                    let se = (sp2 * (1.0 / n1 + 1.0 / n2)).sqrt();
                    if se == 0.0 {
                        return Err(FormulaError::Div0);
                    }
                    (((sm1.mean() - sm2.mean()) / se).abs(), df)
                }
                3 => {
                    // Two-sample unequal variance (Welch)
                    let a1 = collect_range_numbers(host, &args[0])?;
                    let a2 = collect_range_numbers(host, &args[1])?;
                    if a1.len() < 2 || a2.len() < 2 {
                        return Err(FormulaError::Div0);
                    }
                    let mut sm1 = ShiftedMoments::default();
                    for x in a1 {
                        sm1.push(x);
                    }
                    let mut sm2 = ShiftedMoments::default();
                    for x in a2 {
                        sm2.push(x);
                    }
                    let n1 = sm1.count as f64;
                    let n2 = sm2.count as f64;
                    let s1 = (sm1.ssd() / (n1 - 1.0)) / n1;
                    let s2 = (sm2.ssd() / (n2 - 1.0)) / n2;
                    let sum_s = s1 + s2;
                    if sum_s == 0.0 {
                        return Err(FormulaError::Div0);
                    }
                    let df = (sum_s * sum_s) / (s1 * s1 / (n1 - 1.0) + s2 * s2 / (n2 - 1.0));
                    (((sm1.mean() - sm2.mean()) / sum_s.sqrt()).abs(), df)
                }
                _ => unreachable!(),
            };
            let p = if tails == 1 {
                t_rt(t_abs, df)
            } else {
                t_2t(t_abs, df)
            };
            Ok(num_val(p))
        }
        "F.DIST" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let d1 = eval_num_arg(host, &args[1])?.trunc();
            let d2 = eval_num_arg(host, &args[2])?.trunc();
            let cumulative = eval_bool_arg(host, &args[3])?;
            if x < 0.0 || d1 < 1.0 || d2 < 1.0 {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                f_cdf(x, d1, d2)
            } else {
                f_pdf(x, d1, d2)?
            };
            Ok(num_val(val))
        }
        "F.DIST.RT" | "FDIST" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let d1 = eval_num_arg(host, &args[1])?.trunc();
            let d2 = eval_num_arg(host, &args[2])?.trunc();
            if x < 0.0 || d1 < 1.0 || d2 < 1.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(f_rt(x, d1, d2)))
        }
        "F.INV" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let d1 = eval_num_arg(host, &args[1])?.trunc();
            let d2 = eval_num_arg(host, &args[2])?.trunc();
            if p < 0.0 || p >= 1.0 || d1 < 1.0 || d2 < 1.0 {
                return Err(FormulaError::Num);
            }
            if p == 0.0 {
                return Ok(num_val(0.0));
            }
            let u = beta_inv_unit(p, 0.5 * d1, 0.5 * d2)?;
            Ok(num_val((d2 * u) / (d1 * (1.0 - u))))
        }
        "F.INV.RT" | "FINV" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let d1 = eval_num_arg(host, &args[1])?.trunc();
            let d2 = eval_num_arg(host, &args[2])?.trunc();
            if p <= 0.0 || p > 1.0 || d1 < 1.0 || d2 < 1.0 {
                return Err(FormulaError::Num);
            }
            if p == 1.0 {
                return Ok(num_val(0.0));
            }
            let v = beta_inv_unit(p, 0.5 * d2, 0.5 * d1)?;
            Ok(num_val((d2 * (1.0 - v)) / (d1 * v)))
        }
        "F.TEST" | "FTEST" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let a1 = collect_range_numbers(host, &args[0])?;
            let a2 = collect_range_numbers(host, &args[1])?;
            if a1.len() < 2 || a2.len() < 2 {
                return Err(FormulaError::Div0);
            }
            let mut sm1 = ShiftedMoments::default();
            for x in a1 {
                sm1.push(x);
            }
            let mut sm2 = ShiftedMoments::default();
            for x in a2 {
                sm2.push(x);
            }
            let d1 = (sm1.count - 1) as f64;
            let d2 = (sm2.count - 1) as f64;
            let v1 = sm1.ssd() / d1;
            let v2 = sm2.ssd() / d2;
            if v1 == 0.0 || v2 == 0.0 {
                return Err(FormulaError::Div0);
            }
            let f_val = v1 / v2;
            let p = (2.0 * f_cdf(f_val, d1, d2).min(f_rt(f_val, d1, d2))).clamp(0.0, 1.0);
            Ok(num_val(p))
        }

        // ---------------------------------------------------------------------
        // Discrete & Continuous Distributions (19)
        // ---------------------------------------------------------------------
        "BINOM.DIST" | "BINOMDIST" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let k = eval_num_arg(host, &args[0])?.trunc() as i64;
            let n = eval_num_arg(host, &args[1])?.trunc() as i64;
            let p = eval_num_arg(host, &args[2])?;
            let cumulative = eval_bool_arg(host, &args[3])?;
            if k < 0 || n < 0 || k > n || !(0.0..=1.0).contains(&p) {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                binom_cdf(k, n, p)
            } else {
                binom_pmf(k, n, p)
            };
            Ok(num_val(val))
        }
        "BINOM.DIST.RANGE" => {
            if args.len() < 3 || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let n = eval_num_arg(host, &args[0])?.trunc() as i64;
            let p = eval_num_arg(host, &args[1])?;
            let s1 = eval_num_arg(host, &args[2])?.trunc() as i64;
            let s2 = if args.len() == 4 && !matches!(args[3], Ast::Lit(FormulaScalar::Empty)) {
                eval_num_arg(host, &args[3])?.trunc() as i64
            } else {
                s1
            };
            if n < 0 || !(0.0..=1.0).contains(&p) || s1 < 0 || s1 > n || s2 < s1 || s2 > n {
                return Err(FormulaError::Num);
            }
            let val = if s2 - s1 <= 1000 {
                (s1..=s2).map(|k| binom_pmf(k, n, p)).sum::<f64>()
            } else {
                let hi = binom_cdf(s2, n, p);
                let lo = if s1 > 0 { binom_cdf(s1 - 1, n, p) } else { 0.0 };
                (hi - lo).clamp(0.0, 1.0)
            };
            Ok(num_val(val))
        }
        "BINOM.INV" | "CRITBINOM" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let n = eval_num_arg(host, &args[0])?.trunc() as i64;
            let p = eval_num_arg(host, &args[1])?;
            let alpha = eval_num_arg(host, &args[2])?;
            if n < 0 || !(0.0..=1.0).contains(&p) || alpha <= 0.0 || alpha >= 1.0 {
                return Err(FormulaError::Num);
            }
            if p == 0.0 {
                return Ok(num_val(0.0));
            }
            if p == 1.0 {
                return Ok(num_val(n as f64));
            }
            let mut lo = 0_i64;
            let mut hi = n;
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                if binom_cdf(mid, n, p) >= alpha {
                    hi = mid;
                } else {
                    lo = mid + 1;
                }
            }
            Ok(num_val(lo as f64))
        }
        "NEGBINOM.DIST" | "NEGBINOMDIST" => {
            let is_modern = fn_name == "NEGBINOM.DIST";
            let expected = if is_modern { 4 } else { 3 };
            if args.len() != expected {
                return Err(FormulaError::Value);
            }
            let f = eval_num_arg(host, &args[0])?.trunc() as i64;
            let s = eval_num_arg(host, &args[1])?.trunc() as i64;
            let p = eval_num_arg(host, &args[2])?;
            let cumulative = if is_modern {
                eval_bool_arg(host, &args[3])?
            } else {
                false
            };
            if f < 0 || s < 1 || p <= 0.0 || p >= 1.0 {
                if f >= 0 && s >= 1 && (p - 1.0).abs() == 0.0 {
                    let val = if cumulative || f == 0 { 1.0 } else { 0.0 };
                    return Ok(num_val(val));
                }
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                betai(s as f64, (f + 1) as f64, p)
            } else {
                (log_comb(f + s - 1, s - 1) + (s as f64) * p.ln() + (f as f64) * (1.0 - p).ln())
                    .exp()
            };
            Ok(num_val(val))
        }
        "HYPGEOM.DIST" | "HYPGEOMDIST" => {
            let is_modern = fn_name == "HYPGEOM.DIST";
            let expected = if is_modern { 5 } else { 4 };
            if args.len() != expected {
                return Err(FormulaError::Value);
            }
            let k = eval_num_arg(host, &args[0])?.trunc() as i64;
            let n = eval_num_arg(host, &args[1])?.trunc() as i64;
            let pop_s = eval_num_arg(host, &args[2])?.trunc() as i64;
            let pop_n = eval_num_arg(host, &args[3])?.trunc() as i64;
            let cumulative = if is_modern {
                eval_bool_arg(host, &args[4])?
            } else {
                false
            };
            if k < 0
                || n <= 0
                || pop_s <= 0
                || pop_n <= 0
                || n > pop_n
                || pop_s > pop_n
                || k > n
                || k > pop_s
                || (n - k) > (pop_n - pop_s)
            {
                return Err(FormulaError::Num);
            }
            let hyp_pmf = |j: i64| -> f64 {
                (log_comb(pop_s, j) + log_comb(pop_n - pop_s, n - j) - log_comb(pop_n, n)).exp()
            };
            let val = if cumulative {
                let lo = 0_i64.max(n + pop_s - pop_n);
                (lo..=k).map(hyp_pmf).sum::<f64>().clamp(0.0, 1.0)
            } else {
                hyp_pmf(k)
            };
            Ok(num_val(val))
        }
        "POISSON.DIST" | "POISSON" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let k = eval_num_arg(host, &args[0])?.trunc() as i64;
            let mean = eval_num_arg(host, &args[1])?;
            let cumulative = eval_bool_arg(host, &args[2])?;
            if k < 0 || mean < 0.0 {
                return Err(FormulaError::Num);
            }
            if mean == 0.0 {
                let val = if cumulative || k == 0 { 1.0 } else { 0.0 };
                return Ok(num_val(val));
            }
            let val = if cumulative {
                gamma_pq((k + 1) as f64, mean).1
            } else {
                (-mean + (k as f64) * mean.ln() - lgamma_pos((k + 1) as f64)).exp()
            };
            Ok(num_val(val))
        }
        "EXPON.DIST" | "EXPONDIST" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let lambda = eval_num_arg(host, &args[1])?;
            let cumulative = eval_bool_arg(host, &args[2])?;
            if x < 0.0 || lambda <= 0.0 {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                -(-lambda * x).exp_m1()
            } else {
                lambda * (-lambda * x).exp()
            };
            Ok(num_val(val))
        }
        "WEIBULL.DIST" | "WEIBULL" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let alpha = eval_num_arg(host, &args[1])?;
            let beta = eval_num_arg(host, &args[2])?;
            let cumulative = eval_bool_arg(host, &args[3])?;
            if x < 0.0 || alpha <= 0.0 || beta <= 0.0 {
                return Err(FormulaError::Num);
            }
            let val = if cumulative {
                -(-(x / beta).powf(alpha)).exp_m1()
            } else if x == 0.0 {
                if (alpha - 1.0).abs() == 0.0 {
                    1.0 / beta
                } else if alpha > 1.0 {
                    0.0
                } else {
                    return Err(FormulaError::Num);
                }
            } else {
                let u = x / beta;
                (alpha / beta) * u.powf(alpha - 1.0) * (-u.powf(alpha)).exp()
            };
            Ok(num_val(val))
        }
        "LOGNORM.DIST" | "LOGNORMDIST" => {
            let is_modern = fn_name == "LOGNORM.DIST";
            let expected = if is_modern { 4 } else { 3 };
            if args.len() != expected {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let mean = eval_num_arg(host, &args[1])?;
            let std_dev = eval_num_arg(host, &args[2])?;
            let cumulative = if is_modern {
                eval_bool_arg(host, &args[3])?
            } else {
                true
            };
            if x <= 0.0 || std_dev <= 0.0 {
                return Err(FormulaError::Num);
            }
            let z = (x.ln() - mean) / std_dev;
            let val = if cumulative {
                norm_s_cdf(z)
            } else {
                norm_s_pdf(z) / (x * std_dev)
            };
            Ok(num_val(val))
        }
        "LOGNORM.INV" | "LOGINV" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let p = eval_num_arg(host, &args[0])?;
            let mean = eval_num_arg(host, &args[1])?;
            let std_dev = eval_num_arg(host, &args[2])?;
            if p <= 0.0 || p >= 1.0 || std_dev <= 0.0 {
                return Err(FormulaError::Num);
            }
            let val = (mean + std_dev * norm_s_inv(p)?).exp();
            if !val.is_finite() {
                return Err(FormulaError::Num);
            }
            Ok(num_val(val))
        }

        // ---------------------------------------------------------------------
        // Normal Helpers & Inference (12)
        // ---------------------------------------------------------------------
        "PHI" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            Ok(num_val(norm_s_pdf(x)))
        }
        "GAUSS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_num_arg(host, &args[0])?;
            Ok(num_val(norm_s_cdf(z) - 0.5))
        }
        "CONFIDENCE" | "CONFIDENCE.NORM" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let alpha = eval_num_arg(host, &args[0])?;
            let std_dev = eval_num_arg(host, &args[1])?;
            let size = eval_num_arg(host, &args[2])?.trunc();
            if alpha <= 0.0 || alpha >= 1.0 || std_dev <= 0.0 || size < 1.0 {
                return Err(FormulaError::Num);
            }
            let z = norm_s_inv(1.0 - 0.5 * alpha)?;
            Ok(num_val(z * std_dev / size.sqrt()))
        }
        "CONFIDENCE.T" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let alpha = eval_num_arg(host, &args[0])?;
            let std_dev = eval_num_arg(host, &args[1])?;
            let size = eval_num_arg(host, &args[2])?.trunc();
            if alpha <= 0.0 || alpha >= 1.0 || std_dev <= 0.0 || size < 1.0 {
                return Err(FormulaError::Num);
            }
            if size < 2.0 {
                return Err(FormulaError::Div0);
            }
            let t = t_inv_2t(alpha, size - 1.0)?;
            Ok(num_val(t * std_dev / size.sqrt()))
        }
        "FISHER" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x <= -1.0 || x >= 1.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(x.atanh()))
        }
        "FISHERINV" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let y = eval_num_arg(host, &args[0])?;
            Ok(num_val(y.tanh()))
        }
        "Z.TEST" | "ZTEST" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let vals = collect_range_numbers(host, &args[0])?;
            if vals.is_empty() {
                return Err(FormulaError::Na);
            }
            let x = eval_num_arg(host, &args[1])?;
            let mut sm = ShiftedMoments::default();
            for v in vals {
                sm.push(v);
            }
            let n = sm.count as f64;
            let has_sigma = args
                .get(2)
                .is_some_and(|a| !matches!(a, Ast::Lit(FormulaScalar::Empty)));
            let sigma = if has_sigma {
                let s = eval_num_arg(host, &args[2])?;
                if s <= 0.0 {
                    return Err(FormulaError::Num);
                }
                s
            } else {
                if sm.count < 2 {
                    return Err(FormulaError::Div0);
                }
                let s = (sm.ssd() / (n - 1.0)).sqrt();
                if s == 0.0 {
                    return Err(FormulaError::Div0);
                }
                s
            };
            let z = (sm.mean() - x) / (sigma / n.sqrt());
            Ok(num_val(norm_s_cdf(-z)))
        }
        "PROB" => {
            if args.len() < 3 || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let xs = collect_all_scalars(host, &args[0])?;
            let ps = collect_all_scalars(host, &args[1])?;
            if xs.len() != ps.len() {
                return Err(FormulaError::Na);
            }
            let lo = eval_num_arg(host, &args[2])?;
            let hi = if args.len() == 4 && !matches!(args[3], Ast::Lit(FormulaScalar::Empty)) {
                eval_num_arg(host, &args[3])?
            } else {
                lo
            };
            let mut sum_p = 0.0;
            let mut matched = 0.0;
            for (xv, pv) in xs.iter().zip(ps.iter()) {
                if let (FormulaScalar::Number(x), FormulaScalar::Number(p)) = (xv, pv) {
                    if !x.is_finite() || !p.is_finite() || *p < 0.0 || *p > 1.0 {
                        return Err(FormulaError::Num);
                    }
                    sum_p += *p;
                    if *x >= lo && *x <= hi {
                        matched += *p;
                    }
                }
            }
            if (sum_p - 1.0).abs() > 1e-6 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(matched))
        }
        "SKEW.P" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let vals = collect_stat_numbers(host, args, false)?;
            if vals.len() < 3 {
                return Err(FormulaError::Div0);
            }
            let mut sm = ShiftedMoments::default();
            for &v in &vals {
                sm.push(v);
            }
            let n = sm.count as f64;
            let mu = sm.mean();
            let sd_p = (sm.ssd() / n).sqrt();
            if sd_p == 0.0 {
                return Err(FormulaError::Div0);
            }
            let m3 = vals
                .iter()
                .map(|&v| {
                    let z = (v - mu) / sd_p;
                    z * z * z
                })
                .sum::<f64>()
                / n;
            Ok(num_val(m3))
        }
        "MODE.MULT" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let vals = collect_stat_numbers(host, args, false)?;
            // Preserve first-seen order while counting exact f64 bit patterns (canonicalizing -0.0)
            let mut counts: Vec<(u64, f64, usize)> = Vec::new();
            for v in vals {
                let norm = if v == 0.0 { 0.0 } else { v };
                let bits = norm.to_bits();
                if let Some(entry) = counts.iter_mut().find(|e| e.0 == bits) {
                    entry.2 += 1;
                } else {
                    counts.push((bits, norm, 1));
                }
            }
            let max_freq = counts.iter().map(|e| e.2).max().unwrap_or(0);
            if max_freq < 2 {
                return Err(FormulaError::Na);
            }
            let items: Vec<FormulaScalar> = counts
                .into_iter()
                .filter(|e| e.2 == max_freq)
                .map(|e| FormulaScalar::Number(e.1))
                .collect();
            Ok(FormulaValue::Array(ArrayVal {
                rows: items.len(),
                cols: 1,
                items,
            }))
        }

        // ---------------------------------------------------------------------
        // Regression & ETS (8)
        // ---------------------------------------------------------------------
        "LINEST" => eval_linest_logest(host, args, false),
        "LOGEST" => eval_linest_logest(host, args, true),
        "TREND" => eval_trend_growth(host, args, false),
        "GROWTH" => eval_trend_growth(host, args, true),
        "FORECAST.ETS" => {
            if args.len() < 3 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let target_date = eval_num_arg(host, &args[0])?;
            let seasonality = eval_num_arg_opt(host, args, 3, 1.0)?.trunc() as i64;
            let data_completion = eval_num_arg_opt(host, args, 4, 1.0)?.trunc() as i64;
            let aggregation = eval_num_arg_opt(host, args, 5, 1.0)?.trunc() as i64;

            let series =
                prepare_ets_series(host, &args[1], &args[2], data_completion, aggregation)?;
            let fit = fit_ets(&series.y, seasonality)?;
            let n = series.y.len();
            let t_last = series.t_start + ((n - 1) as f64) * series.step;
            let h = (target_date - t_last) / series.step;
            if target_date < series.t_start {
                return Err(FormulaError::Num);
            }
            let s_comp = if fit.period >= 2 {
                let idx = ((target_date - series.t_start) / series.step).round() as isize;
                let m = fit.period as isize;
                let pos = ((idx % m) + m) % m;
                fit.seasonal[pos as usize]
            } else {
                0.0
            };
            Ok(num_val(fit.level + h * fit.trend + s_comp))
        }
        "FORECAST.ETS.CONFINT" => {
            if args.len() < 3 || args.len() > 7 {
                return Err(FormulaError::Value);
            }
            let target_date = eval_num_arg(host, &args[0])?;
            let conf_level = eval_num_arg_opt(host, args, 3, 0.95)?;
            if conf_level <= 0.0 || conf_level >= 1.0 {
                return Err(FormulaError::Num);
            }
            let seasonality = eval_num_arg_opt(host, args, 4, 1.0)?.trunc() as i64;
            let data_completion = eval_num_arg_opt(host, args, 5, 1.0)?.trunc() as i64;
            let aggregation = eval_num_arg_opt(host, args, 6, 1.0)?.trunc() as i64;

            let series =
                prepare_ets_series(host, &args[1], &args[2], data_completion, aggregation)?;
            let fit = fit_ets(&series.y, seasonality)?;
            let n = series.y.len();
            let t_last = series.t_start + ((n - 1) as f64) * series.step;
            if target_date < series.t_start {
                return Err(FormulaError::Num);
            }
            let h = ((target_date - t_last) / series.step).round().max(1.0) as usize;
            let mut var_mult = 1.0;
            for j in 1..h {
                let mut cj = fit.alpha + (j as f64) * fit.alpha * fit.beta;
                if fit.period >= 2 && j % fit.period == 0 {
                    cj += fit.gamma;
                }
                var_mult += cj * cj;
            }
            let z = norm_s_inv(0.5 + 0.5 * conf_level)?;
            Ok(num_val(z * fit.rmse * var_mult.sqrt()))
        }
        "FORECAST.ETS.SEASONALITY" => {
            if args.len() < 2 || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let data_completion = eval_num_arg_opt(host, args, 2, 1.0)?.trunc() as i64;
            let aggregation = eval_num_arg_opt(host, args, 3, 1.0)?.trunc() as i64;
            let series =
                prepare_ets_series(host, &args[0], &args[1], data_completion, aggregation)?;
            Ok(num_val(detect_ets_seasonality(&series.y) as f64))
        }
        "FORECAST.ETS.STAT" => {
            if args.len() < 3 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let stat_type = eval_num_arg(host, &args[2])?.trunc() as i64;
            if !(1..=8).contains(&stat_type) {
                return Err(FormulaError::Num);
            }
            let seasonality = eval_num_arg_opt(host, args, 3, 1.0)?.trunc() as i64;
            let data_completion = eval_num_arg_opt(host, args, 4, 1.0)?.trunc() as i64;
            let aggregation = eval_num_arg_opt(host, args, 5, 1.0)?.trunc() as i64;
            let series =
                prepare_ets_series(host, &args[0], &args[1], data_completion, aggregation)?;
            let fit = fit_ets(&series.y, seasonality)?;
            let val = match stat_type {
                1 => fit.alpha,
                2 => fit.beta,
                3 => fit.gamma,
                4 => fit.mase,
                5 => fit.smape,
                6 => fit.mae,
                7 => fit.rmse,
                8 => series.step,
                _ => return Err(FormulaError::Num),
            };
            Ok(num_val(val))
        }

        _ => Err(FormulaError::Name),
    }
}
