use super::functions::{
    EvalHost, bool_val, check_array_dims, coerce_to_bool, coerce_to_number, coerce_to_string,
    compare_scalars, eval_num_arg, eval_num_arg_opt, eval_str_arg, for_each_arg_scalar_sparse,
    get_matrix, num_val, round_half_away, str_val,
};
use super::regex::{Regex, expand_replacement};
use super::types::{
    ArrayVal, Ast, EXCEL_MAX_COLS, EXCEL_MAX_ROWS, FormulaError, FormulaScalar, FormulaValue,
};
use crate::core::ooxml::write_col_letters;

fn format_with_commas(val: f64, decimals: i32, no_commas: bool) -> String {
    let rounded = round_half_away(val, decimals as f64);
    let neg = rounded < 0.0;
    let abs_v = rounded.abs();
    let dec = decimals.max(0) as usize;
    let raw = format!("{abs_v:.dec$}");
    let (int_part, frac_part) = match raw.find('.') {
        Some(dot) => (&raw[..dot], Some(&raw[dot..])),
        None => (raw.as_str(), None),
    };
    let mut out = String::with_capacity(raw.len() + int_part.len() / 3 + 2);
    if neg {
        out.push('-');
    }
    if no_commas || int_part.len() <= 3 {
        out.push_str(int_part);
    } else {
        let rem = int_part.len() % 3;
        if rem > 0 {
            out.push_str(&int_part[..rem]);
            if int_part.len() > rem {
                out.push(',');
            }
        }
        let rest = &int_part[rem..];
        for (i, ch) in rest.chars().enumerate() {
            if i > 0 && i % 3 == 0 {
                out.push(',');
            }
            out.push(ch);
        }
    }
    if let Some(fp) = frac_part {
        out.push_str(fp);
    }
    out
}

fn format_dollar(val: f64, decimals: i32) -> String {
    let rounded = round_half_away(val, decimals as f64);
    let neg = rounded < 0.0;
    let body = format_with_commas(rounded.abs(), decimals, false);
    if neg {
        format!("(${body})")
    } else {
        format!("${body}")
    }
}

fn scalar_to_text(sc: &FormulaScalar, strict: bool) -> String {
    match sc {
        FormulaScalar::Empty => String::new(),
        FormulaScalar::Str(s) => {
            if strict {
                format!("\"{}\"", s.replace('"', "\"\""))
            } else {
                s.clone()
            }
        }
        FormulaScalar::Number(_) | FormulaScalar::Bool(_) => {
            coerce_to_string(sc).unwrap_or_default()
        }
        FormulaScalar::Error(e) => e.as_str().to_owned(),
    }
}

fn encode_url(s: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        }
    }
    out
}

fn sheet_needs_quoting(name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let bytes = name.as_bytes();
    if bytes[0].is_ascii_digit() {
        return true;
    }
    !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
}

fn lookup_vector_search(target: &FormulaScalar, vec: &[FormulaScalar]) -> Option<usize> {
    let mut last_le = None;
    for (i, item) in vec.iter().enumerate() {
        if matches!(item, FormulaScalar::Empty | FormulaScalar::Error(_)) {
            continue;
        }
        // Excel LOOKUP only compares values of the same type
        let same_type = matches!(
            (target, item),
            (FormulaScalar::Number(_), FormulaScalar::Number(_))
                | (FormulaScalar::Str(_), FormulaScalar::Str(_))
                | (FormulaScalar::Bool(_), FormulaScalar::Bool(_))
        );
        if !same_type {
            continue;
        }
        if let Ok(cmp) = compare_scalars(item, target) {
            if cmp <= 0 {
                last_le = Some(i);
            } else {
                break;
            }
        }
    }
    last_le
}

fn parse_numbervalue(text: &str, dec_sep: &str, grp_sep: &str) -> Result<f64, FormulaError> {
    let dec_ch = dec_sep.chars().next();
    let grp_ch = grp_sep.chars().next();
    if dec_ch.is_none() || (dec_ch == grp_ch) {
        return Err(FormulaError::Value);
    }
    let dec_c = dec_ch.unwrap();
    let clean: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if clean.is_empty() {
        return Ok(0.0);
    }
    let mut pct_count = 0usize;
    let mut end = clean.len();
    while end > 0 && clean.as_bytes()[end - 1] == b'%' {
        pct_count += 1;
        end -= 1;
    }
    let core = &clean[..end];
    if core.is_empty() {
        return Err(FormulaError::Value);
    }
    let parts: Vec<&str> = core.split(dec_c).collect();
    if parts.len() > 2 {
        return Err(FormulaError::Value);
    }
    let int_part = if let Some(gc) = grp_ch {
        parts[0].replace(gc, "")
    } else {
        parts[0].to_owned()
    };
    let frac_part = if parts.len() == 2 {
        if let Some(gc) = grp_ch
            && parts[1].contains(gc)
        {
            return Err(FormulaError::Value);
        }
        Some(parts[1])
    } else {
        None
    };
    let normalized = match frac_part {
        Some(fp) => format!("{int_part}.{fp}"),
        None => int_part,
    };
    let val: f64 = normalized.parse().map_err(|_| FormulaError::Value)?;
    if !val.is_finite() {
        return Err(FormulaError::Num);
    }
    let scale = 100.0_f64.powi(pct_count as i32);
    Ok(val / scale)
}

pub(super) fn eval_text_lookup_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Option<Result<FormulaValue, FormulaError>> {
    Some(match fn_name {
        "LOOKUP" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let target = host.eval_expr(&args[0]).into_scalar();
            if let FormulaScalar::Error(e) = target {
                return Some(Err(e));
            }
            let m1 = match get_matrix(host, &args[1]) {
                Ok(m) => m,
                Err(e) => return Some(Err(e)),
            };
            if args.len() == 3 {
                let m2 = match get_matrix(host, &args[2]) {
                    Ok(m) => m,
                    Err(e) => return Some(Err(e)),
                };
                let mut lvec = Vec::with_capacity(m1.rows() * m1.cols());
                for r in 0..m1.rows() {
                    for c in 0..m1.cols() {
                        lvec.push(m1.get(host, r, c));
                    }
                }
                let mut rvec = Vec::with_capacity(m2.rows() * m2.cols());
                for r in 0..m2.rows() {
                    for c in 0..m2.cols() {
                        rvec.push(m2.get(host, r, c));
                    }
                }
                let Some(idx) = lookup_vector_search(&target, &lvec) else {
                    return Some(Err(FormulaError::Na));
                };
                Ok(FormulaValue::Scalar(
                    rvec.get(idx)
                        .cloned()
                        .unwrap_or(FormulaScalar::Error(FormulaError::Na)),
                ))
            } else {
                let rows = m1.rows();
                let cols = m1.cols();
                if rows == 0 || cols == 0 {
                    return Some(Err(FormulaError::Na));
                }
                if rows >= cols {
                    let lvec: Vec<FormulaScalar> = (0..rows).map(|r| m1.get(host, r, 0)).collect();
                    let Some(idx) = lookup_vector_search(&target, &lvec) else {
                        return Some(Err(FormulaError::Na));
                    };
                    Ok(FormulaValue::Scalar(m1.get(host, idx, cols - 1)))
                } else {
                    let lvec: Vec<FormulaScalar> = (0..cols).map(|c| m1.get(host, 0, c)).collect();
                    let Some(idx) = lookup_vector_search(&target, &lvec) else {
                        return Some(Err(FormulaError::Na));
                    };
                    Ok(FormulaValue::Scalar(m1.get(host, rows - 1, idx)))
                }
            }
        }
        "ADDRESS" => {
            if args.len() < 2 || args.len() > 5 {
                return Some(Err(FormulaError::Value));
            }
            let r = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let c = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let abs_num = match eval_num_arg_opt(host, args, 2, 1.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            let a1 = if let Some(a) = args.get(3)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let sc = host.eval_expr(a).into_scalar();
                match coerce_to_bool(&sc) {
                    Ok(b) => b,
                    Err(e) => return Some(Err(e)),
                }
            } else {
                true
            };
            let sheet_text = if let Some(a) = args.get(4)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                match eval_str_arg(host, a) {
                    Ok(s) => Some(s),
                    Err(e) => return Some(Err(e)),
                }
            } else {
                None
            };
            if r < 1
                || r > (EXCEL_MAX_ROWS as i64)
                || c < 1
                || c > (EXCEL_MAX_COLS as i64)
                || !(1..=4).contains(&abs_num)
            {
                return Some(Err(FormulaError::Value));
            }
            let cell_str = if a1 {
                let mut col_buf = Vec::new();
                write_col_letters(&mut col_buf, (c - 1) as usize);
                let col_str = String::from_utf8(col_buf).unwrap_or_default();
                match abs_num {
                    1 => format!("${col_str}${r}"),
                    2 => format!("{col_str}${r}"),
                    3 => format!("${col_str}{r}"),
                    _ => format!("{col_str}{r}"),
                }
            } else {
                match abs_num {
                    1 => format!("R{r}C{c}"),
                    2 => format!("R{r}C[{c}]"),
                    3 => format!("R[{r}]C{c}"),
                    _ => format!("R[{r}]C[{c}]"),
                }
            };
            let full = match sheet_text {
                Some(sh) if !sh.is_empty() => {
                    if sheet_needs_quoting(&sh) {
                        format!("'{}'!{cell_str}", sh.replace('\'', "''"))
                    } else {
                        format!("{sh}!{cell_str}")
                    }
                }
                _ => cell_str,
            };
            Ok(str_val(full))
        }
        "FORMULATEXT" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let Some(res) = host.resolve_ref(&args[0]) else {
                return Some(Err(FormulaError::Na));
            };
            let rr = match res {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            match host.get_cell_formula(rr.sheet_start, rr.r0, rr.c0) {
                Some(f) => {
                    let txt = if f.starts_with('=') {
                        f.to_owned()
                    } else {
                        format!("={f}")
                    };
                    Ok(str_val(txt))
                }
                None => Err(FormulaError::Na),
            }
        }
        "SHEET" => {
            if args.len() > 1 {
                return Some(Err(FormulaError::Value));
            }
            if args.is_empty() || matches!(args[0], Ast::Lit(FormulaScalar::Empty)) {
                return Some(Ok(num_val((host.current_sheet() + 1) as f64)));
            }
            if let Some(res) = host.resolve_ref(&args[0]) {
                return Some(res.map(|rr| num_val((rr.sheet_start + 1) as f64)));
            }
            let name = match eval_str_arg(host, &args[0]) {
                Ok(s) => s,
                Err(e) => return Some(Err(e)),
            };
            match host.resolve_sheet_name(&name) {
                Some(idx) => Ok(num_val((idx + 1) as f64)),
                None => Err(FormulaError::Na),
            }
        }
        "SHEETS" => {
            if args.len() > 1 {
                return Some(Err(FormulaError::Value));
            }
            if args.is_empty() || matches!(args[0], Ast::Lit(FormulaScalar::Empty)) {
                return Some(Ok(num_val(host.sheet_count() as f64)));
            }
            match host.resolve_ref(&args[0]) {
                Some(Ok(rr)) => Ok(num_val((rr.sheet_end - rr.sheet_start + 1) as f64)),
                Some(Err(e)) => Err(e),
                None => Err(FormulaError::Value),
            }
        }
        "AREAS" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            if let Ast::Union { areas } = &args[0] {
                for a in areas {
                    match host.resolve_ref(a) {
                        Some(Ok(_)) => {}
                        Some(Err(e)) => return Some(Err(e)),
                        None => return Some(Err(FormulaError::Value)),
                    }
                }
                return Some(Ok(num_val(areas.len() as f64)));
            }
            match host.resolve_ref(&args[0]) {
                Some(Ok(_)) => Ok(num_val(1.0)),
                Some(Err(e)) => Err(e),
                None => Err(FormulaError::Value),
            }
        }
        "HYPERLINK" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            if args.len() == 2 && !matches!(args[1], Ast::Lit(FormulaScalar::Empty)) {
                Ok(host.eval_expr(&args[1]))
            } else {
                Ok(host.eval_expr(&args[0]))
            }
        }
        "NUMBERVALUE" => {
            if args.is_empty() || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let text = match eval_str_arg(host, &args[0]) {
                Ok(s) => s,
                Err(e) => return Some(Err(e)),
            };
            let dec = if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                match eval_str_arg(host, a) {
                    Ok(s) => s,
                    Err(e) => return Some(Err(e)),
                }
            } else {
                ".".to_owned()
            };
            let grp = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                match eval_str_arg(host, a) {
                    Ok(s) => s,
                    Err(e) => return Some(Err(e)),
                }
            } else if dec == "," {
                ".".to_owned()
            } else {
                ",".to_owned()
            };
            parse_numbervalue(&text, &dec, &grp).map(num_val)
        }
        "FIXED" => {
            if args.is_empty() || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let dec = match eval_num_arg_opt(host, args, 1, 2.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            let no_commas = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                let sc = host.eval_expr(a).into_scalar();
                match coerce_to_bool(&sc) {
                    Ok(b) => b,
                    Err(e) => return Some(Err(e)),
                }
            } else {
                false
            };
            Ok(str_val(format_with_commas(n, dec, no_commas)))
        }
        "DOLLAR" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let dec = match eval_num_arg_opt(host, args, 1, 2.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            Ok(str_val(format_dollar(n, dec)))
        }
        "UNICHAR" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let n = match eval_num_arg(host, &args[0]) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            if n <= 0 || n > 0x10_FFFF {
                return Some(Err(FormulaError::Value));
            }
            match char::from_u32(n as u32) {
                Some(ch) => Ok(str_val(ch.to_string())),
                None => Err(FormulaError::Na),
            }
        }
        "UNICODE" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            match s.chars().next() {
                Some(ch) => Ok(num_val((ch as u32) as f64)),
                None => Err(FormulaError::Value),
            }
        }
        "VALUETOTEXT" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let fmt = match eval_num_arg_opt(host, args, 1, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if fmt != 0 && fmt != 1 {
                return Some(Err(FormulaError::Value));
            }
            let sc = host.eval_expr(&args[0]).into_scalar();
            Ok(str_val(scalar_to_text(&sc, fmt == 1)))
        }
        "ARRAYTOTEXT" => {
            if args.is_empty() || args.len() > 2 {
                return Some(Err(FormulaError::Value));
            }
            let fmt = match eval_num_arg_opt(host, args, 1, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if fmt != 0 && fmt != 1 {
                return Some(Err(FormulaError::Value));
            }
            let m = match get_matrix(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let rows = m.rows();
            let cols = m.cols();
            if fmt == 0 {
                let mut parts = Vec::with_capacity(rows * cols);
                for r in 0..rows {
                    for c in 0..cols {
                        parts.push(scalar_to_text(&m.get(host, r, c), false));
                    }
                }
                Ok(str_val(parts.join(", ")))
            } else {
                let mut row_strs = Vec::with_capacity(rows);
                for r in 0..rows {
                    let mut col_strs = Vec::with_capacity(cols);
                    for c in 0..cols {
                        col_strs.push(scalar_to_text(&m.get(host, r, c), true));
                    }
                    row_strs.push(col_strs.join(","));
                }
                Ok(str_val(format!("{{{}}}", row_strs.join(";"))))
            }
        }
        "ENCODEURL" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let s = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            Ok(str_val(encode_url(&s)))
        }
        "ISFORMULA" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let Some(res) = host.resolve_ref(&args[0]) else {
                return Some(Err(FormulaError::Value));
            };
            let rr = match res {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            Ok(bool_val(
                host.get_cell_formula(rr.sheet_start, rr.r0, rr.c0)
                    .is_some(),
            ))
        }
        "ISEVEN" | "ISODD" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let sc = host.eval_expr(&args[0]).into_scalar();
            if matches!(sc, FormulaScalar::Bool(_)) {
                return Some(Err(FormulaError::Value));
            }
            let n = match coerce_to_number(&sc) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let is_even = n % 2 == 0;
            Ok(bool_val(if fn_name == "ISEVEN" {
                is_even
            } else {
                !is_even
            }))
        }
        "ISREF" => {
            if args.len() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let is_r = if let Ast::Union { areas } = &args[0] {
                areas
                    .iter()
                    .all(|a| matches!(host.resolve_ref(a), Some(Ok(_))))
            } else {
                matches!(host.resolve_ref(&args[0]), Some(Ok(_)))
            };
            Ok(bool_val(is_r))
        }
        "WRAPROWS" | "WRAPCOLS" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let m = match get_matrix(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            if m.rows() != 1 && m.cols() != 1 {
                return Some(Err(FormulaError::Value));
            }
            let wrap = match eval_num_arg(host, &args[1]) {
                Ok(v) => v.trunc() as isize,
                Err(e) => return Some(Err(e)),
            };
            if wrap < 1 {
                return Some(Err(FormulaError::Num));
            }
            let wrap = wrap as usize;
            let pad = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                host.eval_expr(a).into_scalar()
            } else {
                FormulaScalar::Error(FormulaError::Na)
            };
            let mut flat = Vec::with_capacity(m.rows() * m.cols());
            for r in 0..m.rows() {
                for c in 0..m.cols() {
                    flat.push(m.get(host, r, c));
                }
            }
            let n = flat.len();
            if fn_name == "WRAPROWS" {
                let out_cols = wrap;
                let out_rows = n.div_ceil(wrap).max(1);
                let total = match check_array_dims(out_rows, out_cols) {
                    Ok(t) => t,
                    Err(e) => return Some(Err(e)),
                };
                let mut items = Vec::with_capacity(total);
                for i in 0..total {
                    items.push(flat.get(i).cloned().unwrap_or_else(|| pad.clone()));
                }
                Ok(FormulaValue::Array(ArrayVal {
                    rows: out_rows,
                    cols: out_cols,
                    items,
                }))
            } else {
                let out_rows = wrap;
                let out_cols = n.div_ceil(wrap).max(1);
                let total = match check_array_dims(out_rows, out_cols) {
                    Ok(t) => t,
                    Err(e) => return Some(Err(e)),
                };
                let mut items = vec![pad.clone(); total];
                for (i, val) in flat.into_iter().enumerate() {
                    let c = i / out_rows;
                    let r = i % out_rows;
                    items[r * out_cols + c] = val;
                }
                Ok(FormulaValue::Array(ArrayVal {
                    rows: out_rows,
                    cols: out_cols,
                    items,
                }))
            }
        }
        "EXPAND" => {
            if args.len() < 2 || args.len() > 4 {
                return Some(Err(FormulaError::Value));
            }
            let m = match get_matrix(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let src_r = m.rows();
            let src_c = m.cols();
            let target_r = if matches!(args[1], Ast::Lit(FormulaScalar::Empty)) {
                src_r as isize
            } else {
                match eval_num_arg(host, &args[1]) {
                    Ok(v) => v.trunc() as isize,
                    Err(e) => return Some(Err(e)),
                }
            };
            let target_c = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                match eval_num_arg(host, a) {
                    Ok(v) => v.trunc() as isize,
                    Err(e) => return Some(Err(e)),
                }
            } else {
                src_c as isize
            };
            if target_r < (src_r as isize) || target_c < (src_c as isize) {
                return Some(Err(FormulaError::Value));
            }
            let tr = target_r as usize;
            let tc = target_c as usize;
            let total = match check_array_dims(tr, tc) {
                Ok(t) => t,
                Err(e) => return Some(Err(e)),
            };
            let pad = if let Some(a) = args.get(3)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                host.eval_expr(a).into_scalar()
            } else {
                FormulaScalar::Error(FormulaError::Na)
            };
            let mut items = Vec::with_capacity(total);
            for r in 0..tr {
                for c in 0..tc {
                    if r < src_r && c < src_c {
                        items.push(m.get(host, r, c));
                    } else {
                        items.push(pad.clone());
                    }
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: tr,
                cols: tc,
                items,
            }))
        }
        "PERCENTOF" => {
            if args.len() != 2 {
                return Some(Err(FormulaError::Value));
            }
            let mut sum_sub = 0.0;
            if let Err(e) = for_each_arg_scalar_sparse(host, &args[0], |v, from_range| {
                if let FormulaScalar::Error(err) = v {
                    return Err(*err);
                }
                match v {
                    FormulaScalar::Number(n) => sum_sub += *n,
                    FormulaScalar::Bool(b) if !from_range => {
                        sum_sub += if *b { 1.0 } else { 0.0 };
                    }
                    _ => {}
                }
                Ok(())
            }) {
                return Some(Err(e));
            }
            let mut sum_all = 0.0;
            if let Err(e) = for_each_arg_scalar_sparse(host, &args[1], |v, from_range| {
                if let FormulaScalar::Error(err) = v {
                    return Err(*err);
                }
                match v {
                    FormulaScalar::Number(n) => sum_all += *n,
                    FormulaScalar::Bool(b) if !from_range => {
                        sum_all += if *b { 1.0 } else { 0.0 };
                    }
                    _ => {}
                }
                Ok(())
            }) {
                return Some(Err(e));
            }
            if sum_all == 0.0 {
                return Some(Err(FormulaError::Div0));
            }
            Ok(num_val(sum_sub / sum_all))
        }
        "REGEXTEST" => {
            if args.len() < 2 || args.len() > 3 {
                return Some(Err(FormulaError::Value));
            }
            let text = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let pat = match eval_str_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let cs = match eval_num_arg_opt(host, args, 2, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if cs != 0 && cs != 1 {
                return Some(Err(FormulaError::Value));
            }
            let rx = match Regex::compile_cached(&pat, cs == 1) {
                Ok(r) => r,
                Err(_) => return Some(Err(FormulaError::Value)),
            };
            Ok(bool_val(rx.is_match(&text)))
        }
        "REGEXEXTRACT" => {
            if args.len() < 2 || args.len() > 4 {
                return Some(Err(FormulaError::Value));
            }
            let text = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let pat = match eval_str_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let mode = match eval_num_arg_opt(host, args, 2, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            let cs = match eval_num_arg_opt(host, args, 3, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if !(0..=2).contains(&mode) || (cs != 0 && cs != 1) {
                return Some(Err(FormulaError::Value));
            }
            let rx = match Regex::compile_cached(&pat, cs == 1) {
                Ok(r) => r,
                Err(_) => return Some(Err(FormulaError::Value)),
            };
            match mode {
                0 => {
                    let Some(spans) = rx.find_captures(&text) else {
                        return Some(Err(FormulaError::Na));
                    };
                    let (s, e) = spans[0].unwrap_or((0, 0));
                    Ok(str_val(&text[s..e]))
                }
                1 => {
                    let all = rx.find_all_captures(&text);
                    if all.is_empty() {
                        return Some(Err(FormulaError::Na));
                    }
                    let cols = all.len();
                    let items = all
                        .into_iter()
                        .map(|sp| {
                            let (s, e) = sp[0].unwrap_or((0, 0));
                            FormulaScalar::Str(text[s..e].to_owned())
                        })
                        .collect();
                    Ok(FormulaValue::Array(ArrayVal {
                        rows: 1,
                        cols,
                        items,
                    }))
                }
                2 => {
                    let Some(spans) = rx.find_captures(&text) else {
                        return Some(Err(FormulaError::Na));
                    };
                    if spans.len() <= 1 {
                        let (s, e) = spans[0].unwrap_or((0, 0));
                        return Some(Ok(str_val(&text[s..e])));
                    }
                    let items: Vec<FormulaScalar> = spans[1..]
                        .iter()
                        .map(|opt| match opt {
                            Some((s, e)) => FormulaScalar::Str(text[*s..*e].to_owned()),
                            None => FormulaScalar::Str(String::new()),
                        })
                        .collect();
                    let cols = items.len();
                    Ok(FormulaValue::Array(ArrayVal {
                        rows: 1,
                        cols,
                        items,
                    }))
                }
                _ => Err(FormulaError::Value),
            }
        }
        "REGEXREPLACE" => {
            if args.len() < 3 || args.len() > 5 {
                return Some(Err(FormulaError::Value));
            }
            let text = match eval_str_arg(host, &args[0]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let pat = match eval_str_arg(host, &args[1]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let repl = match eval_str_arg(host, &args[2]) {
                Ok(v) => v,
                Err(e) => return Some(Err(e)),
            };
            let occ = match eval_num_arg_opt(host, args, 3, 0.0) {
                Ok(v) => v.trunc() as i64,
                Err(e) => return Some(Err(e)),
            };
            let cs = match eval_num_arg_opt(host, args, 4, 0.0) {
                Ok(v) => v.trunc() as i32,
                Err(e) => return Some(Err(e)),
            };
            if cs != 0 && cs != 1 {
                return Some(Err(FormulaError::Value));
            }
            let rx = match Regex::compile_cached(&pat, cs == 1) {
                Ok(r) => r,
                Err(_) => return Some(Err(FormulaError::Value)),
            };
            let all = rx.find_all_captures(&text);
            if all.is_empty() {
                return Some(Ok(str_val(text)));
            }
            if occ == 0 {
                let mut out = String::with_capacity(text.len());
                let mut last = 0usize;
                for spans in &all {
                    let (s, e) = spans[0].unwrap_or((last, last));
                    out.push_str(&text[last..s]);
                    out.push_str(&expand_replacement(&repl, &text, spans));
                    last = e;
                }
                out.push_str(&text[last..]);
                Ok(str_val(out))
            } else {
                let n = all.len() as i64;
                let target_idx = if occ > 0 { occ - 1 } else { n + occ };
                if target_idx < 0 || target_idx >= n {
                    return Some(Ok(str_val(text)));
                }
                let spans = &all[target_idx as usize];
                let (s, e) = spans[0].unwrap_or((0, 0));
                let mut out = String::with_capacity(text.len() + repl.len());
                out.push_str(&text[..s]);
                out.push_str(&expand_replacement(&repl, &text, spans));
                out.push_str(&text[e..]);
                Ok(str_val(out))
            }
        }
        _ => return None,
    })
}
