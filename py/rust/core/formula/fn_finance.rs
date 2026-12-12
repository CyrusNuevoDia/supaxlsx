use super::functions::{
    EvalHost, coerce_to_number, eval_num_arg, eval_num_arg_opt, for_each_scalar, num_val, pmt_calc,
};
use super::types::{Ast, FormulaError, FormulaScalar, FormulaValue};

fn collect_numeric_vector(host: &mut dyn EvalHost, arg: &Ast) -> Result<Vec<f64>, FormulaError> {
    let mut out = Vec::new();
    for_each_scalar(host, arg, |v| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        if matches!(v, FormulaScalar::Number(_)) {
            out.push(coerce_to_number(v)?);
        }
        Ok(())
    })?;
    Ok(out)
}

fn ipmt_calc(
    rate: f64,
    per: f64,
    nper: f64,
    pv: f64,
    fv: f64,
    t: i32,
) -> Result<f64, FormulaError> {
    if per < 1.0 || per > nper || nper <= 0.0 {
        return Err(FormulaError::Num);
    }
    let pmt = pmt_calc(rate, nper, pv, fv, t)?;
    if rate == 0.0 {
        return Ok(0.0);
    }
    if t == 1 && (per - 1.0).abs() < 1e-12 {
        return Ok(0.0);
    }
    let p = per - 1.0;
    let pow = (1.0 + rate).powf(p);
    let fv_prev = -(pv * pow + pmt * (1.0 + rate * (t as f64)) * (pow - 1.0) / rate);
    let ipmt = if t == 1 {
        fv_prev * rate / (1.0 + rate)
    } else {
        fv_prev * rate
    };
    Ok(ipmt)
}

fn xnpv_eval(rate: f64, values: &[f64], dates: &[f64]) -> Result<f64, FormulaError> {
    if rate <= -1.0 || values.is_empty() || values.len() != dates.len() {
        return Err(FormulaError::Num);
    }
    let d0 = dates[0].trunc();
    let mut sum = 0.0;
    for (&v, &d) in values.iter().zip(dates.iter()) {
        let dt = d.trunc();
        if dt < d0 {
            return Err(FormulaError::Num);
        }
        let exp = (dt - d0) / 365.0;
        let denom = (1.0 + rate).powf(exp);
        if !denom.is_finite() || denom == 0.0 {
            return Err(FormulaError::Num);
        }
        sum += v / denom;
    }
    if sum.is_finite() {
        Ok(sum)
    } else {
        Err(FormulaError::Num)
    }
}

fn xirr_calc(values: &[f64], dates: &[f64], guess: f64) -> Result<f64, FormulaError> {
    if values.len() < 2 || values.len() != dates.len() {
        return Err(FormulaError::Num);
    }
    let has_pos = values.iter().any(|&v| v > 0.0);
    let has_neg = values.iter().any(|&v| v < 0.0);
    if !has_pos || !has_neg {
        return Err(FormulaError::Num);
    }
    let d0 = dates[0].trunc();
    let mut exps = Vec::with_capacity(dates.len());
    for &d in dates {
        let dt = d.trunc();
        if dt < d0 {
            return Err(FormulaError::Num);
        }
        exps.push((dt - d0) / 365.0);
    }

    let eval_f_df = |r: f64| -> Option<(f64, f64)> {
        if r <= -1.0 {
            return None;
        }
        let base = 1.0 + r;
        let mut f = 0.0;
        let mut df = 0.0;
        for (&v, &e) in values.iter().zip(exps.iter()) {
            let p = base.powf(-e);
            if !p.is_finite() {
                return None;
            }
            f += v * p;
            df -= e * v * p / base;
        }
        if f.is_finite() && df.is_finite() {
            Some((f, df))
        } else {
            None
        }
    };

    let mut r = if guess <= -0.999999 { 0.1 } else { guess };
    for _ in 0..100 {
        let Some((f, df)) = eval_f_df(r) else {
            break;
        };
        if f.abs() < 1e-10 {
            return Ok(r);
        }
        if df.abs() < 1e-14 {
            break;
        }
        let step = f / df;
        let next = r - step;
        if next <= -1.0 {
            r = (r - 1.0) * 0.5;
        } else {
            r = next;
        }
        if step.abs() < 1e-10 {
            if let Some((fnxt, _)) = eval_f_df(r)
                && fnxt.abs() < 1e-6
            {
                return Ok(r);
            }
            break;
        }
    }

    // Fallback bracketed bisection
    let brackets = [
        (-0.9999, 0.0),
        (0.0, 1.0),
        (1.0, 10.0),
        (10.0, 100.0),
        (-0.9999, 10.0),
    ];
    for (mut lo, mut hi) in brackets {
        let (Some((mut flo, _)), Some((mut fhi, _))) = (eval_f_df(lo), eval_f_df(hi)) else {
            continue;
        };
        if flo.abs() < 1e-9 {
            return Ok(lo);
        }
        if fhi.abs() < 1e-9 {
            return Ok(hi);
        }
        if flo * fhi > 0.0 {
            continue;
        }
        for _ in 0..120 {
            let mid = 0.5 * (lo + hi);
            let Some((fmid, _)) = eval_f_df(mid) else {
                break;
            };
            if fmid.abs() < 1e-10 || (hi - lo).abs() < 1e-11 {
                return Ok(mid);
            }
            if flo * fmid <= 0.0 {
                hi = mid;
                fhi = fmid;
            } else {
                lo = mid;
                flo = fmid;
            }
            let _ = fhi;
        }
    }
    Err(FormulaError::Num)
}

pub(super) fn eval_finance_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Option<Result<FormulaValue, FormulaError>> {
    Some(match fn_name {
        "XNPV" => {
            if args.len() != 3 {
                return Some(Err(FormulaError::Value));
            }
            let rate = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let values = match collect_numeric_vector(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let dates = match collect_numeric_vector(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            xnpv_eval(rate, &values, &dates).map(num_val)
        }
        "XIRR" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let values = match collect_numeric_vector(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let dates = match collect_numeric_vector(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let guess = match eval_num_arg_opt(host, args, 2, 0.1) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            xirr_calc(&values, &dates, guess).map(num_val)
        }
        "MIRR" => {
            if args.len() != 3 {
                return Some(Err(FormulaError::Value));
            }
            let values = match collect_numeric_vector(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let fin_rate = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let reinv_rate = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let n = values.len();
            if n < 2 || fin_rate == -1.0 || reinv_rate == -1.0 {
                return Some(Err(FormulaError::Div0));
            }
            let mut fv_pos = 0.0;
            let mut pv_neg = 0.0;
            let mut has_pos = false;
            let mut has_neg = false;
            for (i, &v) in values.iter().enumerate() {
                if v > 0.0 {
                    has_pos = true;
                    fv_pos += v * (1.0 + reinv_rate).powi((n - 1 - i) as i32);
                } else if v < 0.0 {
                    has_neg = true;
                    pv_neg += v / (1.0 + fin_rate).powi(i as i32);
                }
            }
            if !has_pos || !has_neg || pv_neg == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            let ratio = -fv_pos / pv_neg;
            if ratio < 0.0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val(ratio.powf(1.0 / ((n - 1) as f64)) - 1.0))
        }
        "IPMT" | "PPMT" => {
            if args.len() < 4 || args.len() > 6 {
                return Some(Err(FormulaError::Value));
            }
            let rate = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let per = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let nper = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let pv = match eval_num_arg(host, &args[3]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let fv = match eval_num_arg_opt(host, args, 4, 0.0) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let t_raw = match eval_num_arg_opt(host, args, 5, 0.0) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let t = if t_raw != 0.0 { 1 } else { 0 };
            let ipmt = match ipmt_calc(rate, per, nper, pv, fv, t) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if fn_name == "IPMT" {
                Ok(num_val(ipmt))
            } else {
                pmt_calc(rate, nper, pv, fv, t).map(|pmt| num_val(pmt - ipmt))
            }
        }
        "CUMIPMT" | "CUMPRINC" => {
            if args.len() != 6 {
                return Some(Err(FormulaError::Value));
            }
            let rate = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let nper = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let pv = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let start_p = match eval_num_arg(host, &args[3]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let end_p = match eval_num_arg(host, &args[4]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let t_num = match eval_num_arg(host, &args[5]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let nper_i = nper.trunc() as i64;
            if rate <= 0.0
                || nper <= 0.0
                || pv <= 0.0
                || start_p < 1
                || end_p < 1
                || start_p > end_p
                || end_p > nper_i
                || (t_num != 0.0 && t_num != 1.0)
            {
                return Some(Err(FormulaError::Num));
            }
            let t = t_num as i32;
            let pmt = match pmt_calc(rate, nper, pv, 0.0, t) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mut total = 0.0;
            for p in start_p..=end_p {
                let ip = match ipmt_calc(rate, p as f64, nper, pv, 0.0, t) {
                    Ok(v) => v,
                    Err(e) => return Some(Err(e)),
                };
                if fn_name == "CUMIPMT" {
                    total += ip;
                } else {
                    total += pmt - ip;
                }
            }
            Ok(num_val(total))
        }
        "SLN" => {
            if args.len() != 3 {
                return Some(Err(FormulaError::Value));
            }
            let cost = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let salvage = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let life = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if life == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            Ok(num_val((cost - salvage) / life))
        }
        "SYD" => {
            if args.len() != 4 {
                return Some(Err(FormulaError::Value));
            }
            let cost = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let salvage = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let life = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let per = match eval_num_arg(host, &args[3]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if life <= 0.0 || per <= 0.0 || per > life {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val(
                (cost - salvage) * (life - per + 1.0) * 2.0 / (life * (life + 1.0)),
            ))
        }
        "DB" => {
            if args.len() < 4 || args.len() > 5 {
                return Some(Err(FormulaError::Value));
            }
            let cost = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let salvage = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let life = match eval_num_arg(host, &args[2]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            let period = match eval_num_arg(host, &args[3]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            let month = match eval_num_arg_opt(host, args, 4, 12.0) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            let max_period = if month == 12.0 { life } else { life + 1.0 };
            if cost < 0.0
                || salvage < 0.0
                || life <= 0.0
                || period < 1.0
                || period > max_period
                || !(1.0..=12.0).contains(&month)
            {
                return Some(Err(FormulaError::Num));
            }
            if cost == 0.0 {
                return Some(Ok(num_val(0.0)));
            }
            let raw_rate = 1.0 - (salvage / cost).powf(1.0 / life);
            let rate = (raw_rate * 1000.0).round() / 1000.0;
            let mut total = 0.0;
            let p_int = period as i64;
            let life_int = life as i64;
            let mut dep = 0.0;
            for p in 1..=p_int {
                if p == 1 {
                    dep = cost * rate * month / 12.0;
                } else if p == life_int + 1 {
                    dep = (cost - total) * rate * (12.0 - month) / 12.0;
                } else {
                    dep = (cost - total) * rate;
                }
                total += dep;
            }
            Ok(num_val(dep))
        }
        "DDB" => {
            if args.len() < 4 || args.len() > 5 {
                return Some(Err(FormulaError::Value));
            }
            let cost = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let salvage = match eval_num_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let life = match eval_num_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let period = match eval_num_arg(host, &args[3]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let factor = match eval_num_arg_opt(host, args, 4, 2.0) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if cost < 0.0
                || salvage < 0.0
                || life <= 0.0
                || period <= 0.0
                || period > life
                || factor <= 0.0
            {
                return Some(Err(FormulaError::Num));
            }
            let rate = (factor / life).min(1.0);
            let mut book = cost;
            let mut dep = 0.0;
            let p_end = period.ceil() as i64;
            for _ in 1..=p_end {
                dep = (book * rate).min((book - salvage).max(0.0));
                book -= dep;
            }
            Ok(num_val(dep))
        }
        "EFFECT" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let nom = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let npery = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            if nom <= 0.0 || npery < 1.0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val((1.0 + nom / npery).powf(npery) - 1.0))
        }
        "NOMINAL" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let eff = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let npery = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc(),
                Err(e) => return Some(Err(e)),
            };
            if eff <= 0.0 || npery < 1.0 {
                return Some(Err(FormulaError::Num));
            }
            Ok(num_val(npery * ((eff + 1.0).powf(1.0 / npery) - 1.0)))
        }
        _ => return None,
    })
}
