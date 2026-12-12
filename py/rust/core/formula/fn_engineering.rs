use std::f64::consts::{FRAC_2_SQRT_PI, LN_2, LN_10, PI};

use super::functions::{
    EvalHost, coerce_to_number, coerce_to_string, eval_num_arg, eval_str_arg, for_each_scalar,
    num_val, str_val,
};
use super::types::{Ast, FormulaError, FormulaScalar, FormulaValue};

pub const ENGINEERING_FN_NAMES: &[&str] = &[
    // Complex numbers (26)
    "COMPLEX",
    "IMABS",
    "IMAGINARY",
    "IMARGUMENT",
    "IMCONJUGATE",
    "IMCOS",
    "IMCOSH",
    "IMCOT",
    "IMCSC",
    "IMCSCH",
    "IMDIV",
    "IMEXP",
    "IMLN",
    "IMLOG10",
    "IMLOG2",
    "IMPOWER",
    "IMPRODUCT",
    "IMREAL",
    "IMSEC",
    "IMSECH",
    "IMSIN",
    "IMSINH",
    "IMSQRT",
    "IMSUB",
    "IMSUM",
    "IMTAN",
    // Bessel functions (4)
    "BESSELI",
    "BESSELJ",
    "BESSELK",
    "BESSELY",
    // Error functions (4)
    "ERF",
    "ERF.PRECISE",
    "ERFC",
    "ERFC.PRECISE",
    // Cross-base conversions (6)
    "BIN2HEX",
    "BIN2OCT",
    "HEX2BIN",
    "HEX2OCT",
    "OCT2BIN",
    "OCT2HEX",
    // Unit conversion (1)
    "CONVERT",
];

// ============================================================================
// 1. Complex Numbers (26 functions)
// ============================================================================

#[derive(Clone, Copy, Debug)]
struct Complex {
    re: f64,
    im: f64,
    suffix: Option<char>,
}

fn parse_finite_f64(s: &str) -> Result<f64, FormulaError> {
    if s.is_empty() {
        return Err(FormulaError::Num);
    }
    let v = s.parse::<f64>().map_err(|_| FormulaError::Num)?;
    if !v.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(v)
}

fn parse_complex_scalar(v: &FormulaScalar) -> Result<Complex, FormulaError> {
    match v {
        FormulaScalar::Error(e) => Err(*e),
        FormulaScalar::Bool(_) => Err(FormulaError::Value),
        FormulaScalar::Empty => Ok(Complex {
            re: 0.0,
            im: 0.0,
            suffix: None,
        }),
        FormulaScalar::Number(n) => {
            if !n.is_finite() {
                Err(FormulaError::Num)
            } else {
                Ok(Complex {
                    re: *n,
                    im: 0.0,
                    suffix: None,
                })
            }
        }
        FormulaScalar::Str(raw) => parse_complex_str(raw),
    }
}

fn parse_complex_str(raw: &str) -> Result<Complex, FormulaError> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(FormulaError::Num);
    }
    let bytes = s.as_bytes();
    let last = *bytes.last().unwrap();
    if last != b'i' && last != b'j' {
        let re = parse_finite_f64(s)?;
        return Ok(Complex {
            re,
            im: 0.0,
            suffix: None,
        });
    }

    let suffix = Some(last as char);
    let body = &s[..s.len() - 1];
    if body.is_empty() || body == "+" {
        return Ok(Complex {
            re: 0.0,
            im: 1.0,
            suffix,
        });
    }
    if body == "-" {
        return Ok(Complex {
            re: 0.0,
            im: -1.0,
            suffix,
        });
    }

    // Find a '+' or '-' separating real and imaginary parts (not at index 0 and not after 'e'/'E').
    let b = body.as_bytes();
    let mut split_idx = None;
    for i in 1..b.len() {
        if (b[i] == b'+' || b[i] == b'-') && b[i - 1] != b'e' && b[i - 1] != b'E' {
            split_idx = Some(i);
            break;
        }
    }

    match split_idx {
        None => {
            let im = parse_finite_f64(body)?;
            Ok(Complex {
                re: 0.0,
                im,
                suffix,
            })
        }
        Some(idx) => {
            let re = parse_finite_f64(&body[..idx])?;
            let im_str = &body[idx..];
            let im = match im_str {
                "+" => 1.0,
                "-" => -1.0,
                _ => parse_finite_f64(im_str)?,
            };
            Ok(Complex { re, im, suffix })
        }
    }
}

fn eval_complex_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<Complex, FormulaError> {
    let sc = host.eval_expr(ast).into_scalar();
    parse_complex_scalar(&sc)
}

fn merge_suffix(a: Option<char>, b: Option<char>) -> Result<Option<char>, FormulaError> {
    match (a, b) {
        (None, x) | (x, None) => Ok(x),
        (Some(x), Some(y)) if x == y => Ok(Some(x)),
        _ => Err(FormulaError::Value),
    }
}

fn format_cnum(x: f64) -> String {
    if x == 0.0 {
        return "0".to_owned();
    }
    if x.fract() == 0.0 && x.abs() < 1e15 {
        return format!("{}", x as i64);
    }
    format!("{x}")
}

fn clean_complex_part(x: f64) -> f64 {
    if x == 0.0 || !x.is_finite() {
        return 0.0;
    }
    let rounded = format!("{x:.14e}").parse::<f64>().unwrap_or(x);
    if rounded == 0.0 { 0.0 } else { rounded }
}

fn format_complex(re: f64, im: f64, suffix: Option<char>) -> Result<String, FormulaError> {
    if !re.is_finite() || !im.is_finite() {
        return Err(FormulaError::Num);
    }
    let re = clean_complex_part(re);
    let im = clean_complex_part(im);
    let suf = suffix.unwrap_or('i');

    if re == 0.0 && im == 0.0 {
        return Ok("0".to_owned());
    }
    if im == 0.0 {
        return Ok(format_cnum(re));
    }
    if re == 0.0 {
        return Ok(if im == 1.0 {
            suf.to_string()
        } else if im == -1.0 {
            format!("-{suf}")
        } else {
            format!("{}{suf}", format_cnum(im))
        });
    }

    let re_s = format_cnum(re);
    if im == 1.0 {
        Ok(format!("{re_s}+{suf}"))
    } else if im == -1.0 {
        Ok(format!("{re_s}-{suf}"))
    } else if im > 0.0 {
        Ok(format!("{re_s}+{}{suf}", format_cnum(im)))
    } else {
        Ok(format!("{re_s}-{}{suf}", format_cnum(-im)))
    }
}

#[inline]
fn c_div(a_re: f64, a_im: f64, b_re: f64, b_im: f64) -> Result<(f64, f64), FormulaError> {
    if b_re == 0.0 && b_im == 0.0 {
        return Err(FormulaError::Num);
    }
    let (re, im) = if b_re.abs() >= b_im.abs() {
        let r = b_im / b_re;
        let denom = b_re + b_im * r;
        ((a_re + a_im * r) / denom, (a_im - a_re * r) / denom)
    } else {
        let r = b_re / b_im;
        let denom = b_im + b_re * r;
        ((a_re * r + a_im) / denom, (a_im * r - a_re) / denom)
    };
    if !re.is_finite() || !im.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok((re, im))
}

#[inline]
fn c_sin(re: f64, im: f64) -> (f64, f64) {
    (re.sin() * im.cosh(), re.cos() * im.sinh())
}

#[inline]
fn c_cos(re: f64, im: f64) -> (f64, f64) {
    (re.cos() * im.cosh(), -re.sin() * im.sinh())
}

#[inline]
fn c_sinh(re: f64, im: f64) -> (f64, f64) {
    (re.sinh() * im.cos(), re.cosh() * im.sin())
}

#[inline]
fn c_cosh(re: f64, im: f64) -> (f64, f64) {
    (re.cosh() * im.cos(), re.sinh() * im.sin())
}

// ============================================================================
// 2. Bessel Functions (BESSELI, BESSELJ, BESSELK, BESSELY)
// ============================================================================

const EULER_GAMMA: f64 = std::f64::consts::EULER_GAMMA;

/// Lanczos approximation of ln(Gamma(z)) for positive real z.
fn ln_gamma_pos(z: f64) -> f64 {
    const COEFFS: [f64; 9] = [
        0.999_999_999_999_809_9,
        676.520_368_121_885_1,
        -1_259.139_216_722_402_8,
        771.323_428_777_653_1,
        -176.615_029_162_140_6,
        12.507_343_278_686_905,
        -0.138_571_095_265_720_12,
        9.984_369_578_019_572e-6,
        1.505_632_735_149_311_6e-7,
    ];
    let z = z - 1.0;
    let mut x = COEFFS[0];
    for (i, &c) in COEFFS.iter().enumerate().skip(1) {
        x += c / (z + i as f64);
    }
    let t = z + 7.5;
    0.5 * (2.0 * PI).ln() + (z + 0.5) * t.ln() - t + x.ln()
}

/// Hankel asymptotic expansion for J_n(x) and Y_n(x) when x is large (x >= 30, 4*n^2 << 8*x).
fn hankel_jy(x: f64, n: u64) -> (f64, f64) {
    let mu = 4.0 * (n as f64) * (n as f64);
    let eight_x = 8.0 * x;
    let mut p = 1.0;
    let mut q = 0.0;
    let mut term = 1.0;
    let mut prev_abs = f64::INFINITY;
    for k in 1..=30u64 {
        let m = (2 * k - 1) as f64;
        term *= (mu - m * m) / (k as f64 * eight_x);
        let cur_abs = term.abs();
        if cur_abs > prev_abs {
            break;
        }
        prev_abs = cur_abs;
        if k % 2 == 1 {
            let sign = if ((k - 1) / 2) % 2 == 0 { 1.0 } else { -1.0 };
            q += sign * term;
        } else {
            let sign = if (k / 2) % 2 == 0 { 1.0 } else { -1.0 };
            p += sign * term;
        }
        if cur_abs < 1e-16 {
            break;
        }
    }
    let chi = x - (0.5 * (n as f64) + 0.25) * PI;
    let scale = (2.0 / (PI * x)).sqrt();
    let (s, c) = chi.sin_cos();
    let jn = scale * (p * c - q * s);
    let yn = scale * (p * s + q * c);
    (jn, yn)
}

/// Power series for J_n(x) (accurate for small x or x < n).
fn bessel_j_series(x: f64, n: u64) -> f64 {
    let half_x = 0.5 * x;
    let mut term = if n == 0 {
        1.0
    } else {
        (n as f64 * half_x.ln() - ln_gamma_pos(n as f64 + 1.0)).exp()
    };
    if term == 0.0 {
        return 0.0;
    }
    let mut sum = term;
    let neg_x2_4 = -half_x * half_x;
    for k in 1..=200u64 {
        term *= neg_x2_4 / (k as f64 * (n + k) as f64);
        sum += term;
        if term.abs() <= sum.abs() * 1e-16 {
            break;
        }
    }
    sum
}

/// Miller downward recurrence computing J_0..=J_top for x > 0.
/// Returns a Vec `j` where `j[k] = J_k(x)` for `0 <= k <= top`.
fn bessel_j_miller_table(x: f64, top: usize) -> Vec<f64> {
    let base = top.max(x.ceil() as usize);
    let extra = (2.0 * (40.0 * base as f64 + 100.0).sqrt()).ceil() as usize + 16;
    let mut m = base + extra;
    if m % 2 == 1 {
        m += 1;
    }

    let mut out = vec![0.0; top + 1];
    let mut y_next = 0.0_f64;
    let mut y_curr = 1.0_f64;
    let mut norm = 0.0_f64;
    let inv_x = 1.0 / x;

    for k in (1..=m).rev() {
        let y_prev = (2.0 * k as f64 * inv_x) * y_curr - y_next;
        y_next = y_curr;
        y_curr = y_prev;

        if k - 1 <= top {
            out[k - 1] = y_curr;
        }
        if (k - 1) > 0 && (k - 1) % 2 == 0 {
            norm += 2.0 * y_curr;
        }

        if y_curr.abs() > 1e100 {
            let scale = 1e-100;
            y_curr *= scale;
            y_next *= scale;
            norm *= scale;
            for v in &mut out {
                *v *= scale;
            }
        }
    }

    norm += out[0];
    let inv_norm = 1.0 / norm;
    for v in &mut out {
        *v *= inv_norm;
    }
    out
}

fn bessel_j(x: f64, n: u64) -> f64 {
    if x == 0.0 {
        return if n == 0 { 1.0 } else { 0.0 };
    }
    let sign = if x < 0.0 && n % 2 == 1 { -1.0 } else { 1.0 };
    let ax = x.abs();

    let val = if ax <= 1.0 || (ax < 0.5 * (n as f64) && ax < 20.0) {
        bessel_j_series(ax, n)
    } else if ax >= 30.0 && (n as f64) < ax * 0.5 {
        if n <= 1 {
            hankel_jy(ax, n).0
        } else {
            // Upward recurrence from J_0, J_1 is stable while k < ax.
            let mut j_prev = hankel_jy(ax, 0).0;
            let mut j_curr = hankel_jy(ax, 1).0;
            for k in 1..n {
                let j_next = (2.0 * k as f64 / ax) * j_curr - j_prev;
                j_prev = j_curr;
                j_curr = j_next;
            }
            j_curr
        }
    } else if n <= 10_000 && ax <= 10_000.0 {
        let table = bessel_j_miller_table(ax, n as usize);
        table[n as usize]
    } else {
        // Fallback for very large n > ax/2 when ax >= 10_000: series / asymptotic.
        bessel_j_series(ax, n)
    };

    sign * val
}

fn bessel_y(x: f64, n: u64) -> Result<f64, FormulaError> {
    if x <= 0.0 {
        return Err(FormulaError::Num);
    }

    let (y0, y1) = if x >= 30.0 {
        (hankel_jy(x, 0).1, hankel_jy(x, 1).1)
    } else {
        // Compute J_0..=J_{2M} via Miller's downward recurrence and evaluate
        // Neumann's series for Y_0 and its exact derivative for Y_1.
        let half_m = (x.ceil() as usize / 2) + 32;
        let top = 2 * half_m + 1;
        let j = bessel_j_miller_table(x, top);
        let log_term = (0.5 * x).ln() + EULER_GAMMA;

        let mut s0 = 0.0_f64;
        let mut s1 = 0.0_f64;
        for m in 1..=half_m {
            let sign = if m % 2 == 1 { -1.0 } else { 1.0 };
            let mf = m as f64;
            s0 += sign * j[2 * m] / mf;
            s1 += sign * (j[2 * m - 1] - j[2 * m + 1]) / mf;
        }
        let two_over_pi = 2.0 / PI;
        let y0 = two_over_pi * (log_term * j[0] - 2.0 * s0);
        let y1 = two_over_pi * (log_term * j[1] - j[0] / x + s1);
        (y0, y1)
    };

    if n == 0 {
        return Ok(y0);
    }
    if n == 1 {
        return Ok(y1);
    }

    let mut y_prev = y0;
    let mut y_curr = y1;
    for k in 1..n {
        let y_next = (2.0 * k as f64 / x) * y_curr - y_prev;
        if !y_next.is_finite() {
            return Err(FormulaError::Num);
        }
        y_prev = y_curr;
        y_curr = y_next;
    }
    Ok(y_curr)
}

/// Power series for I_n(x) (all terms positive, zero cancellation).
fn bessel_i_series(x: f64, n: u64) -> f64 {
    let half_x = 0.5 * x;
    let mut term = if n == 0 {
        1.0
    } else {
        (n as f64 * half_x.ln() - ln_gamma_pos(n as f64 + 1.0)).exp()
    };
    if term == 0.0 {
        return 0.0;
    }
    let mut sum = term;
    let x2_4 = half_x * half_x;
    for k in 1..=300u64 {
        term *= x2_4 / (k as f64 * (n + k) as f64);
        sum += term;
        if !sum.is_finite() {
            return f64::INFINITY;
        }
        if term <= sum * 1e-16 {
            break;
        }
    }
    sum
}

/// Asymptotic expansion for I_n(x) when x >= 40 and 4*n^2 << 8*x.
fn bessel_i_asymp(x: f64, n: u64) -> f64 {
    let mu = 4.0 * (n as f64) * (n as f64);
    let eight_x = 8.0 * x;
    let mut sum = 1.0;
    let mut term = 1.0;
    let mut prev_abs = f64::INFINITY;
    for k in 1..=30u64 {
        let m = (2 * k - 1) as f64;
        term *= -(mu - m * m) / (k as f64 * eight_x);
        let cur_abs = term.abs();
        if cur_abs > prev_abs {
            break;
        }
        prev_abs = cur_abs;
        sum += term;
        if cur_abs < 1e-16 {
            break;
        }
    }
    (x.exp() / (2.0 * PI * x).sqrt()) * sum
}

/// Miller downward recurrence for I_n(x) normalized by I_0(x) + 2*sum_{k>=1} I_k(x) = e^x.
fn bessel_i_miller(x: f64, n: usize) -> f64 {
    let base = n.max(x.ceil() as usize);
    let m = base + (2.0 * (40.0 * base as f64 + 100.0).sqrt()).ceil() as usize + 20;
    let mut y_next = 0.0_f64;
    let mut y_curr = 1.0_f64;
    let mut target = 0.0_f64;
    let mut norm = 0.0_f64;
    let inv_x = 1.0 / x;

    for k in (1..=m).rev() {
        let y_prev = (2.0 * k as f64 * inv_x) * y_curr + y_next;
        y_next = y_curr;
        y_curr = y_prev;

        if k - 1 == n {
            target = y_curr;
        }
        if k - 1 > 0 {
            norm += 2.0 * y_curr;
        }
        if y_curr > 1e100 {
            let scale = 1e-100;
            y_curr *= scale;
            y_next *= scale;
            target *= scale;
            norm *= scale;
        }
    }
    norm += y_curr; // k-1 == 0 is y_curr at the end of the loop
    (target / norm) * x.exp()
}

fn bessel_i(x: f64, n: u64) -> Result<f64, FormulaError> {
    if x == 0.0 {
        return Ok(if n == 0 { 1.0 } else { 0.0 });
    }
    let sign = if x < 0.0 && n % 2 == 1 { -1.0 } else { 1.0 };
    let ax = x.abs();

    let val = if ax <= 40.0 {
        bessel_i_series(ax, n)
    } else if (n as f64) < ax * 0.25 {
        bessel_i_asymp(ax, n)
    } else if n <= 10_000 && ax <= 700.0 {
        bessel_i_miller(ax, n as usize)
    } else {
        bessel_i_series(ax, n)
    };

    let res = sign * val;
    if !res.is_finite() {
        return Err(FormulaError::Num);
    }
    Ok(res)
}

fn bessel_k(x: f64, n: u64) -> Result<f64, FormulaError> {
    if x <= 0.0 {
        return Err(FormulaError::Num);
    }

    let (k0, k1) = if x <= 2.0 {
        let half_x = 0.5 * x;
        let x2_4 = half_x * half_x;
        let log_term = half_x.ln() + EULER_GAMMA;

        // K_0(x) = -(ln(x/2) + gamma)*I_0(x) + sum_{k>=1} H_k / (k!)^2 * (x/2)^(2k)
        let i0 = bessel_i_series(x, 0);
        let mut s0 = 0.0;
        let mut h = 0.0;
        let mut coef = 1.0;
        for k in 1..=60u64 {
            let kf = k as f64;
            h += 1.0 / kf;
            coef *= x2_4 / (kf * kf);
            let term = h * coef;
            s0 += term;
            if term <= s0 * 1e-16 {
                break;
            }
        }
        let k0 = -log_term * i0 + s0;

        // K_1(x) = 1/x + (ln(x/2) + gamma)*I_1(x) - 0.5 * sum_{k>=0} (H_k + H_{k+1}) / (k!(k+1)!) * (x/2)^(2k+1)
        let i1 = bessel_i_series(x, 1);
        let mut s1 = 0.0;
        let mut h_k = 0.0;
        let mut coef1 = half_x;
        for k in 0..=60u64 {
            let h_k1 = h_k + 1.0 / (k + 1) as f64;
            let term = (h_k + h_k1) * coef1;
            s1 += term;
            if k > 0 && term <= s1 * 1e-16 {
                break;
            }
            h_k = h_k1;
            coef1 *= x2_4 / ((k + 1) as f64 * (k + 2) as f64);
        }
        let k1 = 1.0 / x + log_term * i1 - 0.5 * s1;
        (k0, k1)
    } else {
        // Doubly exponential trapezoidal rule on:
        // K_nu(x) = e^{-x} * integral_0^inf e^{-x*(cosh(t) - 1)} * cosh(nu*t) dt
        // Scaling h = 0.125 * sqrt(2 / x) keeps the integrand resolved to <1e-16 in ~55 positive terms.
        let h = 0.125 * (2.0 / x).sqrt();
        let mut sum0 = 0.5;
        let mut sum1 = 0.5;
        for k in 1..=200 {
            let t = k as f64 * h;
            let ch = t.cosh();
            let arg = x * (ch - 1.0);
            if arg > 45.0 {
                break;
            }
            let w = (-arg).exp();
            sum0 += w;
            sum1 += w * ch;
        }
        let scale = (-x).exp() * h;
        (scale * sum0, scale * sum1)
    };

    if n == 0 {
        return Ok(k0);
    }
    if n == 1 {
        return Ok(k1);
    }

    let mut k_prev = k0;
    let mut k_curr = k1;
    for k in 1..n {
        let k_next = (2.0 * k as f64 / x) * k_curr + k_prev;
        if !k_next.is_finite() {
            return Err(FormulaError::Num);
        }
        k_prev = k_curr;
        k_curr = k_next;
    }
    Ok(k_curr)
}

// ============================================================================
// 3. Error Functions (ERF, ERF.PRECISE, ERFC, ERFC.PRECISE)
// ============================================================================

/// Positive-term Kummer series for erf(x), accurate to full f64 precision for 0 <= x < 1.5.
fn erf_series_pos(x: f64) -> f64 {
    let x2 = x * x;
    let two_x2 = 2.0 * x2;
    let mut term = x;
    let mut sum = x;
    for k in 1..=100u64 {
        term *= two_x2 / (2 * k + 1) as f64;
        sum += term;
        if term <= sum * 1e-16 {
            break;
        }
    }
    FRAC_2_SQRT_PI * (-x2).exp() * sum
}

/// Laplace continued fraction via modified Lentz's algorithm for erfc(x), x >= 1.5.
fn erfc_cf_pos(x: f64) -> f64 {
    if x > 27.5 {
        return 0.0;
    }
    let mut f = x;
    let mut c = x;
    let mut d = 0.0_f64;
    for k in 1..=200u64 {
        let a = 0.5 * k as f64;
        d = x + a * d;
        if d.abs() < 1e-30 {
            d = 1e-30;
        }
        d = 1.0 / d;
        c = x + a / c;
        if c.abs() < 1e-30 {
            c = 1e-30;
        }
        let delta = c * d;
        f *= delta;
        if (delta - 1.0).abs() < 1e-16 {
            break;
        }
    }
    ((-x * x).exp() / (PI.sqrt() * f)).max(0.0)
}

fn erf_f64(x: f64) -> f64 {
    if x == 0.0 {
        return 0.0;
    }
    let ax = x.abs();
    let val = if ax < 1.5 {
        erf_series_pos(ax)
    } else {
        1.0 - erfc_cf_pos(ax)
    };
    if x < 0.0 { -val } else { val }
}

fn erfc_f64(x: f64) -> f64 {
    if x == 0.0 {
        return 1.0;
    }
    let ax = x.abs();
    let pos_erfc = if ax < 1.5 {
        1.0 - erf_series_pos(ax)
    } else {
        erfc_cf_pos(ax)
    };
    if x < 0.0 { 2.0 - pos_erfc } else { pos_erfc }
}

// ============================================================================
// 4. Cross-Base Conversions (BIN2HEX, BIN2OCT, HEX2BIN, HEX2OCT, OCT2BIN, OCT2HEX)
// ============================================================================

#[derive(Clone, Copy)]
enum Radix {
    Bin,
    Oct,
    Hex,
}

impl Radix {
    fn parse_signed(self, raw: &str) -> Result<i64, FormulaError> {
        let s = raw.trim();
        if s.is_empty() || s.len() > 10 {
            return Err(FormulaError::Num);
        }
        match self {
            Radix::Bin => {
                if !s.bytes().all(|b| b == b'0' || b == b'1') {
                    return Err(FormulaError::Num);
                }
                let raw_val = i64::from_str_radix(s, 2).map_err(|_| FormulaError::Num)?;
                if s.len() == 10 && s.as_bytes()[0] == b'1' {
                    Ok(raw_val - (1i64 << 10))
                } else {
                    Ok(raw_val)
                }
            }
            Radix::Oct => {
                if !s.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
                    return Err(FormulaError::Num);
                }
                let raw_val = i64::from_str_radix(s, 8).map_err(|_| FormulaError::Num)?;
                if s.len() == 10 && s.as_bytes()[0] >= b'4' {
                    Ok(raw_val - (1i64 << 30))
                } else {
                    Ok(raw_val)
                }
            }
            Radix::Hex => {
                if !s.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(FormulaError::Num);
                }
                let raw_val = i64::from_str_radix(s, 16).map_err(|_| FormulaError::Num)?;
                if s.len() == 10 && s.as_bytes()[0].to_ascii_uppercase() >= b'8' {
                    Ok(raw_val - (1i64 << 40))
                } else {
                    Ok(raw_val)
                }
            }
        }
    }

    fn format_signed(self, val: i64, places: Option<usize>) -> Result<String, FormulaError> {
        let (min_v, max_v, mask) = match self {
            Radix::Bin => (-(1i64 << 9), (1i64 << 9) - 1, 0x3FFu64),
            Radix::Oct => (-(1i64 << 29), (1i64 << 29) - 1, 0x3FFF_FFFFu64),
            Radix::Hex => (-(1i64 << 39), (1i64 << 39) - 1, 0xFF_FFFF_FFFFu64),
        };
        if !(min_v..=max_v).contains(&val) {
            return Err(FormulaError::Num);
        }
        if val < 0 {
            let masked = (val as u64) & mask;
            return Ok(match self {
                Radix::Bin => format!("{masked:010b}"),
                Radix::Oct => format!("{masked:010o}"),
                Radix::Hex => format!("{masked:010X}"),
            });
        }
        let s = match self {
            Radix::Bin => format!("{val:b}"),
            Radix::Oct => format!("{val:o}"),
            Radix::Hex => format!("{val:X}"),
        };
        if let Some(p) = places {
            if p < s.len() {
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
}

fn eval_cross_base(
    host: &mut dyn EvalHost,
    args: &[Ast],
    from: Radix,
    to: Radix,
) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 2 {
        return Err(FormulaError::Value);
    }
    let sc = host.eval_expr(&args[0]).into_scalar();
    let val = match sc {
        FormulaScalar::Error(e) => return Err(e),
        FormulaScalar::Bool(_) => return Err(FormulaError::Value),
        FormulaScalar::Empty => 0i64,
        _ => {
            let s = coerce_to_string(&sc)?;
            from.parse_signed(&s)?
        }
    };

    let places = if let Some(a) = args.get(1)
        && !matches!(a, Ast::Lit(FormulaScalar::Empty))
    {
        let p_sc = host.eval_expr(a).into_scalar();
        match p_sc {
            FormulaScalar::Error(e) => return Err(e),
            FormulaScalar::Bool(_) => return Err(FormulaError::Value),
            _ => {
                let p = coerce_to_number(&p_sc)?.trunc() as i64;
                if p <= 0 || p > 10 {
                    return Err(FormulaError::Num);
                }
                Some(p as usize)
            }
        }
    } else {
        None
    };

    to.format_signed(val, places).map(str_val)
}

// ============================================================================
// 5. Unit Conversion (CONVERT — all 13 Excel categories + SI & binary prefixes)
// ============================================================================

#[derive(Clone, Copy, PartialEq, Eq)]
enum UnitCategory {
    Mass,
    Distance,
    Time,
    Pressure,
    Force,
    Energy,
    Power,
    Magnetism,
    Temperature,
    Volume,
    Area,
    Information,
    Speed,
}

#[derive(Clone, Copy)]
struct UnitSpec {
    category: UnitCategory,
    /// Linear scale to canonical base unit (ignored for Temperature, where offset/scale are handled separately).
    factor: f64,
    /// Additive offset in canonical base unit (Kelvin) for Temperature: `base = (val + offset_in) * factor + offset_out`.
    temp_offset_before: f64,
    temp_offset_after: f64,
    allows_si: bool,
    allows_binary: bool,
    /// Exponent applied to SI prefix (1 for linear, 2 for area like m2, 3 for volume like m3).
    prefix_power: i32,
}

const fn lin_unit(
    category: UnitCategory,
    factor: f64,
    allows_si: bool,
    allows_binary: bool,
    prefix_power: i32,
) -> UnitSpec {
    UnitSpec {
        category,
        factor,
        temp_offset_before: 0.0,
        temp_offset_after: 0.0,
        allows_si,
        allows_binary,
        prefix_power,
    }
}

const fn temp_unit(
    factor: f64,
    offset_before: f64,
    offset_after: f64,
    allows_si: bool,
) -> UnitSpec {
    UnitSpec {
        category: UnitCategory::Temperature,
        factor,
        temp_offset_before: offset_before,
        temp_offset_after: offset_after,
        allows_si,
        allows_binary: false,
        prefix_power: 1,
    }
}

fn lookup_base_unit(unit: &str) -> Option<UnitSpec> {
    use UnitCategory::*;
    Some(match unit {
        // 1. Weight / Mass (base: g)
        "g" => lin_unit(Mass, 1.0, true, false, 1),
        "sg" => lin_unit(Mass, 14_593.902_937_206_364, false, false, 1),
        "lbm" => lin_unit(Mass, 453.592_37, false, false, 1),
        "u" => lin_unit(Mass, 1.660_539_066_60e-24, true, false, 1),
        "ozm" => lin_unit(Mass, 453.592_37 / 16.0, false, false, 1),
        "grain" => lin_unit(Mass, 0.064_798_91, false, false, 1),
        "cwt" | "shweight" => lin_unit(Mass, 45_359.237, false, false, 1),
        "uk_cwt" | "lcwt" | "hweight" => lin_unit(Mass, 50_802.345_44, false, false, 1),
        "stone" => lin_unit(Mass, 6_350.293_18, false, false, 1),
        "ton" => lin_unit(Mass, 907_184.74, false, false, 1),
        "uk_ton" | "LTON" | "brton" => lin_unit(Mass, 1_016_046.908_8, false, false, 1),

        // 2. Distance (base: m)
        "m" => lin_unit(Distance, 1.0, true, false, 1),
        "mi" => lin_unit(Distance, 1_609.344, false, false, 1),
        "Nmi" => lin_unit(Distance, 1_852.0, false, false, 1),
        "in" => lin_unit(Distance, 0.0254, false, false, 1),
        "ft" => lin_unit(Distance, 0.3048, false, false, 1),
        "yd" => lin_unit(Distance, 0.9144, false, false, 1),
        "ang" => lin_unit(Distance, 1e-10, true, false, 1),
        "ell" => lin_unit(Distance, 1.143, false, false, 1),
        "ly" => lin_unit(Distance, 9_460_730_472_580_800.0, true, false, 1),
        "parsec" | "pc" => lin_unit(Distance, 3.085_677_581_491_367e16, true, false, 1),
        "Picapt" | "Pica" => lin_unit(Distance, 0.0254 / 72.0, false, false, 1),
        "pica" => lin_unit(Distance, 0.0254 / 6.0, false, false, 1),
        "survey_mi" => lin_unit(Distance, 5_280.0 * 1_200.0 / 3_937.0, false, false, 1),

        // 3. Time (base: sec)
        "yr" => lin_unit(Time, 365.25 * 86_400.0, false, false, 1),
        "day" | "d" => lin_unit(Time, 86_400.0, false, false, 1),
        "hr" => lin_unit(Time, 3_600.0, false, false, 1),
        "mn" | "min" => lin_unit(Time, 60.0, false, false, 1),
        "sec" | "s" => lin_unit(Time, 1.0, true, false, 1),

        // 4. Pressure (base: Pa)
        "Pa" | "p" => lin_unit(Pressure, 1.0, true, false, 1),
        "atm" | "at" => lin_unit(Pressure, 101_325.0, true, false, 1),
        "mmHg" => lin_unit(Pressure, 101_325.0 / 760.0, true, false, 1),
        "psi" => lin_unit(Pressure, 6_894.757_293_168_361, false, false, 1),
        "Torr" => lin_unit(Pressure, 101_325.0 / 760.0, true, false, 1),

        // 5. Force (base: N)
        "N" => lin_unit(Force, 1.0, true, false, 1),
        "dyn" | "dy" => lin_unit(Force, 1e-5, true, false, 1),
        "lbf" => lin_unit(Force, 4.448_221_615_260_5, false, false, 1),
        "pond" => lin_unit(Force, 9.806_65e-3, true, false, 1),

        // 6. Energy (base: J)
        "J" => lin_unit(Energy, 1.0, true, false, 1),
        "e" => lin_unit(Energy, 1e-7, true, false, 1),
        "c" => lin_unit(Energy, 4.1868, true, false, 1),
        "cal" => lin_unit(Energy, 4.184, true, false, 1),
        "eV" | "ev" => lin_unit(Energy, 1.602_176_634e-19, true, false, 1),
        "HPh" | "hh" => lin_unit(Energy, 2_684_519.537_696_172_7, false, false, 1),
        "Wh" | "wh" => lin_unit(Energy, 3_600.0, true, false, 1),
        "flb" => lin_unit(Energy, 1.355_817_948_331_400_4, false, false, 1),
        "BTU" | "btu" => lin_unit(Energy, 1_055.055_852_62, false, false, 1),

        // 7. Power (base: W)
        "HP" | "h" => lin_unit(Power, 745.699_871_582_270_2, false, false, 1),
        "PS" => lin_unit(Power, 735.498_75, false, false, 1),
        "W" | "w" => lin_unit(Power, 1.0, true, false, 1),

        // 8. Magnetism (base: T)
        "T" => lin_unit(Magnetism, 1.0, true, false, 1),
        "ga" => lin_unit(Magnetism, 1e-4, true, false, 1),

        // 9. Temperature (base: Kelvin)
        "C" | "cel" => temp_unit(1.0, 0.0, 273.15, false),
        "F" | "fah" => temp_unit(5.0 / 9.0, -32.0, 273.15, false),
        "K" | "kel" => temp_unit(1.0, 0.0, 0.0, true),
        "Rank" => temp_unit(5.0 / 9.0, 0.0, 0.0, false),
        "Reau" => temp_unit(1.25, 0.0, 273.15, false),

        // 10. Volume / Liquid measure (base: liter)
        "l" | "L" | "lt" => lin_unit(Volume, 1.0, true, false, 1),
        "tsp" => lin_unit(Volume, 3.785_411_784 / 768.0, false, false, 1),
        "tspm" => lin_unit(Volume, 0.005, false, false, 1),
        "tbs" => lin_unit(Volume, 3.785_411_784 / 256.0, false, false, 1),
        "oz" => lin_unit(Volume, 3.785_411_784 / 128.0, false, false, 1),
        "cup" => lin_unit(Volume, 3.785_411_784 / 16.0, false, false, 1),
        "pt" | "us_pt" => lin_unit(Volume, 3.785_411_784 / 8.0, false, false, 1),
        "uk_pt" => lin_unit(Volume, 4.546_09 / 8.0, false, false, 1),
        "qt" => lin_unit(Volume, 3.785_411_784 / 4.0, false, false, 1),
        "uk_qt" => lin_unit(Volume, 4.546_09 / 4.0, false, false, 1),
        "gal" => lin_unit(Volume, 3.785_411_784, false, false, 1),
        "uk_gal" => lin_unit(Volume, 4.546_09, false, false, 1),
        "m3" => lin_unit(Volume, 1_000.0, true, false, 3),
        "ang3" => lin_unit(Volume, 1e-27, true, false, 3),
        "barrel" => lin_unit(Volume, 42.0 * 3.785_411_784, false, false, 1),
        "bushel" => lin_unit(Volume, 35.239_070_166_88, false, false, 1),
        "ft3" => lin_unit(Volume, 28.316_846_592, false, false, 1),
        "in3" => lin_unit(Volume, 0.016_387_064, false, false, 1),
        "ly3" => lin_unit(Volume, 8.467_866_646_237_15e50, true, false, 3),
        "mi3" => lin_unit(Volume, 4_168_181_825_440.58, false, false, 1),
        "yd3" => lin_unit(Volume, 764.554_857_984, false, false, 1),
        "Nmi3" => lin_unit(Volume, 6_352_182_208_000.0, false, false, 1),
        "Picapt3" | "Pica3" => lin_unit(
            Volume,
            (0.0254 / 72.0) * (0.0254 / 72.0) * (0.0254 / 72.0) * 1_000.0,
            false,
            false,
            1,
        ),
        "GRT" | "regton" => lin_unit(Volume, 2_831.684_659_2, false, false, 1),
        "MTON" => lin_unit(Volume, 1_132.673_863_68, false, false, 1),

        // 11. Area (base: m2)
        "m2" => lin_unit(Area, 1.0, true, false, 2),
        "ha" => lin_unit(Area, 10_000.0, true, false, 1),
        "ar" => lin_unit(Area, 100.0, true, false, 1),
        "uk_acre" => lin_unit(Area, 4_046.856_422_4, false, false, 1),
        "us_acre" => lin_unit(Area, 4_046.872_609_874_252, false, false, 1),
        "ang2" => lin_unit(Area, 1e-20, true, false, 2),
        "ft2" => lin_unit(Area, 0.092_903_04, false, false, 1),
        "in2" => lin_unit(Area, 0.000_645_16, false, false, 1),
        "ly2" => lin_unit(Area, 8.950_542_107_481_893e31, true, false, 2),
        "mi2" => lin_unit(Area, 2_589_988.110_336, false, false, 1),
        "Nmi2" => lin_unit(Area, 3_429_904.0, false, false, 1),
        "Picapt2" | "Pica2" => lin_unit(Area, (0.0254 / 72.0) * (0.0254 / 72.0), false, false, 1),
        "yd2" => lin_unit(Area, 0.836_127_36, false, false, 1),
        "Morgen" => lin_unit(Area, 2_500.0, false, false, 1),

        // 12. Information (base: bit)
        "bit" => lin_unit(Information, 1.0, true, true, 1),
        "byte" => lin_unit(Information, 8.0, true, true, 1),

        // 13. Speed (base: m/s)
        "m/s" | "m/sec" => lin_unit(Speed, 1.0, true, false, 1),
        "m/h" | "m/hr" => lin_unit(Speed, 1.0 / 3_600.0, true, false, 1),
        "mph" => lin_unit(Speed, 1_609.344 / 3_600.0, false, false, 1),
        "kn" => lin_unit(Speed, 1_852.0 / 3_600.0, false, false, 1),
        "admkn" => lin_unit(Speed, 1_853.184 / 3_600.0, false, false, 1),

        _ => return None,
    })
}

fn lookup_si_prefix(prefix: &str) -> Option<f64> {
    Some(match prefix {
        "Y" => 1e24,
        "Z" => 1e21,
        "E" => 1e18,
        "P" => 1e15,
        "T" => 1e12,
        "G" => 1e9,
        "M" => 1e6,
        "k" => 1e3,
        "h" => 1e2,
        "e" | "da" => 1e1,
        "d" => 1e-1,
        "c" => 1e-2,
        "m" => 1e-3,
        "u" => 1e-6,
        "n" => 1e-9,
        "p" => 1e-12,
        "f" => 1e-15,
        "a" => 1e-18,
        "z" => 1e-21,
        "y" => 1e-24,
        _ => return None,
    })
}

fn lookup_binary_prefix(prefix: &str) -> Option<f64> {
    Some(match prefix {
        "Yi" => 1_208_925_819_614_629_174_706_176.0, // 2^80
        "Zi" => 1_180_591_620_717_411_303_424.0,     // 2^70
        "Ei" => 1_152_921_504_606_846_976.0,         // 2^60
        "Pi" => 1_125_899_906_842_624.0,             // 2^50
        "Ti" => 1_099_511_627_776.0,                 // 2^40
        "Gi" => 1_073_741_824.0,                     // 2^30
        "Mi" => 1_048_576.0,                         // 2^20
        "ki" | "Ki" => 1_024.0,                      // 2^10
        _ => return None,
    })
}

fn resolve_unit(unit: &str) -> Option<UnitSpec> {
    if let Some(spec) = lookup_base_unit(unit) {
        return Some(spec);
    }
    // Check 2-byte prefixes ("da" or binary prefixes) before scanning the base unit table.
    if unit.len() > 2 && unit.is_char_boundary(2) {
        let (pfx, rest) = unit.split_at(2);
        if pfx == "da" {
            if let Some(mut spec) = lookup_base_unit(rest)
                && spec.allows_si
            {
                spec.factor *= 1e1_f64.powi(spec.prefix_power);
                return Some(spec);
            }
        } else if let Some(mult) = lookup_binary_prefix(pfx)
            && let Some(mut spec) = lookup_base_unit(rest)
            && spec.allows_binary
        {
            spec.factor *= mult;
            return Some(spec);
        }
    }
    // Check 1-byte SI decimal prefixes before scanning the base unit table.
    if unit.len() > 1 && unit.is_char_boundary(1) {
        let (pfx, rest) = unit.split_at(1);
        if let Some(mult) = lookup_si_prefix(pfx)
            && let Some(mut spec) = lookup_base_unit(rest)
            && spec.allows_si
        {
            spec.factor *= mult.powi(spec.prefix_power);
            return Some(spec);
        }
    }
    None
}

fn eval_convert(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() != 3 {
        return Err(FormulaError::Value);
    }
    let val = eval_num_arg(host, &args[0])?;
    let from = if let Ast::Lit(FormulaScalar::Str(s)) = &args[1] {
        resolve_unit(s)
    } else {
        let s = eval_str_arg(host, &args[1])?;
        resolve_unit(&s)
    }
    .ok_or(FormulaError::Na)?;
    let to = if let Ast::Lit(FormulaScalar::Str(s)) = &args[2] {
        resolve_unit(s)
    } else {
        let s = eval_str_arg(host, &args[2])?;
        resolve_unit(&s)
    }
    .ok_or(FormulaError::Na)?;
    if from.category != to.category {
        return Err(FormulaError::Na);
    }

    let result = if from.category == UnitCategory::Temperature {
        let kelvin = (val + from.temp_offset_before) * from.factor + from.temp_offset_after;
        (kelvin - to.temp_offset_after) / to.factor - to.temp_offset_before
    } else {
        val * (from.factor / to.factor)
    };
    Ok(num_val(result))
}

// ============================================================================
// Public Entry Point
// ============================================================================

pub fn eval_engineering_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Result<FormulaValue, FormulaError> {
    match fn_name {
        // ---- Complex numbers (26) ----
        "COMPLEX" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let re = eval_num_arg(host, &args[0])?;
            let im = eval_num_arg(host, &args[1])?;
            let suffix = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let s = eval_str_arg(host, a)?;
                match s.as_str() {
                    "i" => Some('i'),
                    "j" => Some('j'),
                    _ => return Err(FormulaError::Value),
                }
            } else {
                Some('i')
            };
            format_complex(re, im, suffix).map(str_val)
        }
        "IMREAL" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            Ok(num_val(z.re))
        }
        "IMAGINARY" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            Ok(num_val(z.im))
        }
        "IMABS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            Ok(num_val(z.re.hypot(z.im)))
        }
        "IMARGUMENT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            if z.re == 0.0 && z.im == 0.0 {
                return Err(FormulaError::Div0);
            }
            Ok(num_val(z.im.atan2(z.re)))
        }
        "IMCONJUGATE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            format_complex(z.re, -z.im, z.suffix).map(str_val)
        }
        "IMSUM" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let mut re = 0.0;
            let mut im = 0.0;
            let mut suf = None;
            for a in args {
                for_each_scalar(host, a, |sc| {
                    if matches!(sc, FormulaScalar::Empty) {
                        return Ok(());
                    }
                    let c = parse_complex_scalar(sc)?;
                    suf = merge_suffix(suf, c.suffix)?;
                    re += c.re;
                    im += c.im;
                    Ok(())
                })?;
            }
            format_complex(re, im, suf).map(str_val)
        }
        "IMSUB" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let a = eval_complex_arg(host, &args[0])?;
            let b = eval_complex_arg(host, &args[1])?;
            let suf = merge_suffix(a.suffix, b.suffix)?;
            format_complex(a.re - b.re, a.im - b.im, suf).map(str_val)
        }
        "IMPRODUCT" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let mut re = 1.0;
            let mut im = 0.0;
            let mut suf = None;
            let mut saw_any = false;
            for a in args {
                for_each_scalar(host, a, |sc| {
                    if matches!(sc, FormulaScalar::Empty) {
                        return Ok(());
                    }
                    let c = parse_complex_scalar(sc)?;
                    suf = merge_suffix(suf, c.suffix)?;
                    let next_re = re * c.re - im * c.im;
                    let next_im = re * c.im + im * c.re;
                    re = next_re;
                    im = next_im;
                    saw_any = true;
                    Ok(())
                })?;
            }
            if !saw_any {
                return Ok(str_val("0"));
            }
            format_complex(re, im, suf).map(str_val)
        }
        "IMDIV" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let a = eval_complex_arg(host, &args[0])?;
            let b = eval_complex_arg(host, &args[1])?;
            let suf = merge_suffix(a.suffix, b.suffix)?;
            let (re, im) = c_div(a.re, a.im, b.re, b.im)?;
            format_complex(re, im, suf).map(str_val)
        }
        "IMPOWER" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let n = eval_num_arg(host, &args[1])?;
            let r = z.re.hypot(z.im);
            if r == 0.0 {
                if n > 0.0 {
                    return format_complex(0.0, 0.0, z.suffix).map(str_val);
                }
                return Err(FormulaError::Num);
            }
            let theta = z.im.atan2(z.re);
            let rn = r.powf(n);
            let angle = n * theta;
            format_complex(rn * angle.cos(), rn * angle.sin(), z.suffix).map(str_val)
        }
        "IMSQRT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let r = z.re.hypot(z.im);
            if r == 0.0 {
                return format_complex(0.0, 0.0, z.suffix).map(str_val);
            }
            let (re, im) = if z.re >= 0.0 {
                let u = ((r + z.re) * 0.5).sqrt();
                (u, z.im / (2.0 * u))
            } else {
                let v_abs = ((r - z.re) * 0.5).sqrt();
                let v = if z.im < 0.0 { -v_abs } else { v_abs };
                (z.im / (2.0 * v), v)
            };
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMEXP" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let ea = z.re.exp();
            format_complex(ea * z.im.cos(), ea * z.im.sin(), z.suffix).map(str_val)
        }
        "IMLN" | "IMLOG10" | "IMLOG2" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let r = z.re.hypot(z.im);
            if r == 0.0 {
                return Err(FormulaError::Num);
            }
            let scale = match fn_name {
                "IMLOG10" => 1.0 / LN_10,
                "IMLOG2" => 1.0 / LN_2,
                _ => 1.0,
            };
            format_complex(r.ln() * scale, z.im.atan2(z.re) * scale, z.suffix).map(str_val)
        }
        "IMSIN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (re, im) = c_sin(z.re, z.im);
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMCOS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (re, im) = c_cos(z.re, z.im);
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMTAN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (sr, si) = c_sin(z.re, z.im);
            let (cr, ci) = c_cos(z.re, z.im);
            let (re, im) = c_div(sr, si, cr, ci)?;
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMCOT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (sr, si) = c_sin(z.re, z.im);
            let (cr, ci) = c_cos(z.re, z.im);
            let (re, im) = c_div(cr, ci, sr, si)?;
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMSEC" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (cr, ci) = c_cos(z.re, z.im);
            let (re, im) = c_div(1.0, 0.0, cr, ci)?;
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMCSC" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (sr, si) = c_sin(z.re, z.im);
            let (re, im) = c_div(1.0, 0.0, sr, si)?;
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMSINH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (re, im) = c_sinh(z.re, z.im);
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMCOSH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (re, im) = c_cosh(z.re, z.im);
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMSECH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (cr, ci) = c_cosh(z.re, z.im);
            let (re, im) = c_div(1.0, 0.0, cr, ci)?;
            format_complex(re, im, z.suffix).map(str_val)
        }
        "IMCSCH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let z = eval_complex_arg(host, &args[0])?;
            let (sr, si) = c_sinh(z.re, z.im);
            let (re, im) = c_div(1.0, 0.0, sr, si)?;
            format_complex(re, im, z.suffix).map(str_val)
        }

        // ---- Bessel functions (4) ----
        "BESSELI" | "BESSELJ" | "BESSELK" | "BESSELY" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let n_raw = eval_num_arg(host, &args[1])?;
            if n_raw < 0.0 || n_raw > 1e9 {
                return Err(FormulaError::Num);
            }
            let n = n_raw.trunc() as u64;
            let res = match fn_name {
                "BESSELI" => bessel_i(x, n)?,
                "BESSELJ" => bessel_j(x, n),
                "BESSELK" => bessel_k(x, n)?,
                _ => bessel_y(x, n)?,
            };
            Ok(num_val(res))
        }

        // ---- Error functions (4) ----
        "ERF" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let lower = eval_num_arg(host, &args[0])?;
            if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let upper = eval_num_arg(host, a)?;
                Ok(num_val(erf_f64(upper) - erf_f64(lower)))
            } else {
                Ok(num_val(erf_f64(lower)))
            }
        }
        "ERF.PRECISE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            Ok(num_val(erf_f64(x)))
        }
        "ERFC" | "ERFC.PRECISE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            Ok(num_val(erfc_f64(x)))
        }

        // ---- Cross-base conversions (6) ----
        "BIN2HEX" => eval_cross_base(host, args, Radix::Bin, Radix::Hex),
        "BIN2OCT" => eval_cross_base(host, args, Radix::Bin, Radix::Oct),
        "HEX2BIN" => eval_cross_base(host, args, Radix::Hex, Radix::Bin),
        "HEX2OCT" => eval_cross_base(host, args, Radix::Hex, Radix::Oct),
        "OCT2BIN" => eval_cross_base(host, args, Radix::Oct, Radix::Bin),
        "OCT2HEX" => eval_cross_base(host, args, Radix::Oct, Radix::Hex),

        // ---- Unit conversion (1) ----
        "CONVERT" => eval_convert(host, args),

        _ => Err(FormulaError::Name),
    }
}
