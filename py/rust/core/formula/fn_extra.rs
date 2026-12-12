use std::cell::Cell;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::f64::consts::PI;

use super::functions::{
    EvalHost, MatrixSrc, check_array_dims, coerce_to_bool, coerce_to_string, compare_scalars,
    eval_num_arg, eval_str_arg, get_matrix, num_val, search_wildcard, str_val,
};
use super::types::{ArrayVal, Ast, FormulaError, FormulaScalar, FormulaValue, LambdaVal};
use crate::core::ooxml::write_col_letters;

pub const EXTRA_FN_NAMES: &[&str] = &[
    // Database (12)
    "DAVERAGE",
    "DCOUNT",
    "DCOUNTA",
    "DGET",
    "DMAX",
    "DMIN",
    "DPRODUCT",
    "DSTDEV",
    "DSTDEVP",
    "DSUM",
    "DVAR",
    "DVARP",
    // Trig / Math / Rounding (8)
    "ACOT",
    "ACOTH",
    "COTH",
    "CSCH",
    "SECH",
    "MUNIT",
    "RANDARRAY",
    "ECMA.CEILING",
    // Byte-oriented & East-Asian / Locale Text (11)
    "LENB",
    "LEFTB",
    "RIGHTB",
    "MIDB",
    "FINDB",
    "SEARCHB",
    "REPLACEB",
    "ASC",
    "DBCS",
    "JIS",
    "BAHTTEXT",
    // Info & XML (3)
    "CELL",
    "INFO",
    "FILTERXML",
    // Excel 365 Analytics (3)
    "TRIMRANGE",
    "GROUPBY",
    "PIVOTBY",
];

// ============================================================================
// Pyodide-safe thread-local xorshift64* PRNG
// ============================================================================

thread_local! {
    static RAND_STATE: Cell<u64> = const { Cell::new(0x9E37_79B9_7F4A_7C15) };
}

fn next_rand_f64() -> f64 {
    RAND_STATE.with(|cell| {
        let mut x = cell.get();
        if x == 0 {
            x = 0x9E37_79B9_7F4A_7C15;
        }
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        cell.set(x);
        let mixed = x.wrapping_mul(0x2545_F491_4F6C_DD1D);
        ((mixed >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    })
}

// ============================================================================
// Public trim_matrix (shared with Excel 365 trim-ref syntax)
// ============================================================================

pub fn trim_matrix(rows: Vec<Vec<FormulaScalar>>, trim_rows: i32, trim_cols: i32) -> FormulaValue {
    if rows.is_empty() {
        return FormulaValue::Scalar(FormulaScalar::Empty);
    }
    let col_count = rows.iter().map(Vec::len).max().unwrap_or(0);
    if col_count == 0 {
        return FormulaValue::Scalar(FormulaScalar::Empty);
    }

    let is_blank = |sc: &FormulaScalar| matches!(sc, FormulaScalar::Empty);

    let mut r_start = 0usize;
    let mut r_end = rows.len() - 1;

    if (trim_rows & 1) != 0 {
        while r_start <= r_end && rows[r_start].iter().all(is_blank) {
            r_start += 1;
        }
    }
    if r_start > r_end {
        return FormulaValue::Scalar(FormulaScalar::Empty);
    }
    if (trim_rows & 2) != 0 {
        while r_end > r_start && rows[r_end].iter().all(is_blank) {
            r_end -= 1;
        }
        if rows[r_end].iter().all(is_blank) {
            return FormulaValue::Scalar(FormulaScalar::Empty);
        }
    }

    let col_is_blank = |c: usize| -> bool {
        (r_start..=r_end).all(|r| {
            rows[r]
                .get(c)
                .is_none_or(|sc| matches!(sc, FormulaScalar::Empty))
        })
    };

    let mut c_start = 0usize;
    let mut c_end = col_count - 1;

    if (trim_cols & 1) != 0 {
        while c_start <= c_end && col_is_blank(c_start) {
            c_start += 1;
        }
    }
    if c_start > c_end {
        return FormulaValue::Scalar(FormulaScalar::Empty);
    }
    if (trim_cols & 2) != 0 {
        while c_end > c_start && col_is_blank(c_end) {
            c_end -= 1;
        }
        if col_is_blank(c_end) {
            return FormulaValue::Scalar(FormulaScalar::Empty);
        }
    }

    let out_rows = r_end - r_start + 1;
    let out_cols = c_end - c_start + 1;
    if out_rows == 1 && out_cols == 1 {
        let cell = rows[r_start]
            .get(c_start)
            .cloned()
            .unwrap_or(FormulaScalar::Empty);
        return FormulaValue::Scalar(cell);
    }

    let mut items = Vec::with_capacity(out_rows * out_cols);
    for row in &rows[r_start..=r_end] {
        for c in c_start..=c_end {
            items.push(row.get(c).cloned().unwrap_or(FormulaScalar::Empty));
        }
    }
    FormulaValue::Array(ArrayVal {
        rows: out_rows,
        cols: out_cols,
        items,
    })
}

// ============================================================================
// Main Dispatcher
// ============================================================================

pub fn eval_extra_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Result<FormulaValue, FormulaError> {
    match fn_name {
        // 1. Database functions (12)
        "DAVERAGE" | "DCOUNT" | "DCOUNTA" | "DGET" | "DMAX" | "DMIN" | "DPRODUCT" | "DSTDEV"
        | "DSTDEVP" | "DSUM" | "DVAR" | "DVARP" => eval_database_fn(host, fn_name, args),

        // 2. Remaining Trig / Math / Rounding (8)
        "ACOT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let res = if x == 0.0 {
                PI / 2.0
            } else if x > 0.0 {
                (1.0 / x).atan()
            } else {
                PI + (1.0 / x).atan()
            };
            Ok(num_val(res))
        }
        "ACOTH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x.abs() <= 1.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val((1.0 / x).atanh()))
        }
        "COTH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x == 0.0 {
                return Err(FormulaError::Div0);
            }
            Ok(num_val(1.0 / x.tanh()))
        }
        "CSCH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x == 0.0 {
                return Err(FormulaError::Div0);
            }
            Ok(num_val(1.0 / x.sinh()))
        }
        "SECH" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            Ok(num_val(1.0 / x.cosh()))
        }
        "MUNIT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let dim = eval_num_arg(host, &args[0])?.trunc() as isize;
            if dim <= 0 {
                return Err(FormulaError::Value);
            }
            let n = dim as usize;
            check_array_dims(n, n)?;
            let mut items = Vec::with_capacity(n * n);
            for r in 0..n {
                for c in 0..n {
                    items.push(FormulaScalar::Number(if r == c { 1.0 } else { 0.0 }));
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: n,
                cols: n,
                items,
            }))
        }
        "RANDARRAY" => eval_randarray(host, args),
        "ECMA.CEILING" => eval_ecma_ceiling(host, args),

        // 3. Byte-oriented & East-Asian / Locale Text (11)
        "LENB" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(num_val(dbcs_byte_len(&s) as f64))
        }
        "LEFTB" => eval_leftb(host, args),
        "RIGHTB" => eval_rightb(host, args),
        "MIDB" => eval_midb(host, args),
        "FINDB" => eval_findb(host, args),
        "SEARCHB" => eval_searchb(host, args),
        "REPLACEB" => eval_replaceb(host, args),
        "ASC" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(str_val(convert_asc(&s)))
        }
        "DBCS" | "JIS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(str_val(convert_dbcs(&s)))
        }
        "BAHTTEXT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let n = eval_num_arg(host, &args[0])?;
            Ok(str_val(format_bahttext(n)?))
        }

        // 4. Info & XML (3)
        "CELL" => eval_cell(host, args),
        "INFO" => eval_info(host, args),
        "FILTERXML" => eval_filterxml(host, args),

        // 5. Excel 365 Analytics (3)
        "TRIMRANGE" => eval_trimrange(host, args),
        "GROUPBY" => eval_groupby(host, args),
        "PIVOTBY" => eval_pivotby(host, args),

        _ => Err(FormulaError::Name),
    }
}

// ============================================================================
// 1. Database Functions
// ============================================================================

#[derive(Clone, Copy)]
enum DbCmpOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

#[derive(Clone, Copy)]
enum WildTok {
    Star,
    Any,
    Lit(char),
}

struct CompiledWildcard {
    tokens: Vec<WildTok>,
    ascii_only: bool,
}

impl CompiledWildcard {
    fn compile(pat: &str) -> Self {
        let ascii_only = pat.is_ascii();
        let mut tokens = Vec::with_capacity(pat.len());
        let mut chars = pat.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '~' => {
                    if let Some(next) = chars.next() {
                        for lc in next.to_lowercase() {
                            tokens.push(WildTok::Lit(lc));
                        }
                    } else {
                        tokens.push(WildTok::Lit('~'));
                    }
                }
                '*' => {
                    if !matches!(tokens.last(), Some(WildTok::Star)) {
                        tokens.push(WildTok::Star);
                    }
                }
                '?' => tokens.push(WildTok::Any),
                other => {
                    for lc in other.to_lowercase() {
                        tokens.push(WildTok::Lit(lc));
                    }
                }
            }
        }
        Self { tokens, ascii_only }
    }

    fn matches(&self, text: &str) -> bool {
        if self.ascii_only && text.is_ascii() {
            let bytes = text.as_bytes();
            let (mut pi, mut ti) = (0usize, 0usize);
            let mut star_pi: Option<usize> = None;
            let mut star_ti = 0usize;
            while ti < bytes.len() {
                if pi < self.tokens.len() {
                    match self.tokens[pi] {
                        WildTok::Lit(c) if (c as u8) == bytes[ti].to_ascii_lowercase() => {
                            pi += 1;
                            ti += 1;
                            continue;
                        }
                        WildTok::Any => {
                            pi += 1;
                            ti += 1;
                            continue;
                        }
                        WildTok::Star => {
                            star_pi = Some(pi);
                            pi += 1;
                            star_ti = ti;
                            continue;
                        }
                        WildTok::Lit(_) => {}
                    }
                }
                if let Some(sp) = star_pi {
                    pi = sp + 1;
                    star_ti += 1;
                    ti = star_ti;
                } else {
                    return false;
                }
            }
            while pi < self.tokens.len() && matches!(self.tokens[pi], WildTok::Star) {
                pi += 1;
            }
            return pi == self.tokens.len();
        }

        let t_chars: Vec<char> = text.to_lowercase().chars().collect();
        let (mut pi, mut ti) = (0usize, 0usize);
        let mut star_pi: Option<usize> = None;
        let mut star_ti = 0usize;
        while ti < t_chars.len() {
            if pi < self.tokens.len() {
                match self.tokens[pi] {
                    WildTok::Lit(c) if c == t_chars[ti] => {
                        pi += 1;
                        ti += 1;
                        continue;
                    }
                    WildTok::Any => {
                        pi += 1;
                        ti += 1;
                        continue;
                    }
                    WildTok::Star => {
                        star_pi = Some(pi);
                        pi += 1;
                        star_ti = ti;
                        continue;
                    }
                    WildTok::Lit(_) => {}
                }
            }
            if let Some(sp) = star_pi {
                pi = sp + 1;
                star_ti += 1;
                ti = star_ti;
            } else {
                return false;
            }
        }
        while pi < self.tokens.len() && matches!(self.tokens[pi], WildTok::Star) {
            pi += 1;
        }
        pi == self.tokens.len()
    }
}

enum DbCriterion {
    Any,
    Cmp {
        op: DbCmpOp,
        rhs: FormulaScalar,
    },
    Wild {
        pattern: CompiledWildcard,
        negated: bool,
    },
}

fn compile_db_criterion(crit: &FormulaScalar) -> DbCriterion {
    match crit {
        FormulaScalar::Empty => DbCriterion::Any,
        FormulaScalar::Str(raw) => {
            if raw.is_empty() {
                return DbCriterion::Any;
            }
            let (op, rest) = if let Some(r) = raw.strip_prefix(">=") {
                (DbCmpOp::Ge, r)
            } else if let Some(r) = raw.strip_prefix("<=") {
                (DbCmpOp::Le, r)
            } else if let Some(r) = raw.strip_prefix("<>") {
                (DbCmpOp::Ne, r)
            } else if let Some(r) = raw.strip_prefix('>') {
                (DbCmpOp::Gt, r)
            } else if let Some(r) = raw.strip_prefix('<') {
                (DbCmpOp::Lt, r)
            } else if let Some(r) = raw.strip_prefix('=') {
                (DbCmpOp::Eq, r)
            } else {
                if raw.contains('*') || raw.contains('?') || raw.contains('~') {
                    return DbCriterion::Wild {
                        pattern: CompiledWildcard::compile(raw),
                        negated: false,
                    };
                }
                return DbCriterion::Cmp {
                    op: DbCmpOp::Eq,
                    rhs: FormulaScalar::Str(raw.clone()),
                };
            };

            let trimmed = rest.trim();
            if trimmed.is_empty() {
                return DbCriterion::Cmp {
                    op,
                    rhs: FormulaScalar::Empty,
                };
            }
            if trimmed.eq_ignore_ascii_case("true") {
                return DbCriterion::Cmp {
                    op,
                    rhs: FormulaScalar::Bool(true),
                };
            }
            if trimmed.eq_ignore_ascii_case("false") {
                return DbCriterion::Cmp {
                    op,
                    rhs: FormulaScalar::Bool(false),
                };
            }
            if let Ok(n) = trimmed.parse::<f64>()
                && n.is_finite()
            {
                return DbCriterion::Cmp {
                    op,
                    rhs: FormulaScalar::Number(n),
                };
            }
            if matches!(op, DbCmpOp::Eq | DbCmpOp::Ne)
                && (trimmed.contains('*') || trimmed.contains('?') || trimmed.contains('~'))
            {
                return DbCriterion::Wild {
                    pattern: CompiledWildcard::compile(trimmed),
                    negated: matches!(op, DbCmpOp::Ne),
                };
            }
            DbCriterion::Cmp {
                op,
                rhs: FormulaScalar::Str(trimmed.to_owned()),
            }
        }
        other => DbCriterion::Cmp {
            op: DbCmpOp::Eq,
            rhs: other.clone(),
        },
    }
}

fn matches_db_criterion(cell: &FormulaScalar, crit: &DbCriterion) -> bool {
    match crit {
        DbCriterion::Any => true,
        DbCriterion::Wild { pattern, negated } => {
            let matched = match cell {
                FormulaScalar::Str(s) => pattern.matches(s),
                _ => false,
            };
            if *negated { !matched } else { matched }
        }
        DbCriterion::Cmp { op, rhs } => {
            if matches!(cell, FormulaScalar::Error(_)) || matches!(rhs, FormulaScalar::Error(_)) {
                return matches!(op, DbCmpOp::Eq) && cell == rhs;
            }
            if matches!(cell, FormulaScalar::Empty) && matches!(rhs, FormulaScalar::Empty) {
                return matches!(op, DbCmpOp::Eq | DbCmpOp::Le | DbCmpOp::Ge);
            }
            if matches!(cell, FormulaScalar::Empty) || matches!(rhs, FormulaScalar::Empty) {
                return matches!(op, DbCmpOp::Ne);
            }
            if std::mem::discriminant(cell) != std::mem::discriminant(rhs) {
                return matches!(op, DbCmpOp::Ne);
            }
            let Ok(c) = compare_scalars(cell, rhs) else {
                return false;
            };
            match op {
                DbCmpOp::Eq => c == 0,
                DbCmpOp::Ne => c != 0,
                DbCmpOp::Lt => c < 0,
                DbCmpOp::Le => c <= 0,
                DbCmpOp::Gt => c > 0,
                DbCmpOp::Ge => c >= 0,
            }
        }
    }
}

fn resolve_db_field_col(
    host: &mut dyn EvalHost,
    db: &MatrixSrc,
    field_ast: &Ast,
    allow_omitted: bool,
) -> Result<Option<usize>, FormulaError> {
    if host.is_omitted_arg(field_ast) {
        return if allow_omitted {
            Ok(None)
        } else {
            Err(FormulaError::Value)
        };
    }
    let val = host.eval_expr(field_ast).into_scalar();
    match val {
        FormulaScalar::Empty => {
            if allow_omitted {
                Ok(None)
            } else {
                Err(FormulaError::Value)
            }
        }
        FormulaScalar::Error(e) => Err(e),
        FormulaScalar::Number(n) => {
            let idx = n.trunc() as isize;
            if idx < 1 || (idx as usize) > db.cols() {
                return Err(FormulaError::Value);
            }
            Ok(Some((idx - 1) as usize))
        }
        FormulaScalar::Str(name) => {
            let needle = name.to_lowercase();
            for c in 0..db.cols() {
                let hdr = db.get(host, 0, c);
                if let Ok(hs) = coerce_to_string(&hdr)
                    && hs.to_lowercase() == needle
                {
                    return Ok(Some(c));
                }
            }
            Err(FormulaError::Value)
        }
        FormulaScalar::Bool(_) => Err(FormulaError::Value),
    }
}

fn eval_database_fn(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Result<FormulaValue, FormulaError> {
    if args.len() != 3 {
        return Err(FormulaError::Value);
    }
    let db = get_matrix(host, &args[0])?;
    if db.rows() == 0 || db.cols() == 0 {
        return Err(FormulaError::Value);
    }
    let allow_omitted = matches!(fn_name, "DCOUNT" | "DCOUNTA");
    let field_col = resolve_db_field_col(host, &db, &args[1], allow_omitted)?;
    let crit = get_matrix(host, &args[2])?;
    if crit.rows() < 2 || crit.cols() == 0 {
        return Err(FormulaError::Value);
    }

    // Build header map from database row 0 (case-insensitive)
    let mut db_headers: HashMap<String, usize> = HashMap::with_capacity(db.cols());
    for c in 0..db.cols() {
        if let Ok(s) = coerce_to_string(&db.get(host, 0, c)) {
            db_headers.entry(s.to_lowercase()).or_insert(c);
        }
    }

    // Map each criteria column to its database column (None if unmatched header)
    let mut crit_col_map: Vec<Option<usize>> = Vec::with_capacity(crit.cols());
    for cc in 0..crit.cols() {
        let hdr = crit.get(host, 0, cc);
        let mapped = coerce_to_string(&hdr)
            .ok()
            .and_then(|s| db_headers.get(&s.to_lowercase()).copied());
        crit_col_map.push(mapped);
    }

    // Precompile criteria rows (rows 1..crit.rows()), pruning trivially true/false predicates.
    let mut crit_rows: Vec<Vec<(usize, DbCriterion)>> = Vec::with_capacity(crit.rows() - 1);
    let mut always_match = false;
    for cr in 1..crit.rows() {
        let mut row_conds: Vec<(usize, DbCriterion)> = Vec::with_capacity(crit.cols());
        let mut row_possible = true;
        for (cc, &mapped_col) in crit_col_map.iter().enumerate() {
            let cell = crit.get(host, cr, cc);
            match mapped_col {
                Some(db_col) => {
                    let compiled = compile_db_criterion(&cell);
                    if !matches!(compiled, DbCriterion::Any) {
                        row_conds.push((db_col, compiled));
                    }
                }
                None => {
                    let ok = match &cell {
                        FormulaScalar::Empty => true,
                        FormulaScalar::Str(s) if s.is_empty() => true,
                        FormulaScalar::Bool(b) => *b,
                        _ => false,
                    };
                    if !ok {
                        row_possible = false;
                        break;
                    }
                }
            }
        }
        if row_possible {
            if row_conds.is_empty() {
                always_match = true;
                break;
            }
            crit_rows.push(row_conds);
        }
    }

    let row_matches_db = |r: usize, host: &dyn EvalHost| -> bool {
        if always_match {
            return true;
        }
        crit_rows.iter().any(|conds| {
            conds.iter().all(|(db_col, compiled)| {
                let cell = db.get(host, r, *db_col);
                matches_db_criterion(&cell, compiled)
            })
        })
    };

    match fn_name {
        "DGET" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut found: Option<FormulaScalar> = None;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    if found.is_some() {
                        return Err(FormulaError::Num);
                    }
                    found = Some(db.get(host, r, fc));
                }
            }
            let Some(val) = found else {
                return Err(FormulaError::Value);
            };
            if let FormulaScalar::Error(e) = val {
                return Err(e);
            }
            Ok(FormulaValue::Scalar(val))
        }
        "DCOUNT" => {
            let mut count = 0usize;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match field_col {
                        None => count += 1,
                        Some(fc) => {
                            if matches!(db.get(host, r, fc), FormulaScalar::Number(_)) {
                                count += 1;
                            }
                        }
                    }
                }
            }
            Ok(num_val(count as f64))
        }
        "DCOUNTA" => {
            let mut count = 0usize;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match field_col {
                        None => count += 1,
                        Some(fc) => {
                            if !matches!(db.get(host, r, fc), FormulaScalar::Empty) {
                                count += 1;
                            }
                        }
                    }
                }
            }
            Ok(num_val(count as f64))
        }
        "DSUM" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut sum = 0.0;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match db.get(host, r, fc) {
                        FormulaScalar::Number(n) => sum += n,
                        FormulaScalar::Error(e) => return Err(e),
                        _ => {}
                    }
                }
            }
            Ok(num_val(sum))
        }
        "DAVERAGE" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut sum = 0.0;
            let mut count = 0usize;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match db.get(host, r, fc) {
                        FormulaScalar::Number(n) => {
                            sum += n;
                            count += 1;
                        }
                        FormulaScalar::Error(e) => return Err(e),
                        _ => {}
                    }
                }
            }
            if count == 0 {
                Err(FormulaError::Div0)
            } else {
                Ok(num_val(sum / count as f64))
            }
        }
        "DMAX" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut best = f64::NEG_INFINITY;
            let mut any = false;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match db.get(host, r, fc) {
                        FormulaScalar::Number(n) => {
                            if n > best {
                                best = n;
                            }
                            any = true;
                        }
                        FormulaScalar::Error(e) => return Err(e),
                        _ => {}
                    }
                }
            }
            Ok(num_val(if any { best } else { 0.0 }))
        }
        "DMIN" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut best = f64::INFINITY;
            let mut any = false;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match db.get(host, r, fc) {
                        FormulaScalar::Number(n) => {
                            if n < best {
                                best = n;
                            }
                            any = true;
                        }
                        FormulaScalar::Error(e) => return Err(e),
                        _ => {}
                    }
                }
            }
            Ok(num_val(if any { best } else { 0.0 }))
        }
        "DPRODUCT" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut prod = 1.0;
            let mut any = false;
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match db.get(host, r, fc) {
                        FormulaScalar::Number(n) => {
                            prod *= n;
                            any = true;
                        }
                        FormulaScalar::Error(e) => return Err(e),
                        _ => {}
                    }
                }
            }
            Ok(num_val(if any { prod } else { 0.0 }))
        }
        "DSTDEV" | "DVAR" | "DSTDEVP" | "DVARP" => {
            let fc = field_col.ok_or(FormulaError::Value)?;
            let mut nums = Vec::new();
            for r in 1..db.rows() {
                if row_matches_db(r, host) {
                    match db.get(host, r, fc) {
                        FormulaScalar::Number(n) => nums.push(n),
                        FormulaScalar::Error(e) => return Err(e),
                        _ => {}
                    }
                }
            }
            let is_sample = matches!(fn_name, "DSTDEV" | "DVAR");
            if (is_sample && nums.len() < 2) || nums.is_empty() {
                return Err(FormulaError::Div0);
            }
            let mean = nums.iter().sum::<f64>() / nums.len() as f64;
            let ssd: f64 = nums.iter().map(|x| (x - mean) * (x - mean)).sum();
            let denom = if is_sample {
                (nums.len() - 1) as f64
            } else {
                nums.len() as f64
            };
            let var = ssd / denom;
            Ok(num_val(if matches!(fn_name, "DSTDEV" | "DSTDEVP") {
                var.sqrt()
            } else {
                var
            }))
        }
        _ => Err(FormulaError::Name),
    }
}

// ============================================================================
// 2. Remaining Trig / Math / Rounding helpers
// ============================================================================

fn eval_randarray(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() > 5 {
        return Err(FormulaError::Value);
    }
    let rows = if args.first().is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[0])?.trunc() as isize
    } else {
        1
    };
    let cols = if args.get(1).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[1])?.trunc() as isize
    } else {
        1
    };
    if rows < 1 || cols < 1 {
        return Err(FormulaError::Value);
    }
    let min_v = if args.get(2).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[2])?
    } else {
        0.0
    };
    let max_v = if args.get(3).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[3])?
    } else {
        1.0
    };
    let whole = if args.get(4).is_some_and(|a| !host.is_omitted_arg(a)) {
        let sc = host.eval_expr(&args[4]).into_scalar();
        coerce_to_bool(&sc)?
    } else {
        false
    };
    if min_v > max_v {
        return Err(FormulaError::Value);
    }
    if whole && (min_v.fract() != 0.0 || max_v.fract() != 0.0) {
        return Err(FormulaError::Value);
    }

    let r_usize = rows as usize;
    let c_usize = cols as usize;
    let total = check_array_dims(r_usize, c_usize)?;
    let mut items = Vec::with_capacity(total);
    for _ in 0..total {
        let v = if whole {
            let span = max_v - min_v + 1.0;
            (min_v + (next_rand_f64() * span).floor()).min(max_v)
        } else {
            min_v + next_rand_f64() * (max_v - min_v)
        };
        items.push(FormulaScalar::Number(v));
    }
    Ok(FormulaValue::Array(ArrayVal {
        rows: r_usize,
        cols: c_usize,
        items,
    }))
}

fn eval_ecma_ceiling(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 2 {
        return Err(FormulaError::Value);
    }
    let num = eval_num_arg(host, &args[0])?;
    let sig = if args.get(1).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[1])?
    } else {
        1.0
    };
    if num == 0.0 || sig == 0.0 {
        return Ok(num_val(0.0));
    }
    let step = sig.abs();
    let q = num / step;
    let ceiled = if (q - q.round()).abs() < 1e-12 {
        q.round()
    } else {
        q.ceil()
    };
    Ok(num_val(ceiled * step))
}

// ============================================================================
// 3. Byte-oriented & East-Asian / Locale Text
// ============================================================================

#[inline]
fn char_dbcs_bytes(c: char) -> usize {
    if c.is_ascii() || ('\u{FF61}'..='\u{FF9F}').contains(&c) {
        1
    } else {
        2
    }
}

fn dbcs_byte_len(s: &str) -> usize {
    s.chars().map(char_dbcs_bytes).sum()
}

fn eval_leftb(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 2 {
        return Err(FormulaError::Value);
    }
    let text = eval_str_arg(host, &args[0])?;
    let num_bytes = if args.get(1).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[1])?.trunc() as isize
    } else {
        1
    };
    if num_bytes < 0 {
        return Err(FormulaError::Value);
    }
    let limit = num_bytes as usize;
    let mut out = String::new();
    let mut used = 0usize;
    for c in text.chars() {
        let w = char_dbcs_bytes(c);
        if used + w > limit {
            break;
        }
        out.push(c);
        used += w;
    }
    Ok(str_val(out))
}

fn eval_rightb(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 2 {
        return Err(FormulaError::Value);
    }
    let text = eval_str_arg(host, &args[0])?;
    let num_bytes = if args.get(1).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[1])?.trunc() as isize
    } else {
        1
    };
    if num_bytes < 0 {
        return Err(FormulaError::Value);
    }
    let limit = num_bytes as usize;
    let mut rev_chars = Vec::new();
    let mut used = 0usize;
    for c in text.chars().rev() {
        let w = char_dbcs_bytes(c);
        if used + w > limit {
            break;
        }
        rev_chars.push(c);
        used += w;
    }
    rev_chars.reverse();
    let out: String = rev_chars.into_iter().collect();
    Ok(str_val(out))
}

fn eval_midb(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() != 3 {
        return Err(FormulaError::Value);
    }
    let text = eval_str_arg(host, &args[0])?;
    let start_num = eval_num_arg(host, &args[1])?.trunc() as isize;
    let num_bytes = eval_num_arg(host, &args[2])?.trunc() as isize;
    if start_num < 1 || num_bytes < 0 {
        return Err(FormulaError::Value);
    }
    let start = start_num as usize;
    let limit = num_bytes as usize;
    let mut out = String::new();
    let mut pos = 1usize;
    let mut used = 0usize;
    for c in text.chars() {
        let w = char_dbcs_bytes(c);
        if pos >= start {
            if used + w > limit {
                break;
            }
            out.push(c);
            used += w;
        }
        pos += w;
    }
    Ok(str_val(out))
}

fn eval_findb(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() < 2 || args.len() > 3 {
        return Err(FormulaError::Value);
    }
    let needle = eval_str_arg(host, &args[0])?;
    let haystack = eval_str_arg(host, &args[1])?;
    let start_num = if args.get(2).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[2])?.trunc() as isize
    } else {
        1
    };
    let total_bytes = dbcs_byte_len(&haystack);
    if start_num < 1 || (start_num as usize) > total_bytes + 1 {
        return Err(FormulaError::Value);
    }
    let start = start_num as usize;
    if needle.is_empty() {
        return Ok(num_val(start as f64));
    }
    let mut dbcs_pos = 1usize;
    for (byte_idx, c) in haystack.char_indices() {
        if dbcs_pos >= start && haystack[byte_idx..].starts_with(&needle) {
            return Ok(num_val(dbcs_pos as f64));
        }
        dbcs_pos += char_dbcs_bytes(c);
    }
    Err(FormulaError::Value)
}

fn eval_searchb(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() < 2 || args.len() > 3 {
        return Err(FormulaError::Value);
    }
    let needle = eval_str_arg(host, &args[0])?;
    let haystack = eval_str_arg(host, &args[1])?;
    let start_num = if args.get(2).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[2])?.trunc() as isize
    } else {
        1
    };
    let total_bytes = dbcs_byte_len(&haystack);
    if start_num < 1 || (start_num as usize) > total_bytes + 1 {
        return Err(FormulaError::Value);
    }
    let start = start_num as usize;
    if needle.is_empty() {
        return Ok(num_val(start as f64));
    }

    let mut char_to_dbcs: Vec<usize> = Vec::new();
    let mut start_char_idx: Option<usize> = None;
    let mut dbcs_pos = 1usize;
    for (ci, c) in haystack.chars().enumerate() {
        char_to_dbcs.push(dbcs_pos);
        if start_char_idx.is_none() && dbcs_pos >= start {
            start_char_idx = Some(ci);
        }
        dbcs_pos += char_dbcs_bytes(c);
    }
    let Some(sc) = start_char_idx else {
        return Err(FormulaError::Value);
    };
    let Some(found_ci) = search_wildcard(&needle, &haystack, sc) else {
        return Err(FormulaError::Value);
    };
    let found_pos = char_to_dbcs
        .get(found_ci)
        .copied()
        .unwrap_or(total_bytes + 1);
    Ok(num_val(found_pos as f64))
}

fn eval_replaceb(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() != 4 {
        return Err(FormulaError::Value);
    }
    let old_text = eval_str_arg(host, &args[0])?;
    let start_num = eval_num_arg(host, &args[1])?.trunc() as isize;
    let num_bytes = eval_num_arg(host, &args[2])?.trunc() as isize;
    let new_text = eval_str_arg(host, &args[3])?;
    if start_num < 1 || num_bytes < 0 {
        return Err(FormulaError::Value);
    }
    let start = start_num as usize;
    let end_excl = start.saturating_add(num_bytes as usize);
    let mut out = String::with_capacity(old_text.len() + new_text.len());
    let mut pos = 1usize;
    let mut inserted = false;
    for c in old_text.chars() {
        let w = char_dbcs_bytes(c);
        if pos + w <= start {
            out.push(c);
        } else if pos >= end_excl {
            if !inserted {
                out.push_str(&new_text);
                inserted = true;
            }
            out.push(c);
        } else if !inserted {
            out.push_str(&new_text);
            inserted = true;
        }
        pos += w;
    }
    if !inserted {
        out.push_str(&new_text);
    }
    Ok(str_val(out))
}

fn convert_asc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if ('\u{FF01}'..='\u{FF5E}').contains(&c)
            && let Some(hw) = char::from_u32(c as u32 - 0xFEE0)
        {
            out.push(hw);
            continue;
        }
        if c == '\u{3000}' {
            out.push(' ');
            continue;
        }
        match fullwidth_kana_to_halfwidth(c) {
            Some(hw) => out.push_str(hw),
            None => out.push(c),
        }
    }
    out
}

fn fullwidth_kana_to_halfwidth(c: char) -> Option<&'static str> {
    Some(match c {
        '。' => "｡",
        '「' => "｢",
        '」' => "｣",
        '、' => "､",
        '・' => "･",
        'ヲ' => "ｦ",
        'ァ' => "ｧ",
        'ィ' => "ｨ",
        'ゥ' => "ｩ",
        'ェ' => "ｪ",
        'ォ' => "ｫ",
        'ャ' => "ｬ",
        'ュ' => "ｭ",
        'ョ' => "ｮ",
        'ッ' => "ｯ",
        'ー' => "ｰ",
        'ア' => "ｱ",
        'イ' => "ｲ",
        'ウ' => "ｳ",
        'エ' => "ｴ",
        'オ' => "ｵ",
        'カ' => "ｶ",
        'キ' => "ｷ",
        'ク' => "ｸ",
        'ケ' => "ｹ",
        'コ' => "ｺ",
        'サ' => "ｻ",
        'シ' => "ｼ",
        'ス' => "ｽ",
        'セ' => "ｾ",
        'ソ' => "ｿ",
        'タ' => "ﾀ",
        'チ' => "ﾁ",
        'ツ' => "ﾂ",
        'テ' => "ﾃ",
        'ト' => "ﾄ",
        'ナ' => "ﾅ",
        'ニ' => "ﾆ",
        'ヌ' => "ﾇ",
        'ネ' => "ﾈ",
        'ノ' => "ﾉ",
        'ハ' => "ﾊ",
        'ヒ' => "ﾋ",
        'フ' => "ﾌ",
        'ヘ' => "ﾍ",
        'ホ' => "ﾎ",
        'マ' => "ﾏ",
        'ミ' => "ﾐ",
        'ム' => "ﾑ",
        'メ' => "ﾒ",
        'モ' => "ﾓ",
        'ヤ' => "ﾔ",
        'ユ' => "ﾕ",
        'ヨ' => "ﾖ",
        'ラ' => "ﾗ",
        'リ' => "ﾘ",
        'ル' => "ﾙ",
        'レ' => "ﾚ",
        'ロ' => "ﾛ",
        'ワ' => "ﾜ",
        'ン' => "ﾝ",
        '゛' => "ﾞ",
        '゜' => "ﾟ",
        'ガ' => "ｶﾞ",
        'ギ' => "ｷﾞ",
        'グ' => "ｸﾞ",
        'ゲ' => "ｹﾞ",
        'ゴ' => "ｺﾞ",
        'ザ' => "ｻﾞ",
        'ジ' => "ｼﾞ",
        'ズ' => "ｽﾞ",
        'ゼ' => "ｾﾞ",
        'ゾ' => "ｿﾞ",
        'ダ' => "ﾀﾞ",
        'ヂ' => "ﾁﾞ",
        'ヅ' => "ﾂﾞ",
        'デ' => "ﾃﾞ",
        'ド' => "ﾄﾞ",
        'バ' => "ﾊﾞ",
        'ビ' => "ﾋﾞ",
        'ブ' => "ﾌﾞ",
        'ベ' => "ﾍﾞ",
        'ボ' => "ﾎﾞ",
        'パ' => "ﾊﾟ",
        'ピ' => "ﾋﾟ",
        'プ' => "ﾌﾟ",
        'ペ' => "ﾍﾟ",
        'ポ' => "ﾎﾟ",
        'ヴ' => "ｳﾞ",
        _ => return None,
    })
}

fn convert_dbcs(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len() * 3);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if ('!'..='~').contains(&c)
            && let Some(fw) = char::from_u32(c as u32 + 0xFEE0)
        {
            out.push(fw);
            i += 1;
            continue;
        }
        if c == ' ' {
            out.push('\u{3000}');
            i += 1;
            continue;
        }
        if i + 1 < chars.len() {
            let next = chars[i + 1];
            if next == 'ﾞ' {
                if let Some(voiced) = halfwidth_dakuten_to_fullwidth(c) {
                    out.push(voiced);
                    i += 2;
                    continue;
                }
            } else if next == 'ﾟ'
                && let Some(semi) = halfwidth_handakuten_to_fullwidth(c)
            {
                out.push(semi);
                i += 2;
                continue;
            }
        }
        if let Some(fw) = halfwidth_kana_to_fullwidth(c) {
            out.push(fw);
        } else {
            out.push(c);
        }
        i += 1;
    }
    out
}

fn halfwidth_dakuten_to_fullwidth(c: char) -> Option<char> {
    Some(match c {
        'ｳ' => 'ヴ',
        'ｶ' => 'ガ',
        'ｷ' => 'ギ',
        'ｸ' => 'グ',
        'ｹ' => 'ゲ',
        'ｺ' => 'ゴ',
        'ｻ' => 'ザ',
        'ｼ' => 'ジ',
        'ｽ' => 'ズ',
        'ｾ' => 'ゼ',
        'ｿ' => 'ゾ',
        'ﾀ' => 'ダ',
        'ﾁ' => 'ヂ',
        'ﾂ' => 'ヅ',
        'ﾃ' => 'デ',
        'ﾄ' => 'ド',
        'ﾊ' => 'バ',
        'ﾋ' => 'ビ',
        'ﾌ' => 'ブ',
        'ﾍ' => 'ベ',
        'ﾎ' => 'ボ',
        _ => return None,
    })
}

fn halfwidth_handakuten_to_fullwidth(c: char) -> Option<char> {
    Some(match c {
        'ﾊ' => 'パ',
        'ﾋ' => 'ピ',
        'ﾌ' => 'プ',
        'ﾍ' => 'ペ',
        'ﾎ' => 'ポ',
        _ => return None,
    })
}

fn halfwidth_kana_to_fullwidth(c: char) -> Option<char> {
    Some(match c {
        '｡' => '。',
        '｢' => '「',
        '｣' => '」',
        '､' => '、',
        '･' => '・',
        'ｦ' => 'ヲ',
        'ｧ' => 'ァ',
        'ｨ' => 'ィ',
        'ｩ' => 'ゥ',
        'ｪ' => 'ェ',
        'ｫ' => 'ォ',
        'ｬ' => 'ャ',
        'ｭ' => 'ュ',
        'ｮ' => 'ョ',
        'ｯ' => 'ッ',
        'ｰ' => 'ー',
        'ｱ' => 'ア',
        'ｲ' => 'イ',
        'ｳ' => 'ウ',
        'ｴ' => 'エ',
        'ｵ' => 'オ',
        'ｶ' => 'カ',
        'ｷ' => 'キ',
        'ｸ' => 'ク',
        'ｹ' => 'ケ',
        'ｺ' => 'コ',
        'ｻ' => 'サ',
        'ｼ' => 'シ',
        'ｽ' => 'ス',
        'ｾ' => 'セ',
        'ｿ' => 'ソ',
        'ﾀ' => 'タ',
        'ﾁ' => 'チ',
        'ﾂ' => 'ツ',
        'ﾃ' => 'テ',
        'ﾄ' => 'ト',
        'ﾅ' => 'ナ',
        'ﾆ' => 'ニ',
        'ﾇ' => 'ヌ',
        'ﾈ' => 'ネ',
        'ﾉ' => 'ノ',
        'ﾊ' => 'ハ',
        'ﾋ' => 'ヒ',
        'ﾌ' => 'フ',
        'ﾍ' => 'ヘ',
        'ﾎ' => 'ホ',
        'ﾏ' => 'マ',
        'ﾐ' => 'ミ',
        'ﾑ' => 'ム',
        'ﾒ' => 'メ',
        'ﾓ' => 'モ',
        'ﾔ' => 'ヤ',
        'ﾕ' => 'ユ',
        'ﾖ' => 'ヨ',
        'ﾗ' => 'ラ',
        'ﾘ' => 'リ',
        'ﾙ' => 'ル',
        'ﾚ' => 'レ',
        'ﾛ' => 'ロ',
        'ﾜ' => 'ワ',
        'ﾝ' => 'ン',
        'ﾞ' => '゛',
        'ﾟ' => '゜',
        _ => return None,
    })
}

fn thai_read_chunk(chunk: u32, has_higher: bool) -> String {
    const DIGITS: [&str; 10] = [
        "",
        "หนึ่ง",
        "สอง",
        "สาม",
        "สี่",
        "ห้า",
        "หก",
        "เจ็ด",
        "แปด",
        "เก้า",
    ];
    const POSITIONS: [&str; 6] = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

    let mut out = String::new();
    let mut digits = [0u32; 6];
    let mut v = chunk;
    for d in &mut digits {
        *d = v % 10;
        v /= 10;
    }

    let mut seen_higher = has_higher;
    for pos in (0..6).rev() {
        let d = digits[pos] as usize;
        if d == 0 {
            continue;
        }
        if pos == 1 {
            if d == 1 {
                out.push_str("สิบ");
            } else if d == 2 {
                out.push_str("ยี่สิบ");
            } else {
                out.push_str(DIGITS[d]);
                out.push_str("สิบ");
            }
        } else if pos == 0 {
            if d == 1 && seen_higher {
                out.push_str("เอ็ด");
            } else {
                out.push_str(DIGITS[d]);
            }
        } else {
            out.push_str(DIGITS[d]);
            out.push_str(POSITIONS[pos]);
        }
        seen_higher = true;
    }
    out
}

fn thai_read_int(mut n: u128) -> String {
    if n == 0 {
        return "ศูนย์".to_owned();
    }
    let mut chunks: Vec<u32> = Vec::new();
    while n > 0 {
        chunks.push((n % 1_000_000) as u32);
        n /= 1_000_000;
    }
    let mut out = String::new();
    let mut has_higher = false;
    for (idx, &chunk) in chunks.iter().enumerate().rev() {
        if chunk > 0 {
            out.push_str(&thai_read_chunk(chunk, has_higher));
            has_higher = true;
        }
        if idx > 0 && has_higher {
            out.push_str("ล้าน");
        }
    }
    out
}

fn format_bahttext(n: f64) -> Result<String, FormulaError> {
    if !n.is_finite() || n.abs() >= 1e18 {
        return Err(FormulaError::Num);
    }
    let neg = n < 0.0;
    let total_satang = (n.abs() * 100.0).round() as u128;
    let baht = total_satang / 100;
    let satang = total_satang % 100;

    if total_satang == 0 {
        return Ok("ศูนย์บาทถ้วน".to_owned());
    }

    let mut out = String::new();
    if neg {
        out.push_str("ลบ");
    }
    if baht > 0 && satang == 0 {
        out.push_str(&thai_read_int(baht));
        out.push_str("บาทถ้วน");
    } else if baht == 0 {
        out.push_str(&thai_read_int(satang));
        out.push_str("สตางค์");
    } else {
        out.push_str(&thai_read_int(baht));
        out.push_str("บาท");
        out.push_str(&thai_read_int(satang));
        out.push_str("สตางค์");
    }
    Ok(out)
}

// ============================================================================
// 4. Info & XML (CELL, INFO, FILTERXML)
// ============================================================================

fn eval_cell(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 2 {
        return Err(FormulaError::Value);
    }
    let info_type = eval_str_arg(host, &args[0])?.to_ascii_lowercase();
    let (sheet, row, col) = if args.get(1).is_some_and(|a| !host.is_omitted_arg(a)) {
        let rr = host.resolve_ref(&args[1]).ok_or(FormulaError::Value)??;
        (rr.sheet_start, rr.r0, rr.c0)
    } else {
        (host.current_sheet(), host.current_row(), host.current_col())
    };

    match info_type.as_str() {
        "address" => {
            let mut col_buf = Vec::new();
            write_col_letters(&mut col_buf, col);
            let col_str = String::from_utf8(col_buf).unwrap_or_default();
            Ok(str_val(format!("${col_str}${}", row + 1)))
        }
        "col" => Ok(num_val((col + 1) as f64)),
        "row" => Ok(num_val((row + 1) as f64)),
        "contents" => {
            let sc = host.get_cell_scalar(sheet, row, col);
            match sc {
                FormulaScalar::Empty => Ok(num_val(0.0)),
                other => Ok(FormulaValue::Scalar(other)),
            }
        }
        "type" => {
            let sc = host.get_cell_scalar(sheet, row, col);
            let t = match sc {
                FormulaScalar::Empty => "b",
                FormulaScalar::Str(_) => "l",
                FormulaScalar::Number(_) | FormulaScalar::Bool(_) | FormulaScalar::Error(_) => "v",
            };
            Ok(str_val(t))
        }
        "format" => Ok(str_val("G")),
        "filename" => Ok(str_val("")),
        "prefix" => {
            let sc = host.get_cell_scalar(sheet, row, col);
            Ok(str_val(if matches!(sc, FormulaScalar::Str(_)) {
                "'"
            } else {
                ""
            }))
        }
        "protect" => Ok(num_val(1.0)),
        "width" => Ok(num_val(8.0)),
        "color" => Ok(num_val(0.0)),
        "parentheses" => Ok(num_val(0.0)),
        _ => Err(FormulaError::Value),
    }
}

fn eval_info(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() != 1 {
        return Err(FormulaError::Value);
    }
    let key = eval_str_arg(host, &args[0])?.to_ascii_lowercase();
    match key.as_str() {
        "numfile" => Ok(num_val(host.sheet_count().max(1) as f64)),
        "origin" => Ok(str_val("$A$1")),
        "osversion" => Ok(str_val("Windows (64-bit) NT 10.00")),
        "recalc" => Ok(str_val("Automatic")),
        "release" => Ok(str_val("16.0")),
        "system" => Ok(str_val("pcdos")),
        "directory" => Ok(str_val("")),
        _ => Err(FormulaError::Value),
    }
}

// ---------- Compact zero-dep XML parser + XPath evaluator ----------

#[derive(Debug)]
struct XmlNode {
    tag: String,
    attrs: Vec<(String, String)>,
    children: Vec<XmlChild>,
}

#[derive(Debug)]
enum XmlChild {
    Element(XmlNode),
    Text(String),
}

impl XmlNode {
    fn text_content(&self) -> String {
        let mut out = String::new();
        self.collect_text(&mut out);
        out
    }

    fn collect_text(&self, out: &mut String) {
        for ch in &self.children {
            match ch {
                XmlChild::Text(t) => out.push_str(t),
                XmlChild::Element(el) => el.collect_text(out),
            }
        }
    }

    fn direct_text(&self) -> String {
        let mut out = String::new();
        for ch in &self.children {
            if let XmlChild::Text(t) = ch {
                out.push_str(t);
            }
        }
        out
    }

    fn child_elements(&self) -> impl Iterator<Item = &XmlNode> {
        self.children.iter().filter_map(|c| match c {
            XmlChild::Element(el) => Some(el),
            XmlChild::Text(_) => None,
        })
    }

    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

struct XmlParser<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> XmlParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            src: input.as_bytes(),
            pos: 0,
        }
    }

    fn rest(&self) -> &'a str {
        std::str::from_utf8(&self.src[self.pos..]).unwrap_or("")
    }

    fn skip_ws(&mut self) {
        while self.pos < self.src.len() && self.src[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn starts_with(&self, pat: &[u8]) -> bool {
        self.src[self.pos..].starts_with(pat)
    }

    fn skip_prolog(&mut self) -> Result<(), FormulaError> {
        loop {
            self.skip_ws();
            if self.starts_with(b"<?") {
                let end = self.rest().find("?>").ok_or(FormulaError::Value)?;
                self.pos += end + 2;
            } else if self.starts_with(b"<!--") {
                let end = self.rest().find("-->").ok_or(FormulaError::Value)?;
                self.pos += end + 3;
            } else if self.starts_with(b"<!DOCTYPE") {
                let end = self.rest().find('>').ok_or(FormulaError::Value)?;
                self.pos += end + 1;
            } else {
                break;
            }
        }
        Ok(())
    }

    fn parse_name(&mut self) -> Result<String, FormulaError> {
        let start = self.pos;
        while self.pos < self.src.len() {
            let b = self.src[self.pos];
            if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b':' | b'.') {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            return Err(FormulaError::Value);
        }
        Ok(std::str::from_utf8(&self.src[start..self.pos])
            .map_err(|_| FormulaError::Value)?
            .to_owned())
    }

    fn parse_attr_value(&mut self) -> Result<String, FormulaError> {
        if self.pos >= self.src.len() {
            return Err(FormulaError::Value);
        }
        let quote = self.src[self.pos];
        if quote != b'"' && quote != b'\'' {
            return Err(FormulaError::Value);
        }
        self.pos += 1;
        let start = self.pos;
        while self.pos < self.src.len() && self.src[self.pos] != quote {
            self.pos += 1;
        }
        if self.pos >= self.src.len() {
            return Err(FormulaError::Value);
        }
        let raw =
            std::str::from_utf8(&self.src[start..self.pos]).map_err(|_| FormulaError::Value)?;
        self.pos += 1;
        Ok(unescape_xml(raw))
    }

    fn parse_element(&mut self, depth: usize) -> Result<XmlNode, FormulaError> {
        if depth > 256 || !self.starts_with(b"<") {
            return Err(FormulaError::Value);
        }
        self.pos += 1;
        let tag = self.parse_name()?;
        let mut attrs = Vec::new();
        loop {
            self.skip_ws();
            if self.starts_with(b"/>") {
                self.pos += 2;
                return Ok(XmlNode {
                    tag,
                    attrs,
                    children: Vec::new(),
                });
            }
            if self.starts_with(b">") {
                self.pos += 1;
                break;
            }
            if self.pos >= self.src.len() {
                return Err(FormulaError::Value);
            }
            let attr_name = self.parse_name()?;
            self.skip_ws();
            if !self.starts_with(b"=") {
                return Err(FormulaError::Value);
            }
            self.pos += 1;
            self.skip_ws();
            let attr_val = self.parse_attr_value()?;
            attrs.push((attr_name, attr_val));
        }

        let mut children = Vec::new();
        loop {
            if self.pos >= self.src.len() {
                return Err(FormulaError::Value);
            }
            if self.starts_with(b"</") {
                self.pos += 2;
                let close_tag = self.parse_name()?;
                self.skip_ws();
                if close_tag != tag || !self.starts_with(b">") {
                    return Err(FormulaError::Value);
                }
                self.pos += 1;
                return Ok(XmlNode {
                    tag,
                    attrs,
                    children,
                });
            }
            if self.starts_with(b"<!--") {
                let end = self.rest().find("-->").ok_or(FormulaError::Value)?;
                self.pos += end + 3;
            } else if self.starts_with(b"<![CDATA[") {
                self.pos += 9;
                let end = self.rest().find("]]>").ok_or(FormulaError::Value)?;
                let cdata = self.rest()[..end].to_owned();
                self.pos += end + 3;
                children.push(XmlChild::Text(cdata));
            } else if self.starts_with(b"<?") {
                let end = self.rest().find("?>").ok_or(FormulaError::Value)?;
                self.pos += end + 2;
            } else if self.starts_with(b"<") {
                let child = self.parse_element(depth + 1)?;
                children.push(XmlChild::Element(child));
            } else {
                let start = self.pos;
                while self.pos < self.src.len() && self.src[self.pos] != b'<' {
                    self.pos += 1;
                }
                let raw = std::str::from_utf8(&self.src[start..self.pos])
                    .map_err(|_| FormulaError::Value)?;
                children.push(XmlChild::Text(unescape_xml(raw)));
            }
        }
    }

    fn parse_document(&mut self) -> Result<XmlNode, FormulaError> {
        self.skip_prolog()?;
        let root = self.parse_element(0)?;
        self.skip_prolog()?;
        if self.pos != self.src.len() {
            return Err(FormulaError::Value);
        }
        Ok(root)
    }
}

fn unescape_xml(s: &str) -> String {
    if !s.contains('&') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some(rel_semi) = s[i..].find(';')
        {
            let ent = &s[i + 1..i + rel_semi];
            let decoded = match ent {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if ent.starts_with("#x") || ent.starts_with("#X") => {
                    u32::from_str_radix(&ent[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                i += rel_semi + 1;
                continue;
            }
        }
        if let Some(ch) = s[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

#[derive(Debug)]
enum XPathPred {
    Index(usize),
    Last,
    HasAttr(String),
    AttrEq(String, String),
    ChildEq(String, String),
    TextEq(String),
}

#[derive(Debug)]
enum XPathAxis {
    Child,
    Descendant,
}

#[derive(Debug)]
enum XPathTest {
    Tag(String),
    Any,
    SelfNode,
    Attr(String),
    AnyAttr,
    Text,
}

#[derive(Debug)]
struct XPathStep {
    axis: XPathAxis,
    test: XPathTest,
    preds: Vec<XPathPred>,
}

fn split_xpath_unions(xpath: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut quote: Option<u8> = None;
    let mut start = 0usize;
    let bytes = xpath.as_bytes();
    for i in 0..bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else {
            match b {
                b'\'' | b'"' => quote = Some(b),
                b'[' => depth += 1,
                b']' => depth = depth.saturating_sub(1),
                b'|' if depth == 0 => {
                    parts.push(xpath[start..i].trim());
                    start = i + 1;
                }
                _ => {}
            }
        }
    }
    parts.push(xpath[start..].trim());
    parts
}

fn parse_xpath_steps(path: &str) -> Result<Vec<XPathStep>, FormulaError> {
    let bytes = path.as_bytes();
    let mut pos = 0usize;
    let mut steps = Vec::new();

    while pos < bytes.len() {
        let axis = if path[pos..].starts_with("//") {
            pos += 2;
            XPathAxis::Descendant
        } else if bytes[pos] == b'/' {
            pos += 1;
            XPathAxis::Child
        } else if steps.is_empty() {
            XPathAxis::Child
        } else {
            return Err(FormulaError::Value);
        };

        let seg_start = pos;
        let mut bracket_depth = 0usize;
        let mut quote: Option<u8> = None;
        while pos < bytes.len() {
            let b = bytes[pos];
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else {
                match b {
                    b'\'' | b'"' => quote = Some(b),
                    b'[' => bracket_depth += 1,
                    b']' => bracket_depth = bracket_depth.saturating_sub(1),
                    b'/' if bracket_depth == 0 => break,
                    _ => {}
                }
            }
            pos += 1;
        }
        let seg = path[seg_start..pos].trim();
        if seg.is_empty() {
            return Err(FormulaError::Value);
        }

        // Split node test from predicates [...]
        let (test_str, pred_rest) = match seg.find('[') {
            Some(bi) => (seg[..bi].trim(), &seg[bi..]),
            None => (seg, ""),
        };

        let test = if test_str == "*" {
            XPathTest::Any
        } else if test_str == "." {
            XPathTest::SelfNode
        } else if test_str == "text()" {
            XPathTest::Text
        } else if test_str == "@*" {
            XPathTest::AnyAttr
        } else if let Some(attr) = test_str.strip_prefix('@') {
            if attr.is_empty() {
                return Err(FormulaError::Value);
            }
            XPathTest::Attr(attr.to_owned())
        } else {
            XPathTest::Tag(test_str.to_owned())
        };

        let mut preds = Vec::new();
        let mut p_idx = 0usize;
        let p_bytes = pred_rest.as_bytes();
        while p_idx < p_bytes.len() {
            if p_bytes[p_idx] != b'[' {
                return Err(FormulaError::Value);
            }
            p_idx += 1;
            let content_start = p_idx;
            let mut q: Option<u8> = None;
            while p_idx < p_bytes.len() {
                let b = p_bytes[p_idx];
                if let Some(qc) = q {
                    if b == qc {
                        q = None;
                    }
                } else if b == b'\'' || b == b'"' {
                    q = Some(b);
                } else if b == b']' {
                    break;
                }
                p_idx += 1;
            }
            if p_idx >= p_bytes.len() || p_bytes[p_idx] != b']' {
                return Err(FormulaError::Value);
            }
            let inner = pred_rest[content_start..p_idx].trim();
            p_idx += 1;
            preds.push(parse_xpath_pred(inner)?);
        }

        steps.push(XPathStep { axis, test, preds });
    }
    if steps.is_empty() {
        return Err(FormulaError::Value);
    }
    Ok(steps)
}

fn unquote_xpath_lit(s: &str) -> Option<String> {
    let t = s.trim();
    if t.len() >= 2
        && ((t.starts_with('\'') && t.ends_with('\'')) || (t.starts_with('"') && t.ends_with('"')))
    {
        Some(t[1..t.len() - 1].to_owned())
    } else {
        None
    }
}

fn parse_xpath_pred(inner: &str) -> Result<XPathPred, FormulaError> {
    if inner == "last()" {
        return Ok(XPathPred::Last);
    }
    if let Ok(n) = inner.parse::<usize>()
        && n >= 1
    {
        return Ok(XPathPred::Index(n));
    }
    if let Some(eq_idx) = inner.find('=') {
        let lhs = inner[..eq_idx].trim();
        let rhs_raw = inner[eq_idx + 1..].trim();
        let rhs = unquote_xpath_lit(rhs_raw).unwrap_or_else(|| rhs_raw.to_owned());
        if let Some(attr) = lhs.strip_prefix('@') {
            return Ok(XPathPred::AttrEq(attr.trim().to_owned(), rhs));
        }
        if lhs == "text()" || lhs == "." {
            return Ok(XPathPred::TextEq(rhs));
        }
        return Ok(XPathPred::ChildEq(lhs.to_owned(), rhs));
    }
    if let Some(attr) = inner.strip_prefix('@') {
        return Ok(XPathPred::HasAttr(attr.trim().to_owned()));
    }
    Err(FormulaError::Value)
}

fn collect_descendants<'a>(node: &'a XmlNode, out: &mut Vec<&'a XmlNode>) {
    out.push(node);
    for ch in node.child_elements() {
        collect_descendants(ch, out);
    }
}

fn node_matches_test(node: &XmlNode, test: &XPathTest) -> bool {
    match test {
        XPathTest::Any | XPathTest::SelfNode => true,
        XPathTest::Tag(t) => node.tag == *t,
        _ => false,
    }
}

fn apply_preds<'a>(mut nodes: Vec<&'a XmlNode>, preds: &[XPathPred]) -> Vec<&'a XmlNode> {
    for pred in preds {
        match pred {
            XPathPred::Index(n) => {
                if *n >= 1 && *n <= nodes.len() {
                    nodes = vec![nodes[*n - 1]];
                } else {
                    nodes.clear();
                }
            }
            XPathPred::Last => {
                if let Some(&last) = nodes.last() {
                    nodes = vec![last];
                } else {
                    nodes.clear();
                }
            }
            XPathPred::HasAttr(a) => {
                nodes.retain(|n| n.attr(a).is_some());
            }
            XPathPred::AttrEq(a, v) => {
                nodes.retain(|n| n.attr(a) == Some(v.as_str()));
            }
            XPathPred::ChildEq(child_tag, v) => {
                nodes.retain(|n| {
                    n.child_elements()
                        .any(|c| c.tag == *child_tag && c.text_content() == *v)
                });
            }
            XPathPred::TextEq(v) => {
                nodes.retain(|n| n.text_content() == *v);
            }
        }
    }
    nodes
}

fn eval_xpath_branch(root: &XmlNode, path: &str) -> Result<Vec<String>, FormulaError> {
    let steps = parse_xpath_steps(path)?;
    // Start at virtual document root whose single child is `root`
    let mut current_nodes: Vec<&XmlNode> = Vec::new();
    let mut at_doc_root = true;

    for (si, step) in steps.iter().enumerate() {
        let is_last = si + 1 == steps.len();
        match &step.test {
            XPathTest::Attr(attr_name) => {
                if !is_last {
                    return Err(FormulaError::Value);
                }
                let mut vals = Vec::new();
                let source: Vec<&XmlNode> = if at_doc_root {
                    match step.axis {
                        XPathAxis::Child => vec![root],
                        XPathAxis::Descendant => {
                            let mut all = Vec::new();
                            collect_descendants(root, &mut all);
                            all
                        }
                    }
                } else {
                    current_nodes.clone()
                };
                for n in source {
                    if let Some(v) = n.attr(attr_name) {
                        vals.push(v.to_owned());
                    }
                }
                return Ok(vals);
            }
            XPathTest::AnyAttr => {
                if !is_last {
                    return Err(FormulaError::Value);
                }
                let mut vals = Vec::new();
                for n in &current_nodes {
                    for (_, v) in &n.attrs {
                        vals.push(v.clone());
                    }
                }
                return Ok(vals);
            }
            XPathTest::Text => {
                if !is_last {
                    return Err(FormulaError::Value);
                }
                let vals = current_nodes.iter().map(|n| n.direct_text()).collect();
                return Ok(vals);
            }
            XPathTest::SelfNode => {
                if at_doc_root {
                    current_nodes = vec![root];
                    at_doc_root = false;
                }
                current_nodes = apply_preds(current_nodes, &step.preds);
            }
            XPathTest::Tag(_) | XPathTest::Any => {
                let mut next = Vec::new();
                if at_doc_root {
                    match step.axis {
                        XPathAxis::Child => {
                            if node_matches_test(root, &step.test) {
                                next.push(root);
                            }
                        }
                        XPathAxis::Descendant => {
                            let mut all = Vec::new();
                            collect_descendants(root, &mut all);
                            for n in all {
                                if node_matches_test(n, &step.test) {
                                    next.push(n);
                                }
                            }
                        }
                    }
                    at_doc_root = false;
                } else {
                    for parent in &current_nodes {
                        match step.axis {
                            XPathAxis::Child => {
                                for ch in parent.child_elements() {
                                    if node_matches_test(ch, &step.test) {
                                        next.push(ch);
                                    }
                                }
                            }
                            XPathAxis::Descendant => {
                                let mut all = Vec::new();
                                for ch in parent.child_elements() {
                                    collect_descendants(ch, &mut all);
                                }
                                for n in all {
                                    if node_matches_test(n, &step.test) {
                                        next.push(n);
                                    }
                                }
                            }
                        }
                    }
                }
                current_nodes = apply_preds(next, &step.preds);
            }
        }
    }

    Ok(current_nodes.iter().map(|n| n.text_content()).collect())
}

fn xml_text_to_scalar(s: String) -> FormulaScalar {
    let trimmed = s.trim();
    if !trimmed.is_empty()
        && let Ok(n) = trimmed.parse::<f64>()
        && n.is_finite()
    {
        return FormulaScalar::Number(n);
    }
    FormulaScalar::Str(s)
}

fn eval_filterxml(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() != 2 {
        return Err(FormulaError::Value);
    }
    let xml_str = eval_str_arg(host, &args[0])?;
    let xpath_str = eval_str_arg(host, &args[1])?;

    let mut parser = XmlParser::new(&xml_str);
    let root = parser.parse_document()?;

    let mut results = Vec::new();
    for branch in split_xpath_unions(&xpath_str) {
        if branch.is_empty() {
            return Err(FormulaError::Value);
        }
        let mut branch_vals = eval_xpath_branch(&root, branch)?;
        results.append(&mut branch_vals);
    }
    if results.is_empty() {
        return Err(FormulaError::Value);
    }

    let scalars: Vec<FormulaScalar> = results.into_iter().map(xml_text_to_scalar).collect();
    if scalars.len() == 1 {
        Ok(FormulaValue::Scalar(scalars.into_iter().next().unwrap()))
    } else {
        Ok(FormulaValue::Array(ArrayVal {
            rows: scalars.len(),
            cols: 1,
            items: scalars,
        }))
    }
}

// ============================================================================
// 5. Excel 365 Analytics (TRIMRANGE, GROUPBY, PIVOTBY)
// ============================================================================

fn eval_trimrange(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.is_empty() || args.len() > 3 {
        return Err(FormulaError::Value);
    }
    let m = get_matrix(host, &args[0])?;
    let trim_rows = if args.get(1).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[1])?.trunc() as i32
    } else {
        3
    };
    let trim_cols = if args.get(2).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[2])?.trunc() as i32
    } else {
        3
    };
    if !(0..=3).contains(&trim_rows) || !(0..=3).contains(&trim_cols) {
        return Err(FormulaError::Value);
    }
    let total_rows = m.rows();
    let total_cols = m.cols();
    if total_rows == 0 || total_cols == 0 {
        return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
    }

    let mut r_start = 0usize;
    let mut r_end = total_rows - 1;
    let mut c_start = 0usize;
    let mut c_end = total_cols - 1;

    // Sparse boundary clamping for sheet ranges: never scan trailing empty rows/cols past used bounds.
    if let MatrixSrc::Range { sheet, r0, c0, .. } = m {
        let (mr, mc) = host.get_used_bounds(sheet);
        if (trim_rows & 2) != 0 {
            if mr < r0 as isize {
                return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
            }
            r_end = r_end.min((mr as usize) - r0);
        }
        if (trim_cols & 2) != 0 {
            if mc < c0 as isize {
                return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
            }
            c_end = c_end.min((mc as usize) - c0);
        }
    }

    let row_is_blank = |r: usize, cs: usize, ce: usize| -> bool {
        (cs..=ce).all(|c| matches!(m.get(host, r, c), FormulaScalar::Empty))
    };
    if (trim_rows & 1) != 0 {
        while r_start <= r_end && row_is_blank(r_start, c_start, c_end) {
            r_start += 1;
        }
    }
    if r_start > r_end {
        return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
    }
    if (trim_rows & 2) != 0 {
        while r_end > r_start && row_is_blank(r_end, c_start, c_end) {
            r_end -= 1;
        }
        if row_is_blank(r_end, c_start, c_end) {
            return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
        }
    }

    let col_is_blank = |c: usize, rs: usize, re: usize| -> bool {
        (rs..=re).all(|r| matches!(m.get(host, r, c), FormulaScalar::Empty))
    };
    if (trim_cols & 1) != 0 {
        while c_start <= c_end && col_is_blank(c_start, r_start, r_end) {
            c_start += 1;
        }
    }
    if c_start > c_end {
        return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
    }
    if (trim_cols & 2) != 0 {
        while c_end > c_start && col_is_blank(c_end, r_start, r_end) {
            c_end -= 1;
        }
        if col_is_blank(c_end, r_start, r_end) {
            return Ok(FormulaValue::Scalar(FormulaScalar::Empty));
        }
    }

    let out_rows = r_end - r_start + 1;
    let out_cols = c_end - c_start + 1;
    if out_rows == 1 && out_cols == 1 {
        return Ok(FormulaValue::Scalar(m.get(host, r_start, c_start)));
    }
    check_array_dims(out_rows, out_cols)?;
    let mut items = Vec::with_capacity(out_rows * out_cols);
    for r in r_start..=r_end {
        for c in c_start..=c_end {
            items.push(m.get(host, r, c));
        }
    }
    Ok(FormulaValue::Array(ArrayVal {
        rows: out_rows,
        cols: out_cols,
        items,
    }))
}

enum AggFn {
    Eta(&'static str),
    Lambda(Box<LambdaVal>),
}

fn canonical_eta_name(raw: &str) -> Option<&'static str> {
    match raw.to_ascii_uppercase().as_str() {
        "SUM" => Some("SUM"),
        "AVERAGE" => Some("AVERAGE"),
        "COUNT" => Some("COUNT"),
        "COUNTA" => Some("COUNTA"),
        "MAX" => Some("MAX"),
        "MIN" => Some("MIN"),
        "MEDIAN" => Some("MEDIAN"),
        "PRODUCT" => Some("PRODUCT"),
        "STDEV" | "STDEV.S" => Some("STDEV.S"),
        "STDEVP" | "STDEV.P" => Some("STDEV.P"),
        "VAR" | "VAR.S" => Some("VAR.S"),
        "VARP" | "VAR.P" => Some("VAR.P"),
        "PERCENTOF" => Some("PERCENTOF"),
        "ARRAYTOTEXT" => Some("ARRAYTOTEXT"),
        "CONCAT" => Some("CONCAT"),
        _ => None,
    }
}

fn resolve_agg_fn(host: &mut dyn EvalHost, ast: &Ast) -> Result<AggFn, FormulaError> {
    if let Ast::Name { sheet: None, name } = ast {
        // Prefer an in-scope lambda binding if one exists, otherwise treat as eta-reduced builtin
        if let FormulaValue::Lambda(lam) = host.eval_expr(ast) {
            return Ok(AggFn::Lambda(lam));
        }
        if let Some(canon) = canonical_eta_name(name) {
            return Ok(AggFn::Eta(canon));
        }
        return Err(FormulaError::Name);
    }
    match host.eval_expr(ast) {
        FormulaValue::Lambda(lam) => Ok(AggFn::Lambda(lam)),
        FormulaValue::Scalar(FormulaScalar::Error(e)) => Err(e),
        _ => Err(FormulaError::Value),
    }
}

fn sum_numeric_scalars(vals: &[FormulaScalar]) -> Result<f64, FormulaError> {
    let mut total = 0.0;
    for v in vals {
        match v {
            FormulaScalar::Number(n) => total += *n,
            FormulaScalar::Error(e) => return Err(*e),
            _ => {}
        }
    }
    Ok(total)
}

fn apply_agg_fn(
    host: &mut dyn EvalHost,
    agg: &AggFn,
    vals: &[FormulaScalar],
    grand_total_sum: Option<Result<f64, FormulaError>>,
) -> FormulaScalar {
    match agg {
        AggFn::Lambda(lam) => {
            let arr = FormulaValue::Array(ArrayVal {
                rows: vals.len().max(1),
                cols: 1,
                items: if vals.is_empty() {
                    vec![FormulaScalar::Empty]
                } else {
                    vals.to_vec()
                },
            });
            host.invoke_lambda(lam, vec![arr]).into_scalar()
        }
        AggFn::Eta(name) => match *name {
            "COUNTA" => {
                let cnt = vals
                    .iter()
                    .filter(|v| !matches!(v, FormulaScalar::Empty))
                    .count();
                FormulaScalar::Number(cnt as f64)
            }
            "COUNT" => {
                let cnt = vals
                    .iter()
                    .filter(|v| matches!(v, FormulaScalar::Number(_)))
                    .count();
                FormulaScalar::Number(cnt as f64)
            }
            "CONCAT" => {
                let mut out = String::new();
                for v in vals {
                    match coerce_to_string(v) {
                        Ok(s) => out.push_str(&s),
                        Err(e) => return FormulaScalar::Error(e),
                    }
                }
                FormulaScalar::Str(out)
            }
            "ARRAYTOTEXT" => {
                let mut parts = Vec::with_capacity(vals.len());
                for v in vals {
                    match v {
                        FormulaScalar::Empty => parts.push(String::new()),
                        FormulaScalar::Error(e) => parts.push(e.as_str().to_owned()),
                        other => parts.push(coerce_to_string(other).unwrap_or_default()),
                    }
                }
                FormulaScalar::Str(parts.join(", "))
            }
            "SUM" => match sum_numeric_scalars(vals) {
                Ok(s) => FormulaScalar::Number(s),
                Err(e) => FormulaScalar::Error(e),
            },
            "AVERAGE" => {
                let mut sum = 0.0;
                let mut count = 0usize;
                for v in vals {
                    match v {
                        FormulaScalar::Number(n) => {
                            sum += *n;
                            count += 1;
                        }
                        FormulaScalar::Error(e) => return FormulaScalar::Error(*e),
                        _ => {}
                    }
                }
                if count == 0 {
                    FormulaScalar::Error(FormulaError::Div0)
                } else {
                    FormulaScalar::Number(sum / count as f64)
                }
            }
            "MAX" => {
                let mut best = f64::NEG_INFINITY;
                let mut any = false;
                for v in vals {
                    match v {
                        FormulaScalar::Number(n) => {
                            if *n > best {
                                best = *n;
                            }
                            any = true;
                        }
                        FormulaScalar::Error(e) => return FormulaScalar::Error(*e),
                        _ => {}
                    }
                }
                FormulaScalar::Number(if any { best } else { 0.0 })
            }
            "MIN" => {
                let mut best = f64::INFINITY;
                let mut any = false;
                for v in vals {
                    match v {
                        FormulaScalar::Number(n) => {
                            if *n < best {
                                best = *n;
                            }
                            any = true;
                        }
                        FormulaScalar::Error(e) => return FormulaScalar::Error(*e),
                        _ => {}
                    }
                }
                FormulaScalar::Number(if any { best } else { 0.0 })
            }
            "PRODUCT" => {
                let mut prod = 1.0;
                let mut any = false;
                for v in vals {
                    match v {
                        FormulaScalar::Number(n) => {
                            prod *= *n;
                            any = true;
                        }
                        FormulaScalar::Error(e) => return FormulaScalar::Error(*e),
                        _ => {}
                    }
                }
                FormulaScalar::Number(if any { prod } else { 0.0 })
            }
            "PERCENTOF" => {
                let sub_sum = match sum_numeric_scalars(vals) {
                    Ok(s) => s,
                    Err(e) => return FormulaScalar::Error(e),
                };
                let total_sum = match grand_total_sum {
                    Some(Ok(s)) => s,
                    Some(Err(e)) => return FormulaScalar::Error(e),
                    None => sub_sum,
                };
                if total_sum == 0.0 {
                    FormulaScalar::Error(FormulaError::Div0)
                } else {
                    FormulaScalar::Number(sub_sum / total_sum)
                }
            }
            "MEDIAN" | "STDEV.S" | "VAR.S" | "STDEV.P" | "VAR.P" => {
                let mut nums = Vec::with_capacity(vals.len());
                for v in vals {
                    match v {
                        FormulaScalar::Number(n) => nums.push(*n),
                        FormulaScalar::Error(e) => return FormulaScalar::Error(*e),
                        _ => {}
                    }
                }
                match *name {
                    "MEDIAN" => {
                        if nums.is_empty() {
                            return FormulaScalar::Error(FormulaError::Num);
                        }
                        nums.sort_by(|a, b| a.total_cmp(b));
                        let mid = nums.len() / 2;
                        let m = if nums.len() % 2 == 1 {
                            nums[mid]
                        } else {
                            (nums[mid - 1] + nums[mid]) / 2.0
                        };
                        FormulaScalar::Number(m)
                    }
                    "STDEV.S" | "VAR.S" => {
                        if nums.len() < 2 {
                            return FormulaScalar::Error(FormulaError::Div0);
                        }
                        let mean = nums.iter().sum::<f64>() / nums.len() as f64;
                        let ssd: f64 = nums.iter().map(|x| (x - mean) * (x - mean)).sum();
                        let var = ssd / (nums.len() - 1) as f64;
                        FormulaScalar::Number(if *name == "STDEV.S" { var.sqrt() } else { var })
                    }
                    "STDEV.P" | "VAR.P" => {
                        if nums.is_empty() {
                            return FormulaScalar::Error(FormulaError::Div0);
                        }
                        let mean = nums.iter().sum::<f64>() / nums.len() as f64;
                        let ssd: f64 = nums.iter().map(|x| (x - mean) * (x - mean)).sum();
                        let var = ssd / nums.len() as f64;
                        FormulaScalar::Number(if *name == "STDEV.P" { var.sqrt() } else { var })
                    }
                    _ => unreachable!(),
                }
            }
            _ => FormulaScalar::Error(FormulaError::Name),
        },
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum KeyAtom {
    Empty,
    Number(u64),
    Bool(bool),
    Str(String),
    Error(FormulaError),
}

fn scalar_to_key_atom(sc: &FormulaScalar) -> KeyAtom {
    match sc {
        FormulaScalar::Empty => KeyAtom::Empty,
        FormulaScalar::Number(n) => {
            let norm = if *n == 0.0 { 0.0 } else { *n };
            KeyAtom::Number(norm.to_bits())
        }
        FormulaScalar::Bool(b) => KeyAtom::Bool(*b),
        FormulaScalar::Str(s) => KeyAtom::Str(s.to_lowercase()),
        FormulaScalar::Error(e) => KeyAtom::Error(*e),
    }
}

fn compare_scalar_rows(a: &[FormulaScalar], b: &[FormulaScalar]) -> Ordering {
    for (sa, sb) in a.iter().zip(b.iter()) {
        let cmp = compare_scalars(sa, sb).unwrap_or(0);
        if cmp < 0 {
            return Ordering::Less;
        }
        if cmp > 0 {
            return Ordering::Greater;
        }
    }
    Ordering::Equal
}

fn detect_headers(
    host: &mut dyn EvalHost,
    field_headers_arg: Option<&Ast>,
    vals: &MatrixSrc,
) -> Result<(bool, bool), FormulaError> {
    if let Some(a) = field_headers_arg
        && !host.is_omitted_arg(a)
    {
        let code = eval_num_arg(host, a)?.trunc() as i32;
        return match code {
            0 => Ok((false, false)),
            1 => Ok((true, false)),
            2 => Ok((false, true)),
            3 => Ok((true, true)),
            _ => Err(FormulaError::Value),
        };
    }
    // Auto-detect: if >1 rows and row 0 of values is all text, treat as headers and show
    if vals.rows() > 1 {
        let all_str =
            (0..vals.cols()).all(|c| matches!(vals.get(host, 0, c), FormulaScalar::Str(_)));
        if all_str {
            return Ok((true, true));
        }
    }
    Ok((false, false))
}

fn build_filter_mask(
    host: &mut dyn EvalHost,
    filter_arg: Option<&Ast>,
    total_rows: usize,
    data_start: usize,
) -> Result<Option<Vec<bool>>, FormulaError> {
    let Some(a) = filter_arg else {
        return Ok(None);
    };
    if host.is_omitted_arg(a) {
        return Ok(None);
    }
    let fm = get_matrix(host, a)?;
    let data_len = total_rows.saturating_sub(data_start);
    if fm.rows() == total_rows {
        let mut mask = Vec::with_capacity(total_rows);
        for r in 0..total_rows {
            let keep = coerce_to_bool(&fm.get(host, r, 0)).unwrap_or(false);
            mask.push(keep);
        }
        Ok(Some(mask))
    } else if fm.rows() == data_len {
        let mut mask = vec![false; total_rows];
        for i in 0..data_len {
            let keep = coerce_to_bool(&fm.get(host, i, 0)).unwrap_or(false);
            mask[data_start + i] = keep;
        }
        Ok(Some(mask))
    } else {
        Err(FormulaError::Value)
    }
}

fn eval_groupby(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() < 3 || args.len() > 8 {
        return Err(FormulaError::Value);
    }
    let row_fields = get_matrix(host, &args[0])?;
    let values = get_matrix(host, &args[1])?;
    if row_fields.rows() != values.rows() || row_fields.rows() == 0 {
        return Err(FormulaError::Value);
    }
    let agg = resolve_agg_fn(host, &args[2])?;
    let (has_headers, show_headers) = detect_headers(host, args.get(3), &values)?;
    let total_depth = if args.get(4).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[4])?.trunc() as i32
    } else {
        1
    };
    let sort_order = if args.get(5).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[5])?.trunc() as i32
    } else {
        0
    };
    let data_start = if has_headers { 1 } else { 0 };
    let filter_mask = build_filter_mask(host, args.get(6), row_fields.rows(), data_start)?;

    let kr = row_fields.cols();
    let kv = values.cols();
    let out_cols = kr + kv;
    let is_percentof = matches!(agg, AggFn::Eta("PERCENTOF"));
    let need_grand = total_depth != 0 || is_percentof;

    // Single-pass hash-bucketed collection with compact group IDs and scratch key buffer.
    let mut group_map: HashMap<Vec<KeyAtom>, usize> = HashMap::new();
    let mut group_displays: Vec<Vec<FormulaScalar>> = Vec::new();
    let mut group_vals: Vec<Vec<Vec<FormulaScalar>>> = Vec::new();
    let mut grand_vals: Vec<Vec<FormulaScalar>> = if need_grand {
        vec![Vec::new(); kv]
    } else {
        Vec::new()
    };

    let mut key_buf: Vec<KeyAtom> = Vec::with_capacity(kr);
    let mut disp_buf: Vec<FormulaScalar> = Vec::with_capacity(kr);

    for r in data_start..row_fields.rows() {
        if let Some(ref mask) = filter_mask
            && !mask[r]
        {
            continue;
        }
        key_buf.clear();
        disp_buf.clear();
        for c in 0..kr {
            let sc = row_fields.get(host, r, c);
            key_buf.push(scalar_to_key_atom(&sc));
            disp_buf.push(sc);
        }
        let g_id = if let Some(&id) = group_map.get(&key_buf) {
            id
        } else {
            let id = group_displays.len();
            group_map.insert(key_buf.clone(), id);
            group_displays.push(disp_buf.clone());
            group_vals.push(vec![Vec::new(); kv]);
            id
        };
        let buckets = &mut group_vals[g_id];
        for vc in 0..kv {
            let v = values.get(host, r, vc);
            if need_grand {
                grand_vals[vc].push(v.clone());
            }
            buckets[vc].push(v);
        }
    }

    let grand_sums: Vec<Option<Result<f64, FormulaError>>> = if is_percentof {
        grand_vals
            .iter()
            .map(|gv| Some(sum_numeric_scalars(gv)))
            .collect()
    } else {
        vec![None; kv]
    };

    // Build aggregated rows
    let mut agg_rows: Vec<Vec<FormulaScalar>> = Vec::with_capacity(group_displays.len());
    for (display, buckets) in group_displays.into_iter().zip(group_vals.iter()) {
        let mut row = Vec::with_capacity(out_cols);
        row.extend(display);
        for vc in 0..kv {
            row.push(apply_agg_fn(host, &agg, &buckets[vc], grand_sums[vc]));
        }
        agg_rows.push(row);
    }

    // Sort groups
    if sort_order == 0 {
        agg_rows.sort_by(|a, b| compare_scalar_rows(&a[..kr], &b[..kr]));
    } else {
        let desc = sort_order < 0;
        let col_idx = (sort_order.unsigned_abs() as usize).saturating_sub(1);
        if col_idx >= out_cols {
            return Err(FormulaError::Value);
        }
        agg_rows.sort_by(|a, b| {
            let ord = match compare_scalars(&a[col_idx], &b[col_idx]).unwrap_or(0) {
                x if x < 0 => Ordering::Less,
                x if x > 0 => Ordering::Greater,
                _ => Ordering::Equal,
            };
            if desc { ord.reverse() } else { ord }
        });
    }

    // Assemble final matrix
    let mut final_rows: Vec<Vec<FormulaScalar>> = Vec::new();
    if show_headers {
        let mut hdr = Vec::with_capacity(out_cols);
        if has_headers {
            for c in 0..kr {
                hdr.push(row_fields.get(host, 0, c));
            }
            for c in 0..kv {
                hdr.push(values.get(host, 0, c));
            }
        } else {
            for c in 0..kr {
                hdr.push(FormulaScalar::Str(format!("Row Field {}", c + 1)));
            }
            for c in 0..kv {
                hdr.push(FormulaScalar::Str(format!("Value {}", c + 1)));
            }
        }
        final_rows.push(hdr);
    }

    let make_total_row = |host: &mut dyn EvalHost| -> Vec<FormulaScalar> {
        let mut trow = Vec::with_capacity(out_cols);
        for c in 0..kr {
            trow.push(if c == 0 {
                FormulaScalar::Str("Total".to_owned())
            } else {
                FormulaScalar::Empty
            });
        }
        for vc in 0..kv {
            trow.push(apply_agg_fn(host, &agg, &grand_vals[vc], grand_sums[vc]));
        }
        trow
    };

    if total_depth < 0 {
        final_rows.push(make_total_row(host));
    }
    final_rows.extend(agg_rows);
    if total_depth > 0 {
        final_rows.push(make_total_row(host));
    }

    let out_rows = final_rows.len();
    if out_rows == 0 {
        return Err(FormulaError::Calc);
    }
    check_array_dims(out_rows, out_cols)?;
    let mut items = Vec::with_capacity(out_rows * out_cols);
    for row in final_rows {
        items.extend(row);
    }
    Ok(FormulaValue::Array(ArrayVal {
        rows: out_rows,
        cols: out_cols,
        items,
    }))
}

fn eval_pivotby(host: &mut dyn EvalHost, args: &[Ast]) -> Result<FormulaValue, FormulaError> {
    if args.len() < 4 || args.len() > 11 {
        return Err(FormulaError::Value);
    }
    let has_row_fields = !host.is_omitted_arg(&args[0]);
    let has_col_fields = !host.is_omitted_arg(&args[1]);
    let values = get_matrix(host, &args[2])?;
    let total_rows = values.rows();
    if total_rows == 0 {
        return Err(FormulaError::Value);
    }
    let row_fields = if has_row_fields {
        let m = get_matrix(host, &args[0])?;
        if m.rows() != total_rows {
            return Err(FormulaError::Value);
        }
        Some(m)
    } else {
        None
    };
    let col_fields = if has_col_fields {
        let m = get_matrix(host, &args[1])?;
        if m.rows() != total_rows {
            return Err(FormulaError::Value);
        }
        Some(m)
    } else {
        None
    };

    let agg = resolve_agg_fn(host, &args[3])?;
    let (has_headers, show_headers) = detect_headers(host, args.get(4), &values)?;
    let row_total_depth = if args.get(5).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[5])?.trunc() as i32
    } else {
        1
    };
    let row_sort_order = if args.get(6).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[6])?.trunc() as i32
    } else {
        0
    };
    let col_total_depth = if args.get(7).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[7])?.trunc() as i32
    } else {
        1
    };
    let col_sort_order = if args.get(8).is_some_and(|a| !host.is_omitted_arg(a)) {
        eval_num_arg(host, &args[8])?.trunc() as i32
    } else {
        0
    };

    let data_start = if has_headers { 1 } else { 0 };
    let filter_mask = build_filter_mask(host, args.get(9), total_rows, data_start)?;

    let kr = row_fields.as_ref().map_or(0, MatrixSrc::cols);
    let kc = col_fields.as_ref().map_or(0, MatrixSrc::cols);
    let kv = values.cols();

    let has_col_total = col_total_depth != 0 && kc > 0;
    let has_row_total = row_total_depth != 0 && kr > 0;
    let is_percentof = matches!(agg, AggFn::Eta("PERCENTOF"));
    let need_grand = (has_row_total && has_col_total) || is_percentof;

    // Single-pass hash-bucketed collection with compact integer row/col IDs.
    let mut row_map: HashMap<Vec<KeyAtom>, usize> = HashMap::new();
    let mut row_displays: Vec<Vec<FormulaScalar>> = Vec::new();
    let mut col_map: HashMap<Vec<KeyAtom>, usize> = HashMap::new();
    let mut col_displays: Vec<Vec<FormulaScalar>> = Vec::new();

    let mut cell_buckets: HashMap<(usize, usize), Vec<Vec<FormulaScalar>>> = HashMap::new();
    let mut row_totals_buckets: Vec<Vec<Vec<FormulaScalar>>> = Vec::new();
    let mut col_totals_buckets: Vec<Vec<Vec<FormulaScalar>>> = Vec::new();
    let mut grand_vals: Vec<Vec<FormulaScalar>> = if need_grand {
        vec![Vec::new(); kv]
    } else {
        Vec::new()
    };

    let mut r_key_buf: Vec<KeyAtom> = Vec::with_capacity(kr);
    let mut r_disp_buf: Vec<FormulaScalar> = Vec::with_capacity(kr);
    let mut c_key_buf: Vec<KeyAtom> = Vec::with_capacity(kc);
    let mut c_disp_buf: Vec<FormulaScalar> = Vec::with_capacity(kc);

    for r in data_start..total_rows {
        if let Some(ref mask) = filter_mask
            && !mask[r]
        {
            continue;
        }
        r_key_buf.clear();
        r_disp_buf.clear();
        if let Some(ref rf) = row_fields {
            for c in 0..kr {
                let sc = rf.get(host, r, c);
                r_key_buf.push(scalar_to_key_atom(&sc));
                r_disp_buf.push(sc);
            }
        }
        let r_id = if let Some(&id) = row_map.get(&r_key_buf) {
            id
        } else {
            let id = row_displays.len();
            row_map.insert(r_key_buf.clone(), id);
            row_displays.push(r_disp_buf.clone());
            if has_col_total {
                row_totals_buckets.push(vec![Vec::new(); kv]);
            }
            id
        };

        c_key_buf.clear();
        c_disp_buf.clear();
        if let Some(ref cf) = col_fields {
            for c in 0..kc {
                let sc = cf.get(host, r, c);
                c_key_buf.push(scalar_to_key_atom(&sc));
                c_disp_buf.push(sc);
            }
        }
        let c_id = if let Some(&id) = col_map.get(&c_key_buf) {
            id
        } else {
            let id = col_displays.len();
            col_map.insert(c_key_buf.clone(), id);
            col_displays.push(c_disp_buf.clone());
            if has_row_total {
                col_totals_buckets.push(vec![Vec::new(); kv]);
            }
            id
        };

        let cell_entry = cell_buckets
            .entry((r_id, c_id))
            .or_insert_with(|| vec![Vec::new(); kv]);

        for vc in 0..kv {
            let v = values.get(host, r, vc);
            if has_col_total {
                row_totals_buckets[r_id][vc].push(v.clone());
            }
            if has_row_total {
                col_totals_buckets[c_id][vc].push(v.clone());
            }
            if need_grand {
                grand_vals[vc].push(v.clone());
            }
            cell_entry[vc].push(v);
        }
    }

    let grand_sums: Vec<Option<Result<f64, FormulaError>>> = if is_percentof {
        grand_vals
            .iter()
            .map(|gv| Some(sum_numeric_scalars(gv)))
            .collect()
    } else {
        vec![None; kv]
    };

    // Sort row and col IDs by display scalars
    let mut row_order: Vec<usize> = (0..row_displays.len()).collect();
    row_order.sort_by(|&a, &b| {
        let ord = compare_scalar_rows(&row_displays[a], &row_displays[b]);
        if row_sort_order < 0 {
            ord.reverse()
        } else {
            ord
        }
    });
    let mut col_order: Vec<usize> = (0..col_displays.len()).collect();
    col_order.sort_by(|&a, &b| {
        let ord = compare_scalar_rows(&col_displays[a], &col_displays[b]);
        if col_sort_order < 0 {
            ord.reverse()
        } else {
            ord
        }
    });

    let col_total_left = col_total_depth < 0 && has_col_total;
    let col_total_right = col_total_depth > 0 && has_col_total;

    let data_col_groups = col_order.len() + usize::from(has_col_total);
    let out_cols = kr + data_col_groups * kv;

    let mut final_rows: Vec<Vec<FormulaScalar>> = Vec::new();

    // Column header rows (kc rows if kc > 0)
    if kc > 0 {
        for ch_row in 0..kc {
            let mut row = Vec::with_capacity(out_cols);
            for rc in 0..kr {
                if show_headers && ch_row + 1 == kc && has_headers {
                    row.push(
                        row_fields
                            .as_ref()
                            .map_or(FormulaScalar::Empty, |rf| rf.get(host, 0, rc)),
                    );
                } else {
                    row.push(FormulaScalar::Empty);
                }
            }
            if col_total_left {
                for vc in 0..kv {
                    row.push(if ch_row == 0 && vc == 0 {
                        FormulaScalar::Str("Total".to_owned())
                    } else {
                        FormulaScalar::Empty
                    });
                }
            }
            for &c_id in &col_order {
                let cdisp = &col_displays[c_id];
                for vc in 0..kv {
                    row.push(if vc == 0 {
                        cdisp[ch_row].clone()
                    } else {
                        FormulaScalar::Empty
                    });
                }
            }
            if col_total_right {
                for vc in 0..kv {
                    row.push(if ch_row == 0 && vc == 0 {
                        FormulaScalar::Str("Total".to_owned())
                    } else {
                        FormulaScalar::Empty
                    });
                }
            }
            final_rows.push(row);
        }
    }

    // Optional value header row when show_headers and multiple values (or kc == 0)
    if show_headers && (kv > 1 || kc == 0) {
        let mut row = Vec::with_capacity(out_cols);
        for rc in 0..kr {
            if kc == 0 && has_headers {
                row.push(
                    row_fields
                        .as_ref()
                        .map_or(FormulaScalar::Empty, |rf| rf.get(host, 0, rc)),
                );
            } else {
                row.push(FormulaScalar::Empty);
            }
        }
        for _ in 0..data_col_groups {
            for vc in 0..kv {
                if has_headers {
                    row.push(values.get(host, 0, vc));
                } else {
                    row.push(FormulaScalar::Str(format!("Value {}", vc + 1)));
                }
            }
        }
        final_rows.push(row);
    }

    let make_row_total = |host: &mut dyn EvalHost| -> Vec<FormulaScalar> {
        let mut row = Vec::with_capacity(out_cols);
        for rc in 0..kr {
            row.push(if rc == 0 {
                FormulaScalar::Str("Total".to_owned())
            } else {
                FormulaScalar::Empty
            });
        }
        if col_total_left {
            for vc in 0..kv {
                row.push(apply_agg_fn(host, &agg, &grand_vals[vc], grand_sums[vc]));
            }
        }
        for &c_id in &col_order {
            let ct = &col_totals_buckets[c_id];
            for vc in 0..kv {
                row.push(apply_agg_fn(host, &agg, &ct[vc], grand_sums[vc]));
            }
        }
        if col_total_right {
            for vc in 0..kv {
                row.push(apply_agg_fn(host, &agg, &grand_vals[vc], grand_sums[vc]));
            }
        }
        row
    };

    if row_total_depth < 0 && kr > 0 {
        final_rows.push(make_row_total(host));
    }

    for &r_id in &row_order {
        let rdisp = &row_displays[r_id];
        let mut row = Vec::with_capacity(out_cols);
        row.extend(rdisp.iter().cloned());

        if col_total_left {
            let rt = &row_totals_buckets[r_id];
            for vc in 0..kv {
                row.push(apply_agg_fn(host, &agg, &rt[vc], grand_sums[vc]));
            }
        }
        for &c_id in &col_order {
            if let Some(buckets) = cell_buckets.get(&(r_id, c_id)) {
                for vc in 0..kv {
                    row.push(apply_agg_fn(host, &agg, &buckets[vc], grand_sums[vc]));
                }
            } else {
                for _ in 0..kv {
                    row.push(FormulaScalar::Empty);
                }
            }
        }
        if col_total_right {
            let rt = &row_totals_buckets[r_id];
            for vc in 0..kv {
                row.push(apply_agg_fn(host, &agg, &rt[vc], grand_sums[vc]));
            }
        }
        final_rows.push(row);
    }

    if row_total_depth > 0 && kr > 0 {
        final_rows.push(make_row_total(host));
    }

    let out_rows = final_rows.len();
    if out_rows == 0 || out_cols == 0 {
        return Err(FormulaError::Calc);
    }
    check_array_dims(out_rows, out_cols)?;
    let mut items = Vec::with_capacity(out_rows * out_cols);
    for row in final_rows {
        items.extend(row);
    }
    Ok(FormulaValue::Array(ArrayVal {
        rows: out_rows,
        cols: out_cols,
        items,
    }))
}
