use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::engine::{MAX_ARRAY_CELLS, MAX_EXCEL_STR_LEN};
use super::types::{
    ArrayVal, Ast, EXCEL_MAX_COLS, EXCEL_MAX_ROWS, FnModule, FnTarget, FormulaError, FormulaScalar,
    FormulaValue, LambdaVal, ResolvedRange,
};
use crate::core::dates::{civil_from_days, days_from_civil, serial_to_date_parts};

#[inline]
pub(super) fn check_array_dims(rows: usize, cols: usize) -> Result<usize, FormulaError> {
    let total = rows.checked_mul(cols).ok_or(FormulaError::Num)?;
    if total > MAX_ARRAY_CELLS {
        return Err(FormulaError::Num);
    }
    Ok(total)
}

#[inline]
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub fn resolve_fn_target(raw: &str) -> FnTarget {
    if raw.is_ascii() && raw.len() <= 32 {
        let mut buf = [0u8; 32];
        for (dst, &b) in buf.iter_mut().zip(raw.as_bytes()) {
            *dst = b.to_ascii_uppercase();
        }
        let up = std::str::from_utf8(&buf[..raw.len()]).unwrap();
        if let Some((name, module)) = lookup_builtin_fn(up) {
            return FnTarget::Builtin { name, module };
        }
        return FnTarget::Dynamic(up.to_owned());
    }
    let up = raw.to_ascii_uppercase();
    if let Some((name, module)) = lookup_builtin_fn(&up) {
        FnTarget::Builtin { name, module }
    } else {
        FnTarget::Dynamic(up)
    }
}

fn lookup_builtin_fn(name: &str) -> Option<(&'static str, FnModule)> {
    Some(match name {
        // Core
        "TRUE" => ("TRUE", FnModule::Core),
        "FALSE" => ("FALSE", FnModule::Core),
        "NA" => ("NA", FnModule::Core),
        "NOT" => ("NOT", FnModule::Core),
        "AND" => ("AND", FnModule::Core),
        "OR" => ("OR", FnModule::Core),
        "XOR" => ("XOR", FnModule::Core),
        "IF" => ("IF", FnModule::Core),
        "IFS" => ("IFS", FnModule::Core),
        "SWITCH" => ("SWITCH", FnModule::Core),
        "IFERROR" => ("IFERROR", FnModule::Core),
        "IFNA" => ("IFNA", FnModule::Core),
        "SUM" => ("SUM", FnModule::Core),
        "SUMSQ" => ("SUMSQ", FnModule::Core),
        "PRODUCT" => ("PRODUCT", FnModule::Core),
        "AVERAGE" => ("AVERAGE", FnModule::Core),
        "AVERAGEA" => ("AVERAGEA", FnModule::Core),
        "MIN" => ("MIN", FnModule::Core),
        "MINA" => ("MINA", FnModule::Core),
        "MAX" => ("MAX", FnModule::Core),
        "MAXA" => ("MAXA", FnModule::Core),
        "COUNT" => ("COUNT", FnModule::Core),
        "COUNTA" => ("COUNTA", FnModule::Core),
        "COUNTBLANK" => ("COUNTBLANK", FnModule::Core),
        "MEDIAN" => ("MEDIAN", FnModule::Core),
        "LARGE" => ("LARGE", FnModule::Core),
        "SMALL" => ("SMALL", FnModule::Core),
        "SUMIF" => ("SUMIF", FnModule::Core),
        "COUNTIF" => ("COUNTIF", FnModule::Core),
        "AVERAGEIF" => ("AVERAGEIF", FnModule::Core),
        "SUMIFS" => ("SUMIFS", FnModule::Core),
        "AVERAGEIFS" => ("AVERAGEIFS", FnModule::Core),
        "MINIFS" => ("MINIFS", FnModule::Core),
        "MAXIFS" => ("MAXIFS", FnModule::Core),
        "COUNTIFS" => ("COUNTIFS", FnModule::Core),
        "SUMPRODUCT" => ("SUMPRODUCT", FnModule::Core),
        "SUBTOTAL" => ("SUBTOTAL", FnModule::Core),
        "ROUND" => ("ROUND", FnModule::Core),
        "ROUNDUP" => ("ROUNDUP", FnModule::Core),
        "ROUNDDOWN" => ("ROUNDDOWN", FnModule::Core),
        "MROUND" => ("MROUND", FnModule::Core),
        "CEILING" => ("CEILING", FnModule::Core),
        "CEILING.MATH" => ("CEILING.MATH", FnModule::Core),
        "FLOOR" => ("FLOOR", FnModule::Core),
        "FLOOR.MATH" => ("FLOOR.MATH", FnModule::Core),
        "INT" => ("INT", FnModule::Core),
        "TRUNC" => ("TRUNC", FnModule::Core),
        "ABS" => ("ABS", FnModule::Core),
        "SIGN" => ("SIGN", FnModule::Core),
        "MOD" => ("MOD", FnModule::Core),
        "POWER" => ("POWER", FnModule::Core),
        "SQRT" => ("SQRT", FnModule::Core),
        "LN" => ("LN", FnModule::Core),
        "LOG10" => ("LOG10", FnModule::Core),
        "LOG" => ("LOG", FnModule::Core),
        "EXP" => ("EXP", FnModule::Core),
        "PI" => ("PI", FnModule::Core),
        "SIN" => ("SIN", FnModule::Core),
        "COS" => ("COS", FnModule::Core),
        "TAN" => ("TAN", FnModule::Core),
        "RADIANS" => ("RADIANS", FnModule::Core),
        "DEGREES" => ("DEGREES", FnModule::Core),
        "FACT" => ("FACT", FnModule::Core),
        "CHOOSE" => ("CHOOSE", FnModule::Core),
        "ROW" => ("ROW", FnModule::Core),
        "COLUMN" => ("COLUMN", FnModule::Core),
        "ROWS" => ("ROWS", FnModule::Core),
        "COLUMNS" => ("COLUMNS", FnModule::Core),
        "MATCH" => ("MATCH", FnModule::Core),
        "XMATCH" => ("XMATCH", FnModule::Core),
        "INDEX" => ("INDEX", FnModule::Core),
        "VLOOKUP" => ("VLOOKUP", FnModule::Core),
        "HLOOKUP" => ("HLOOKUP", FnModule::Core),
        "XLOOKUP" => ("XLOOKUP", FnModule::Core),
        "OFFSET" => ("OFFSET", FnModule::Core),
        "INDIRECT" => ("INDIRECT", FnModule::Core),
        "TRANSPOSE" => ("TRANSPOSE", FnModule::Core),
        "CONCAT" => ("CONCAT", FnModule::Core),
        "CONCATENATE" => ("CONCATENATE", FnModule::Core),
        "TEXTJOIN" => ("TEXTJOIN", FnModule::Core),
        "LEFT" => ("LEFT", FnModule::Core),
        "RIGHT" => ("RIGHT", FnModule::Core),
        "MID" => ("MID", FnModule::Core),
        "LEN" => ("LEN", FnModule::Core),
        "TRIM" => ("TRIM", FnModule::Core),
        "UPPER" => ("UPPER", FnModule::Core),
        "LOWER" => ("LOWER", FnModule::Core),
        "PROPER" => ("PROPER", FnModule::Core),
        "FIND" => ("FIND", FnModule::Core),
        "SEARCH" => ("SEARCH", FnModule::Core),
        "SUBSTITUTE" => ("SUBSTITUTE", FnModule::Core),
        "REPLACE" => ("REPLACE", FnModule::Core),
        "VALUE" => ("VALUE", FnModule::Core),
        "TEXT" => ("TEXT", FnModule::Core),
        "EXACT" => ("EXACT", FnModule::Core),
        "REPT" => ("REPT", FnModule::Core),
        "CHAR" => ("CHAR", FnModule::Core),
        "CODE" => ("CODE", FnModule::Core),
        "CLEAN" => ("CLEAN", FnModule::Core),
        "T" => ("T", FnModule::Core),
        "N" => ("N", FnModule::Core),
        "DATE" => ("DATE", FnModule::Core),
        "DATEVALUE" => ("DATEVALUE", FnModule::Core),
        "TIME" => ("TIME", FnModule::Core),
        "YEAR" => ("YEAR", FnModule::Core),
        "MONTH" => ("MONTH", FnModule::Core),
        "DAY" => ("DAY", FnModule::Core),
        "HOUR" => ("HOUR", FnModule::Core),
        "MINUTE" => ("MINUTE", FnModule::Core),
        "SECOND" => ("SECOND", FnModule::Core),
        "WEEKDAY" => ("WEEKDAY", FnModule::Core),
        "EOMONTH" => ("EOMONTH", FnModule::Core),
        "EDATE" => ("EDATE", FnModule::Core),
        "DAYS" => ("DAYS", FnModule::Core),
        "DATEDIF" => ("DATEDIF", FnModule::Core),
        "NETWORKDAYS" => ("NETWORKDAYS", FnModule::Core),
        "WORKDAY" => ("WORKDAY", FnModule::Core),
        "ISBLANK" => ("ISBLANK", FnModule::Core),
        "ISERROR" => ("ISERROR", FnModule::Core),
        "ISERR" => ("ISERR", FnModule::Core),
        "ISNA" => ("ISNA", FnModule::Core),
        "ISLOGICAL" => ("ISLOGICAL", FnModule::Core),
        "ISNUMBER" => ("ISNUMBER", FnModule::Core),
        "ISTEXT" => ("ISTEXT", FnModule::Core),
        "ISNONTEXT" => ("ISNONTEXT", FnModule::Core),
        "TYPE" => ("TYPE", FnModule::Core),
        "ERROR.TYPE" => ("ERROR.TYPE", FnModule::Core),
        "PMT" => ("PMT", FnModule::Core),
        "PV" => ("PV", FnModule::Core),
        "FV" => ("FV", FnModule::Core),
        "NPV" => ("NPV", FnModule::Core),
        "IRR" => ("IRR", FnModule::Core),
        "RATE" => ("RATE", FnModule::Core),
        "NPER" => ("NPER", FnModule::Core),
        "LET" => ("LET", FnModule::Core),
        "LAMBDA" => ("LAMBDA", FnModule::Core),
        "ISOMITTED" => ("ISOMITTED", FnModule::Core),
        "MAP" => ("MAP", FnModule::Core),
        "REDUCE" => ("REDUCE", FnModule::Core),
        "SCAN" => ("SCAN", FnModule::Core),
        "BYROW" => ("BYROW", FnModule::Core),
        "BYCOL" => ("BYCOL", FnModule::Core),
        "MAKEARRAY" => ("MAKEARRAY", FnModule::Core),
        "SEQUENCE" => ("SEQUENCE", FnModule::Core),
        "FILTER" => ("FILTER", FnModule::Core),
        "SORT" => ("SORT", FnModule::Core),
        "SORTBY" => ("SORTBY", FnModule::Core),
        "UNIQUE" => ("UNIQUE", FnModule::Core),
        "TAKE" => ("TAKE", FnModule::Core),
        "DROP" => ("DROP", FnModule::Core),
        "HSTACK" => ("HSTACK", FnModule::Core),
        "VSTACK" => ("VSTACK", FnModule::Core),
        "CHOOSECOLS" => ("CHOOSECOLS", FnModule::Core),
        "CHOOSEROWS" => ("CHOOSEROWS", FnModule::Core),
        "TOCOL" => ("TOCOL", FnModule::Core),
        "TOROW" => ("TOROW", FnModule::Core),
        "TEXTSPLIT" => ("TEXTSPLIT", FnModule::Core),
        "TEXTBEFORE" => ("TEXTBEFORE", FnModule::Core),
        "TEXTAFTER" => ("TEXTAFTER", FnModule::Core),
        // Finance
        "XNPV" => ("XNPV", FnModule::Finance),
        "XIRR" => ("XIRR", FnModule::Finance),
        "MIRR" => ("MIRR", FnModule::Finance),
        "IPMT" => ("IPMT", FnModule::Finance),
        "PPMT" => ("PPMT", FnModule::Finance),
        "CUMIPMT" => ("CUMIPMT", FnModule::Finance),
        "CUMPRINC" => ("CUMPRINC", FnModule::Finance),
        "SLN" => ("SLN", FnModule::Finance),
        "SYD" => ("SYD", FnModule::Finance),
        "DB" => ("DB", FnModule::Finance),
        "DDB" => ("DDB", FnModule::Finance),
        "EFFECT" => ("EFFECT", FnModule::Finance),
        "NOMINAL" => ("NOMINAL", FnModule::Finance),
        // Date
        "YEARFRAC" => ("YEARFRAC", FnModule::Date),
        "DAYS360" => ("DAYS360", FnModule::Date),
        "WEEKNUM" => ("WEEKNUM", FnModule::Date),
        "ISOWEEKNUM" => ("ISOWEEKNUM", FnModule::Date),
        "NETWORKDAYS.INTL" => ("NETWORKDAYS.INTL", FnModule::Date),
        "WORKDAY.INTL" => ("WORKDAY.INTL", FnModule::Date),
        "TIMEVALUE" => ("TIMEVALUE", FnModule::Date),
        "TODAY" => ("TODAY", FnModule::Date),
        "NOW" => ("NOW", FnModule::Date),
        // Stats
        "STDEV" => ("STDEV", FnModule::Stats),
        "STDEV.S" => ("STDEV.S", FnModule::Stats),
        "STDEVP" => ("STDEVP", FnModule::Stats),
        "STDEV.P" => ("STDEV.P", FnModule::Stats),
        "STDEVA" => ("STDEVA", FnModule::Stats),
        "STDEVPA" => ("STDEVPA", FnModule::Stats),
        "VAR" => ("VAR", FnModule::Stats),
        "VAR.S" => ("VAR.S", FnModule::Stats),
        "VARP" => ("VARP", FnModule::Stats),
        "VAR.P" => ("VAR.P", FnModule::Stats),
        "VARA" => ("VARA", FnModule::Stats),
        "VARPA" => ("VARPA", FnModule::Stats),
        "AVEDEV" => ("AVEDEV", FnModule::Stats),
        "DEVSQ" => ("DEVSQ", FnModule::Stats),
        "RANK" => ("RANK", FnModule::Stats),
        "RANK.EQ" => ("RANK.EQ", FnModule::Stats),
        "RANK.AVG" => ("RANK.AVG", FnModule::Stats),
        "PERCENTILE" => ("PERCENTILE", FnModule::Stats),
        "PERCENTILE.INC" => ("PERCENTILE.INC", FnModule::Stats),
        "PERCENTILE.EXC" => ("PERCENTILE.EXC", FnModule::Stats),
        "QUARTILE" => ("QUARTILE", FnModule::Stats),
        "QUARTILE.INC" => ("QUARTILE.INC", FnModule::Stats),
        "QUARTILE.EXC" => ("QUARTILE.EXC", FnModule::Stats),
        "PERCENTRANK" => ("PERCENTRANK", FnModule::Stats),
        "PERCENTRANK.INC" => ("PERCENTRANK.INC", FnModule::Stats),
        "PERCENTRANK.EXC" => ("PERCENTRANK.EXC", FnModule::Stats),
        "GEOMEAN" => ("GEOMEAN", FnModule::Stats),
        "HARMEAN" => ("HARMEAN", FnModule::Stats),
        "TRIMMEAN" => ("TRIMMEAN", FnModule::Stats),
        "MODE" => ("MODE", FnModule::Stats),
        "MODE.SNGL" => ("MODE.SNGL", FnModule::Stats),
        "CORREL" => ("CORREL", FnModule::Stats),
        "PEARSON" => ("PEARSON", FnModule::Stats),
        "COVAR" => ("COVAR", FnModule::Stats),
        "COVARIANCE.P" => ("COVARIANCE.P", FnModule::Stats),
        "COVARIANCE.S" => ("COVARIANCE.S", FnModule::Stats),
        "SLOPE" => ("SLOPE", FnModule::Stats),
        "INTERCEPT" => ("INTERCEPT", FnModule::Stats),
        "RSQ" => ("RSQ", FnModule::Stats),
        "STEYX" => ("STEYX", FnModule::Stats),
        "FORECAST" => ("FORECAST", FnModule::Stats),
        "FORECAST.LINEAR" => ("FORECAST.LINEAR", FnModule::Stats),
        "STANDARDIZE" => ("STANDARDIZE", FnModule::Stats),
        "NORM.DIST" => ("NORM.DIST", FnModule::Stats),
        "NORMDIST" => ("NORMDIST", FnModule::Stats),
        "NORM.S.DIST" => ("NORM.S.DIST", FnModule::Stats),
        "NORMSDIST" => ("NORMSDIST", FnModule::Stats),
        "NORM.INV" => ("NORM.INV", FnModule::Stats),
        "NORMINV" => ("NORMINV", FnModule::Stats),
        "NORM.S.INV" => ("NORM.S.INV", FnModule::Stats),
        "NORMSINV" => ("NORMSINV", FnModule::Stats),
        "COMBIN" => ("COMBIN", FnModule::Stats),
        "COMBINA" => ("COMBINA", FnModule::Stats),
        "PERMUT" => ("PERMUT", FnModule::Stats),
        "PERMUTATIONA" => ("PERMUTATIONA", FnModule::Stats),
        "FACTDOUBLE" => ("FACTDOUBLE", FnModule::Stats),
        "SKEW" => ("SKEW", FnModule::Stats),
        "KURT" => ("KURT", FnModule::Stats),
        "FREQUENCY" => ("FREQUENCY", FnModule::Stats),
        // Math
        "ASIN" => ("ASIN", FnModule::Math),
        "ACOS" => ("ACOS", FnModule::Math),
        "ATAN" => ("ATAN", FnModule::Math),
        "SINH" => ("SINH", FnModule::Math),
        "COSH" => ("COSH", FnModule::Math),
        "TANH" => ("TANH", FnModule::Math),
        "ASINH" => ("ASINH", FnModule::Math),
        "ACOSH" => ("ACOSH", FnModule::Math),
        "ATANH" => ("ATANH", FnModule::Math),
        "COT" => ("COT", FnModule::Math),
        "CSC" => ("CSC", FnModule::Math),
        "SEC" => ("SEC", FnModule::Math),
        "EVEN" => ("EVEN", FnModule::Math),
        "ODD" => ("ODD", FnModule::Math),
        "SQRTPI" => ("SQRTPI", FnModule::Math),
        "ATAN2" => ("ATAN2", FnModule::Math),
        "GCD" => ("GCD", FnModule::Math),
        "LCM" => ("LCM", FnModule::Math),
        "QUOTIENT" => ("QUOTIENT", FnModule::Math),
        "ISO.CEILING" => ("ISO.CEILING", FnModule::Math),
        "CEILING.PRECISE" => ("CEILING.PRECISE", FnModule::Math),
        "FLOOR.PRECISE" => ("FLOOR.PRECISE", FnModule::Math),
        "SUMX2MY2" => ("SUMX2MY2", FnModule::Math),
        "SUMX2PY2" => ("SUMX2PY2", FnModule::Math),
        "SUMXMY2" => ("SUMXMY2", FnModule::Math),
        "SERIESSUM" => ("SERIESSUM", FnModule::Math),
        "MULTINOMIAL" => ("MULTINOMIAL", FnModule::Math),
        "MMULT" => ("MMULT", FnModule::Math),
        "MDETERM" => ("MDETERM", FnModule::Math),
        "MINVERSE" => ("MINVERSE", FnModule::Math),
        "AGGREGATE" => ("AGGREGATE", FnModule::Math),
        "BASE" => ("BASE", FnModule::Math),
        "DECIMAL" => ("DECIMAL", FnModule::Math),
        "BIN2DEC" => ("BIN2DEC", FnModule::Math),
        "DEC2BIN" => ("DEC2BIN", FnModule::Math),
        "HEX2DEC" => ("HEX2DEC", FnModule::Math),
        "DEC2HEX" => ("DEC2HEX", FnModule::Math),
        "OCT2DEC" => ("OCT2DEC", FnModule::Math),
        "DEC2OCT" => ("DEC2OCT", FnModule::Math),
        "ROMAN" => ("ROMAN", FnModule::Math),
        "ARABIC" => ("ARABIC", FnModule::Math),
        "DELTA" => ("DELTA", FnModule::Math),
        "GESTEP" => ("GESTEP", FnModule::Math),
        "BITAND" => ("BITAND", FnModule::Math),
        "BITOR" => ("BITOR", FnModule::Math),
        "BITXOR" => ("BITXOR", FnModule::Math),
        "BITLSHIFT" => ("BITLSHIFT", FnModule::Math),
        "BITRSHIFT" => ("BITRSHIFT", FnModule::Math),
        "RAND" => ("RAND", FnModule::Math),
        "RANDBETWEEN" => ("RANDBETWEEN", FnModule::Math),
        // Text / Lookup
        "LOOKUP" => ("LOOKUP", FnModule::TextLookup),
        "ADDRESS" => ("ADDRESS", FnModule::TextLookup),
        "FORMULATEXT" => ("FORMULATEXT", FnModule::TextLookup),
        "SHEET" => ("SHEET", FnModule::TextLookup),
        "SHEETS" => ("SHEETS", FnModule::TextLookup),
        "AREAS" => ("AREAS", FnModule::TextLookup),
        "HYPERLINK" => ("HYPERLINK", FnModule::TextLookup),
        "NUMBERVALUE" => ("NUMBERVALUE", FnModule::TextLookup),
        "FIXED" => ("FIXED", FnModule::TextLookup),
        "DOLLAR" => ("DOLLAR", FnModule::TextLookup),
        "UNICHAR" => ("UNICHAR", FnModule::TextLookup),
        "UNICODE" => ("UNICODE", FnModule::TextLookup),
        "VALUETOTEXT" => ("VALUETOTEXT", FnModule::TextLookup),
        "ARRAYTOTEXT" => ("ARRAYTOTEXT", FnModule::TextLookup),
        "ENCODEURL" => ("ENCODEURL", FnModule::TextLookup),
        "ISFORMULA" => ("ISFORMULA", FnModule::TextLookup),
        "ISEVEN" => ("ISEVEN", FnModule::TextLookup),
        "ISODD" => ("ISODD", FnModule::TextLookup),
        "ISREF" => ("ISREF", FnModule::TextLookup),
        "WRAPROWS" => ("WRAPROWS", FnModule::TextLookup),
        "WRAPCOLS" => ("WRAPCOLS", FnModule::TextLookup),
        "EXPAND" => ("EXPAND", FnModule::TextLookup),
        "PERCENTOF" => ("PERCENTOF", FnModule::TextLookup),
        "REGEXTEST" => ("REGEXTEST", FnModule::TextLookup),
        "REGEXEXTRACT" => ("REGEXEXTRACT", FnModule::TextLookup),
        "REGEXREPLACE" => ("REGEXREPLACE", FnModule::TextLookup),
        // Distributions (75)
        "GAMMA" => ("GAMMA", FnModule::Distributions),
        "GAMMALN" => ("GAMMALN", FnModule::Distributions),
        "GAMMALN.PRECISE" => ("GAMMALN.PRECISE", FnModule::Distributions),
        "GAMMA.DIST" => ("GAMMA.DIST", FnModule::Distributions),
        "GAMMADIST" => ("GAMMADIST", FnModule::Distributions),
        "GAMMA.INV" => ("GAMMA.INV", FnModule::Distributions),
        "GAMMAINV" => ("GAMMAINV", FnModule::Distributions),
        "BETA.DIST" => ("BETA.DIST", FnModule::Distributions),
        "BETADIST" => ("BETADIST", FnModule::Distributions),
        "BETA.INV" => ("BETA.INV", FnModule::Distributions),
        "BETAINV" => ("BETAINV", FnModule::Distributions),
        "CHISQ.DIST" => ("CHISQ.DIST", FnModule::Distributions),
        "CHISQ.DIST.RT" => ("CHISQ.DIST.RT", FnModule::Distributions),
        "CHIDIST" => ("CHIDIST", FnModule::Distributions),
        "CHISQ.INV" => ("CHISQ.INV", FnModule::Distributions),
        "CHISQ.INV.RT" => ("CHISQ.INV.RT", FnModule::Distributions),
        "CHIINV" => ("CHIINV", FnModule::Distributions),
        "CHISQ.TEST" => ("CHISQ.TEST", FnModule::Distributions),
        "CHITEST" => ("CHITEST", FnModule::Distributions),
        "T.DIST" => ("T.DIST", FnModule::Distributions),
        "T.DIST.2T" => ("T.DIST.2T", FnModule::Distributions),
        "T.DIST.RT" => ("T.DIST.RT", FnModule::Distributions),
        "TDIST" => ("TDIST", FnModule::Distributions),
        "T.INV" => ("T.INV", FnModule::Distributions),
        "T.INV.2T" => ("T.INV.2T", FnModule::Distributions),
        "TINV" => ("TINV", FnModule::Distributions),
        "T.TEST" => ("T.TEST", FnModule::Distributions),
        "TTEST" => ("TTEST", FnModule::Distributions),
        "F.DIST" => ("F.DIST", FnModule::Distributions),
        "F.DIST.RT" => ("F.DIST.RT", FnModule::Distributions),
        "FDIST" => ("FDIST", FnModule::Distributions),
        "F.INV" => ("F.INV", FnModule::Distributions),
        "F.INV.RT" => ("F.INV.RT", FnModule::Distributions),
        "FINV" => ("FINV", FnModule::Distributions),
        "F.TEST" => ("F.TEST", FnModule::Distributions),
        "FTEST" => ("FTEST", FnModule::Distributions),
        "BINOM.DIST" => ("BINOM.DIST", FnModule::Distributions),
        "BINOMDIST" => ("BINOMDIST", FnModule::Distributions),
        "BINOM.DIST.RANGE" => ("BINOM.DIST.RANGE", FnModule::Distributions),
        "BINOM.INV" => ("BINOM.INV", FnModule::Distributions),
        "CRITBINOM" => ("CRITBINOM", FnModule::Distributions),
        "NEGBINOM.DIST" => ("NEGBINOM.DIST", FnModule::Distributions),
        "NEGBINOMDIST" => ("NEGBINOMDIST", FnModule::Distributions),
        "HYPGEOM.DIST" => ("HYPGEOM.DIST", FnModule::Distributions),
        "HYPGEOMDIST" => ("HYPGEOMDIST", FnModule::Distributions),
        "POISSON.DIST" => ("POISSON.DIST", FnModule::Distributions),
        "POISSON" => ("POISSON", FnModule::Distributions),
        "EXPON.DIST" => ("EXPON.DIST", FnModule::Distributions),
        "EXPONDIST" => ("EXPONDIST", FnModule::Distributions),
        "WEIBULL.DIST" => ("WEIBULL.DIST", FnModule::Distributions),
        "WEIBULL" => ("WEIBULL", FnModule::Distributions),
        "LOGNORM.DIST" => ("LOGNORM.DIST", FnModule::Distributions),
        "LOGNORMDIST" => ("LOGNORMDIST", FnModule::Distributions),
        "LOGNORM.INV" => ("LOGNORM.INV", FnModule::Distributions),
        "LOGINV" => ("LOGINV", FnModule::Distributions),
        "PHI" => ("PHI", FnModule::Distributions),
        "GAUSS" => ("GAUSS", FnModule::Distributions),
        "CONFIDENCE" => ("CONFIDENCE", FnModule::Distributions),
        "CONFIDENCE.NORM" => ("CONFIDENCE.NORM", FnModule::Distributions),
        "CONFIDENCE.T" => ("CONFIDENCE.T", FnModule::Distributions),
        "FISHER" => ("FISHER", FnModule::Distributions),
        "FISHERINV" => ("FISHERINV", FnModule::Distributions),
        "Z.TEST" => ("Z.TEST", FnModule::Distributions),
        "ZTEST" => ("ZTEST", FnModule::Distributions),
        "PROB" => ("PROB", FnModule::Distributions),
        "SKEW.P" => ("SKEW.P", FnModule::Distributions),
        "MODE.MULT" => ("MODE.MULT", FnModule::Distributions),
        "LINEST" => ("LINEST", FnModule::Distributions),
        "LOGEST" => ("LOGEST", FnModule::Distributions),
        "TREND" => ("TREND", FnModule::Distributions),
        "GROWTH" => ("GROWTH", FnModule::Distributions),
        "FORECAST.ETS" => ("FORECAST.ETS", FnModule::Distributions),
        "FORECAST.ETS.CONFINT" => ("FORECAST.ETS.CONFINT", FnModule::Distributions),
        "FORECAST.ETS.SEASONALITY" => ("FORECAST.ETS.SEASONALITY", FnModule::Distributions),
        "FORECAST.ETS.STAT" => ("FORECAST.ETS.STAT", FnModule::Distributions),
        // Engineering (41)
        "COMPLEX" => ("COMPLEX", FnModule::Engineering),
        "IMABS" => ("IMABS", FnModule::Engineering),
        "IMAGINARY" => ("IMAGINARY", FnModule::Engineering),
        "IMARGUMENT" => ("IMARGUMENT", FnModule::Engineering),
        "IMCONJUGATE" => ("IMCONJUGATE", FnModule::Engineering),
        "IMCOS" => ("IMCOS", FnModule::Engineering),
        "IMCOSH" => ("IMCOSH", FnModule::Engineering),
        "IMCOT" => ("IMCOT", FnModule::Engineering),
        "IMCSC" => ("IMCSC", FnModule::Engineering),
        "IMCSCH" => ("IMCSCH", FnModule::Engineering),
        "IMDIV" => ("IMDIV", FnModule::Engineering),
        "IMEXP" => ("IMEXP", FnModule::Engineering),
        "IMLN" => ("IMLN", FnModule::Engineering),
        "IMLOG10" => ("IMLOG10", FnModule::Engineering),
        "IMLOG2" => ("IMLOG2", FnModule::Engineering),
        "IMPOWER" => ("IMPOWER", FnModule::Engineering),
        "IMPRODUCT" => ("IMPRODUCT", FnModule::Engineering),
        "IMREAL" => ("IMREAL", FnModule::Engineering),
        "IMSEC" => ("IMSEC", FnModule::Engineering),
        "IMSECH" => ("IMSECH", FnModule::Engineering),
        "IMSIN" => ("IMSIN", FnModule::Engineering),
        "IMSINH" => ("IMSINH", FnModule::Engineering),
        "IMSQRT" => ("IMSQRT", FnModule::Engineering),
        "IMSUB" => ("IMSUB", FnModule::Engineering),
        "IMSUM" => ("IMSUM", FnModule::Engineering),
        "IMTAN" => ("IMTAN", FnModule::Engineering),
        "BESSELI" => ("BESSELI", FnModule::Engineering),
        "BESSELJ" => ("BESSELJ", FnModule::Engineering),
        "BESSELK" => ("BESSELK", FnModule::Engineering),
        "BESSELY" => ("BESSELY", FnModule::Engineering),
        "ERF" => ("ERF", FnModule::Engineering),
        "ERF.PRECISE" => ("ERF.PRECISE", FnModule::Engineering),
        "ERFC" => ("ERFC", FnModule::Engineering),
        "ERFC.PRECISE" => ("ERFC.PRECISE", FnModule::Engineering),
        "BIN2HEX" => ("BIN2HEX", FnModule::Engineering),
        "BIN2OCT" => ("BIN2OCT", FnModule::Engineering),
        "HEX2BIN" => ("HEX2BIN", FnModule::Engineering),
        "HEX2OCT" => ("HEX2OCT", FnModule::Engineering),
        "OCT2BIN" => ("OCT2BIN", FnModule::Engineering),
        "OCT2HEX" => ("OCT2HEX", FnModule::Engineering),
        "CONVERT" => ("CONVERT", FnModule::Engineering),
        // Bonds (35)
        "TBILLEQ" => ("TBILLEQ", FnModule::Bonds),
        "TBILLPRICE" => ("TBILLPRICE", FnModule::Bonds),
        "TBILLYIELD" => ("TBILLYIELD", FnModule::Bonds),
        "DISC" => ("DISC", FnModule::Bonds),
        "INTRATE" => ("INTRATE", FnModule::Bonds),
        "RECEIVED" => ("RECEIVED", FnModule::Bonds),
        "PRICEDISC" => ("PRICEDISC", FnModule::Bonds),
        "YIELDDISC" => ("YIELDDISC", FnModule::Bonds),
        "PRICEMAT" => ("PRICEMAT", FnModule::Bonds),
        "YIELDMAT" => ("YIELDMAT", FnModule::Bonds),
        "ACCRINT" => ("ACCRINT", FnModule::Bonds),
        "ACCRINTM" => ("ACCRINTM", FnModule::Bonds),
        "DOLLARDE" => ("DOLLARDE", FnModule::Bonds),
        "DOLLARFR" => ("DOLLARFR", FnModule::Bonds),
        "FVSCHEDULE" => ("FVSCHEDULE", FnModule::Bonds),
        "ISPMT" => ("ISPMT", FnModule::Bonds),
        "PDURATION" => ("PDURATION", FnModule::Bonds),
        "RRI" => ("RRI", FnModule::Bonds),
        "VDB" => ("VDB", FnModule::Bonds),
        "AMORDEGRC" => ("AMORDEGRC", FnModule::Bonds),
        "AMORLINC" => ("AMORLINC", FnModule::Bonds),
        "COUPDAYBS" => ("COUPDAYBS", FnModule::Bonds),
        "COUPDAYS" => ("COUPDAYS", FnModule::Bonds),
        "COUPDAYSNC" => ("COUPDAYSNC", FnModule::Bonds),
        "COUPNCD" => ("COUPNCD", FnModule::Bonds),
        "COUPNUM" => ("COUPNUM", FnModule::Bonds),
        "COUPPCD" => ("COUPPCD", FnModule::Bonds),
        "PRICE" => ("PRICE", FnModule::Bonds),
        "YIELD" => ("YIELD", FnModule::Bonds),
        "DURATION" => ("DURATION", FnModule::Bonds),
        "MDURATION" => ("MDURATION", FnModule::Bonds),
        "ODDFPRICE" => ("ODDFPRICE", FnModule::Bonds),
        "ODDFYIELD" => ("ODDFYIELD", FnModule::Bonds),
        "ODDLPRICE" => ("ODDLPRICE", FnModule::Bonds),
        "ODDLYIELD" => ("ODDLYIELD", FnModule::Bonds),
        // Extra (37)
        "DAVERAGE" => ("DAVERAGE", FnModule::Extra),
        "DCOUNT" => ("DCOUNT", FnModule::Extra),
        "DCOUNTA" => ("DCOUNTA", FnModule::Extra),
        "DGET" => ("DGET", FnModule::Extra),
        "DMAX" => ("DMAX", FnModule::Extra),
        "DMIN" => ("DMIN", FnModule::Extra),
        "DPRODUCT" => ("DPRODUCT", FnModule::Extra),
        "DSTDEV" => ("DSTDEV", FnModule::Extra),
        "DSTDEVP" => ("DSTDEVP", FnModule::Extra),
        "DSUM" => ("DSUM", FnModule::Extra),
        "DVAR" => ("DVAR", FnModule::Extra),
        "DVARP" => ("DVARP", FnModule::Extra),
        "ACOT" => ("ACOT", FnModule::Extra),
        "ACOTH" => ("ACOTH", FnModule::Extra),
        "COTH" => ("COTH", FnModule::Extra),
        "CSCH" => ("CSCH", FnModule::Extra),
        "SECH" => ("SECH", FnModule::Extra),
        "MUNIT" => ("MUNIT", FnModule::Extra),
        "RANDARRAY" => ("RANDARRAY", FnModule::Extra),
        "ECMA.CEILING" => ("ECMA.CEILING", FnModule::Extra),
        "LENB" => ("LENB", FnModule::Extra),
        "LEFTB" => ("LEFTB", FnModule::Extra),
        "RIGHTB" => ("RIGHTB", FnModule::Extra),
        "MIDB" => ("MIDB", FnModule::Extra),
        "FINDB" => ("FINDB", FnModule::Extra),
        "SEARCHB" => ("SEARCHB", FnModule::Extra),
        "REPLACEB" => ("REPLACEB", FnModule::Extra),
        "ASC" => ("ASC", FnModule::Extra),
        "DBCS" => ("DBCS", FnModule::Extra),
        "JIS" => ("JIS", FnModule::Extra),
        "BAHTTEXT" => ("BAHTTEXT", FnModule::Extra),
        "CELL" => ("CELL", FnModule::Extra),
        "INFO" => ("INFO", FnModule::Extra),
        "FILTERXML" => ("FILTERXML", FnModule::Extra),
        "TRIMRANGE" => ("TRIMRANGE", FnModule::Extra),
        "GROUPBY" => ("GROUPBY", FnModule::Extra),
        "PIVOTBY" => ("PIVOTBY", FnModule::Extra),
        _ => return None,
    })
}

pub trait EvalHost {
    fn current_sheet(&self) -> usize;
    fn current_row(&self) -> usize;
    fn current_col(&self) -> usize;
    fn date1904(&self) -> bool;
    fn eval_expr(&mut self, ast: &Ast) -> FormulaValue;
    fn resolve_ref(&self, ast: &Ast) -> Option<Result<ResolvedRange, FormulaError>>;
    fn get_cell_scalar(&self, sheet: usize, row: usize, col: usize) -> FormulaScalar;
    fn get_used_bounds(&self, sheet: usize) -> (isize, isize);
    fn for_each_range_non_empty(
        &self,
        cr: ResolvedRange,
        f: &mut dyn FnMut(&FormulaScalar) -> Result<(), FormulaError>,
    ) -> Result<(), FormulaError>;
    fn for_each_range_pair_numbers(
        &self,
        r1: ResolvedRange,
        r2: ResolvedRange,
        f: &mut dyn FnMut(f64, f64) -> Result<(), FormulaError>,
    ) -> Result<(), FormulaError>;
    fn count_range_non_blank(&self, cr: ResolvedRange) -> usize;
    fn is_eval_timed_out(&self) -> bool;
    fn lookup_exact_cached(
        &mut self,
        cr: ResolvedRange,
        is_row_major: bool,
        needle: &FormulaScalar,
    ) -> Option<usize>;
    fn lookup_exact_cached_cell(
        &mut self,
        cr: ResolvedRange,
        is_row_major: bool,
        needle_sheet: usize,
        needle_row: usize,
        needle_col: usize,
    ) -> Option<Result<Option<usize>, FormulaError>>;
    fn lookup_indirect(&self, ref_text: &str) -> FormulaScalar;
    fn push_scope(&mut self);
    fn set_scope_var(&mut self, name_upper: String, val: FormulaValue);
    fn pop_scope(&mut self);
    fn capture_scope(&self) -> HashMap<String, Option<FormulaValue>>;
    fn invoke_lambda(&mut self, lam: &LambdaVal, args: Vec<FormulaValue>) -> FormulaValue;
    fn is_omitted_arg(&self, ast: &Ast) -> bool;
    fn get_cell_formula(&self, sheet: usize, row: usize, col: usize) -> Option<&str>;
    fn sheet_count(&self) -> usize;
    fn resolve_sheet_name(&self, name: &str) -> Option<usize>;
}

#[inline]
pub fn err_val(e: FormulaError) -> FormulaValue {
    FormulaValue::Scalar(FormulaScalar::Error(e))
}

#[inline]
pub fn num_val(n: f64) -> FormulaValue {
    if n.is_finite() {
        FormulaValue::Scalar(FormulaScalar::Number(if n == 0.0 { 0.0 } else { n }))
    } else {
        err_val(FormulaError::Num)
    }
}

#[inline]
pub fn bool_val(b: bool) -> FormulaValue {
    FormulaValue::Scalar(FormulaScalar::Bool(b))
}

#[inline]
pub fn str_val(s: impl Into<String>) -> FormulaValue {
    FormulaValue::Scalar(FormulaScalar::Str(s.into()))
}

pub fn coerce_to_number(v: &FormulaScalar) -> Result<f64, FormulaError> {
    match v {
        FormulaScalar::Empty => Ok(0.0),
        FormulaScalar::Number(n) => {
            if n.is_finite() {
                Ok(*n)
            } else {
                Err(FormulaError::Num)
            }
        }
        FormulaScalar::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        FormulaScalar::Error(e) => Err(*e),
        FormulaScalar::Str(raw) => {
            let s = raw.trim();
            if s.is_empty() {
                return Err(FormulaError::Value);
            }
            if let Ok(n) = s.parse::<f64>()
                && n.is_finite()
            {
                return Ok(n);
            }
            if let Some(prefix) = s.strip_suffix('%')
                && let Ok(p) = prefix.trim().parse::<f64>()
                && p.is_finite()
            {
                return Ok(p / 100.0);
            }
            Err(FormulaError::Value)
        }
    }
}

pub fn coerce_to_string(v: &FormulaScalar) -> Result<String, FormulaError> {
    match v {
        FormulaScalar::Empty => Ok(String::new()),
        FormulaScalar::Str(s) => Ok(s.clone()),
        FormulaScalar::Number(n) => Ok(format_excel_number(*n)),
        FormulaScalar::Bool(b) => Ok(if *b { "TRUE" } else { "FALSE" }.to_owned()),
        FormulaScalar::Error(e) => Err(*e),
    }
}

fn format_excel_number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_owned();
    }
    if n.fract() == 0.0 && n.abs() < 1e15 {
        return format!("{}", n as i64);
    }
    let s = format!("{n:.15}");
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_owned()
    } else {
        s
    }
}

pub fn coerce_to_bool(v: &FormulaScalar) -> Result<bool, FormulaError> {
    match v {
        FormulaScalar::Empty => Ok(false),
        FormulaScalar::Bool(b) => Ok(*b),
        FormulaScalar::Number(n) => Ok(*n != 0.0),
        FormulaScalar::Error(e) => Err(*e),
        FormulaScalar::Str(s) => {
            if s.eq_ignore_ascii_case("true") {
                Ok(true)
            } else if s.eq_ignore_ascii_case("false") {
                Ok(false)
            } else {
                Err(FormulaError::Value)
            }
        }
    }
}

fn type_rank(v: &FormulaScalar) -> u8 {
    match v {
        FormulaScalar::Number(_) => 0,
        FormulaScalar::Str(_) => 1,
        FormulaScalar::Bool(_) => 2,
        FormulaScalar::Empty | FormulaScalar::Error(_) => 3,
    }
}

pub fn compare_scalars(a: &FormulaScalar, b: &FormulaScalar) -> Result<i32, FormulaError> {
    if let FormulaScalar::Error(e) = a {
        return Err(*e);
    }
    if let FormulaScalar::Error(e) = b {
        return Err(*e);
    }
    let la;
    let rb;
    let (ar, br) = match (a, b) {
        (FormulaScalar::Empty, FormulaScalar::Empty) => return Ok(0),
        (FormulaScalar::Empty, FormulaScalar::Number(_)) => {
            la = FormulaScalar::Number(0.0);
            (&la, b)
        }
        (FormulaScalar::Empty, FormulaScalar::Str(_)) => {
            la = FormulaScalar::Str(String::new());
            (&la, b)
        }
        (FormulaScalar::Empty, FormulaScalar::Bool(_)) => {
            la = FormulaScalar::Bool(false);
            (&la, b)
        }
        (FormulaScalar::Number(_), FormulaScalar::Empty) => {
            rb = FormulaScalar::Number(0.0);
            (a, &rb)
        }
        (FormulaScalar::Str(_), FormulaScalar::Empty) => {
            rb = FormulaScalar::Str(String::new());
            (a, &rb)
        }
        (FormulaScalar::Bool(_), FormulaScalar::Empty) => {
            rb = FormulaScalar::Bool(false);
            (a, &rb)
        }
        _ => (a, b),
    };
    let ra = type_rank(ar);
    let rnk_b = type_rank(br);
    if ra != rnk_b {
        return Ok(if ra < rnk_b { -1 } else { 1 });
    }
    match (ar, br) {
        (FormulaScalar::Number(x), FormulaScalar::Number(y)) => {
            if (x - y).abs() < 1e-12 && *x == *y {
                Ok(0)
            } else if *x < *y {
                Ok(-1)
            } else if *x > *y {
                Ok(1)
            } else {
                Ok(0)
            }
        }
        (FormulaScalar::Str(x), FormulaScalar::Str(y)) => {
            let xl = x.to_lowercase();
            let yl = y.to_lowercase();
            Ok(match xl.cmp(&yl) {
                std::cmp::Ordering::Less => -1,
                std::cmp::Ordering::Equal => 0,
                std::cmp::Ordering::Greater => 1,
            })
        }
        (FormulaScalar::Bool(x), FormulaScalar::Bool(y)) => Ok(match x.cmp(y) {
            std::cmp::Ordering::Less => -1,
            std::cmp::Ordering::Equal => 0,
            std::cmp::Ordering::Greater => 1,
        }),
        _ => Ok(0),
    }
}

#[derive(Clone)]
enum WildToken {
    Star,
    QMark,
    Char(char),
}

fn compile_wildcard(pat: &str) -> Vec<WildToken> {
    let lower = pat.to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    let mut out = Vec::with_capacity(chars.len());
    let mut i = 0usize;
    while i < chars.len() {
        match chars[i] {
            '~' if i + 1 < chars.len() => {
                out.push(WildToken::Char(chars[i + 1]));
                i += 2;
            }
            '*' => {
                if !matches!(out.last(), Some(WildToken::Star)) {
                    out.push(WildToken::Star);
                }
                i += 1;
            }
            '?' => {
                out.push(WildToken::QMark);
                i += 1;
            }
            c => {
                out.push(WildToken::Char(c));
                i += 1;
            }
        }
    }
    out
}

fn match_wildcard_tokens(pat: &[WildToken], text: &str) -> bool {
    let txt: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < txt.len() {
        if pi < pat.len() {
            match pat[pi] {
                WildToken::Char(c) if c == txt[ti] => {
                    pi += 1;
                    ti += 1;
                    continue;
                }
                WildToken::QMark => {
                    pi += 1;
                    ti += 1;
                    continue;
                }
                WildToken::Star => {
                    star_pi = Some(pi);
                    pi += 1;
                    star_ti = ti;
                    continue;
                }
                _ => {}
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
    while pi < pat.len() && matches!(pat[pi], WildToken::Star) {
        pi += 1;
    }
    pi == pat.len()
}

pub fn search_wildcard(pat: &str, text: &str, start_pos: usize) -> Option<usize> {
    let tokens = compile_wildcard(pat);
    let txt: Vec<char> = text.to_lowercase().chars().collect();
    for offset in start_pos..=txt.len() {
        if wildcard_match_prefix(&tokens, &txt[offset..]) {
            return Some(offset);
        }
    }
    None
}

fn wildcard_match_prefix(pat: &[WildToken], txt: &[char]) -> bool {
    let m = pat.len();
    let mut dp = vec![false; m + 1];
    let mut next = vec![false; m + 1];
    dp[0] = true;
    for pi in 0..m {
        if dp[pi] && matches!(pat[pi], WildToken::Star) {
            dp[pi + 1] = true;
        }
    }
    if dp[m] {
        return true;
    }
    for &ch in txt {
        next.fill(false);
        for pi in 0..m {
            if !dp[pi] {
                continue;
            }
            match pat[pi] {
                WildToken::Star => {
                    next[pi] = true;
                    next[pi + 1] = true;
                }
                WildToken::QMark => {
                    next[pi + 1] = true;
                }
                WildToken::Char(pc) if pc == ch => {
                    next[pi + 1] = true;
                }
                _ => {}
            }
        }
        for pi in 0..m {
            if next[pi] && matches!(pat[pi], WildToken::Star) {
                next[pi + 1] = true;
            }
        }
        if next[m] {
            return true;
        }
        std::mem::swap(&mut dp, &mut next);
    }
    false
}

enum Criterion {
    Cmp { op: CmpOp, rhs: FormulaScalar },
    Wild { tokens: Vec<WildToken> },
}

#[derive(Clone, Copy)]
enum CmpOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

fn compile_criterion(crit: &FormulaScalar) -> Criterion {
    match crit {
        FormulaScalar::Str(raw) => {
            let (op, rest) = if let Some(r) = raw.strip_prefix(">=") {
                (CmpOp::Ge, r)
            } else if let Some(r) = raw.strip_prefix("<=") {
                (CmpOp::Le, r)
            } else if let Some(r) = raw.strip_prefix("<>") {
                (CmpOp::Ne, r)
            } else if let Some(r) = raw.strip_prefix('>') {
                (CmpOp::Gt, r)
            } else if let Some(r) = raw.strip_prefix('<') {
                (CmpOp::Lt, r)
            } else if let Some(r) = raw.strip_prefix('=') {
                (CmpOp::Eq, r)
            } else {
                if raw.contains('*') || raw.contains('?') || raw.contains('~') {
                    return Criterion::Wild {
                        tokens: compile_wildcard(raw),
                    };
                }
                return Criterion::Cmp {
                    op: CmpOp::Eq,
                    rhs: FormulaScalar::Str(raw.clone()),
                };
            };
            let trimmed = rest.trim();
            let rhs = if trimmed.is_empty() {
                FormulaScalar::Empty
            } else if trimmed.eq_ignore_ascii_case("true") {
                FormulaScalar::Bool(true)
            } else if trimmed.eq_ignore_ascii_case("false") {
                FormulaScalar::Bool(false)
            } else if let Ok(n) = trimmed.parse::<f64>()
                && n.is_finite()
            {
                FormulaScalar::Number(n)
            } else {
                if matches!(op, CmpOp::Eq)
                    && (trimmed.contains('*') || trimmed.contains('?') || trimmed.contains('~'))
                {
                    return Criterion::Wild {
                        tokens: compile_wildcard(trimmed),
                    };
                }
                FormulaScalar::Str(trimmed.to_owned())
            };
            Criterion::Cmp { op, rhs }
        }
        other => Criterion::Cmp {
            op: CmpOp::Eq,
            rhs: other.clone(),
        },
    }
}

fn matches_criterion(cell: &FormulaScalar, crit: &Criterion) -> bool {
    match crit {
        Criterion::Wild { tokens } => match cell {
            FormulaScalar::Str(s) => match_wildcard_tokens(tokens, s),
            _ => false,
        },
        Criterion::Cmp { op, rhs } => {
            if matches!(cell, FormulaScalar::Error(_)) || matches!(rhs, FormulaScalar::Error(_)) {
                return matches!(op, CmpOp::Eq) && cell == rhs;
            }
            if matches!(cell, FormulaScalar::Empty) && matches!(rhs, FormulaScalar::Empty) {
                return matches!(op, CmpOp::Eq | CmpOp::Le | CmpOp::Ge);
            }
            if matches!(cell, FormulaScalar::Empty) {
                if matches!(op, CmpOp::Ne) {
                    return true;
                }
                return false;
            }
            let same_kind = std::mem::discriminant(cell) == std::mem::discriminant(rhs);
            if !same_kind {
                return matches!(op, CmpOp::Ne);
            }
            let Ok(c) = compare_scalars(cell, rhs) else {
                return false;
            };
            match op {
                CmpOp::Eq => c == 0,
                CmpOp::Ne => c != 0,
                CmpOp::Lt => c < 0,
                CmpOp::Le => c <= 0,
                CmpOp::Gt => c > 0,
                CmpOp::Ge => c >= 0,
            }
        }
    }
}

pub(super) fn clamp_range(host: &dyn EvalHost, r: ResolvedRange) -> ResolvedRange {
    if r.r1 < 1_000_000 && r.c1 < 16_000 {
        return r;
    }
    let mut max_r = r.r0 as isize;
    let mut max_c = r.c0 as isize;
    for s in r.sheet_start..=r.sheet_end {
        let (mr, mc) = host.get_used_bounds(s);
        if mr > max_r {
            max_r = mr;
        }
        if mc > max_c {
            max_c = mc;
        }
    }
    ResolvedRange {
        sheet_start: r.sheet_start,
        sheet_end: r.sheet_end,
        r0: r.r0,
        c0: r.c0,
        r1: if r.r1 >= 1_000_000 {
            r.r1.min(max_r.max(0) as usize)
        } else {
            r.r1
        },
        c1: if r.c1 >= 16_000 {
            r.c1.min(max_c.max(0) as usize)
        } else {
            r.c1
        },
    }
}

pub(super) fn for_each_scalar<F>(
    host: &mut dyn EvalHost,
    arg: &Ast,
    mut f: F,
) -> Result<(), FormulaError>
where
    F: FnMut(&FormulaScalar) -> Result<(), FormulaError>,
{
    if let Some(res) = host.resolve_ref(arg) {
        let rr = res?;
        let cr = clamp_range(host, rr);
        for s in cr.sheet_start..=cr.sheet_end {
            for r in cr.r0..=cr.r1 {
                for c in cr.c0..=cr.c1 {
                    let cell = host.get_cell_scalar(s, r, c);
                    f(&cell)?;
                }
            }
        }
        return Ok(());
    }
    match host.eval_expr(arg) {
        FormulaValue::Array(arr) => {
            for item in &arr.items {
                f(item)?;
            }
            Ok(())
        }
        FormulaValue::Scalar(s) => f(&s),
        FormulaValue::Lambda(_) => Err(FormulaError::Value),
    }
}

pub(super) fn for_each_arg_scalar_sparse<F>(
    host: &mut dyn EvalHost,
    arg: &Ast,
    mut f: F,
) -> Result<(), FormulaError>
where
    F: FnMut(&FormulaScalar, bool) -> Result<(), FormulaError>,
{
    if let Some(res) = host.resolve_ref(arg) {
        let rr = res?;
        let cr = clamp_range(host, rr);
        return host.for_each_range_non_empty(cr, &mut |cell| f(cell, true));
    }
    match host.eval_expr(arg) {
        FormulaValue::Array(arr) => {
            for item in &arr.items {
                if !matches!(item, FormulaScalar::Empty) {
                    f(item, true)?;
                }
            }
            Ok(())
        }
        FormulaValue::Scalar(s) => {
            if !matches!(s, FormulaScalar::Empty) {
                f(&s, false)?;
            }
            Ok(())
        }
        FormulaValue::Lambda(_) => Err(FormulaError::Value),
    }
}

pub(super) enum MatrixSrc {
    Range {
        sheet: usize,
        r0: usize,
        c0: usize,
        rows: usize,
        cols: usize,
    },
    Array(ArrayVal),
}

impl MatrixSrc {
    pub(super) fn rows(&self) -> usize {
        match self {
            Self::Range { rows, .. } => *rows,
            Self::Array(a) => a.rows,
        }
    }
    pub(super) fn cols(&self) -> usize {
        match self {
            Self::Range { cols, .. } => *cols,
            Self::Array(a) => a.cols,
        }
    }
    pub(super) fn get(&self, host: &dyn EvalHost, r: usize, c: usize) -> FormulaScalar {
        match self {
            Self::Range { sheet, r0, c0, .. } => host.get_cell_scalar(*sheet, r0 + r, c0 + c),
            Self::Array(a) => a
                .items
                .get(r * a.cols + c)
                .cloned()
                .unwrap_or(FormulaScalar::Empty),
        }
    }
}

pub(super) fn get_matrix(host: &mut dyn EvalHost, ast: &Ast) -> Result<MatrixSrc, FormulaError> {
    if let Some(res) = host.resolve_ref(ast) {
        let rr = res?;
        let cr = clamp_range(host, rr);
        return Ok(MatrixSrc::Range {
            sheet: cr.sheet_start,
            r0: cr.r0,
            c0: cr.c0,
            rows: cr.r1.saturating_sub(cr.r0) + 1,
            cols: cr.c1.saturating_sub(cr.c0) + 1,
        });
    }
    match host.eval_expr(ast) {
        FormulaValue::Array(a) => Ok(MatrixSrc::Array(a)),
        FormulaValue::Scalar(FormulaScalar::Error(e)) => Err(e),
        FormulaValue::Scalar(s) => Ok(MatrixSrc::Array(ArrayVal {
            rows: 1,
            cols: 1,
            items: vec![s],
        })),
        FormulaValue::Lambda(_) => Err(FormulaError::Value),
    }
}

#[inline]
pub(super) fn eval_num_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<f64, FormulaError> {
    if let Ast::Lit(FormulaScalar::Number(n)) = ast {
        return if n.is_finite() {
            Ok(*n)
        } else {
            Err(FormulaError::Num)
        };
    }
    let s = host.eval_expr(ast).into_scalar();
    coerce_to_number(&s)
}

pub(super) fn eval_num_arg_opt(
    host: &mut dyn EvalHost,
    args: &[Ast],
    idx: usize,
    def: f64,
) -> Result<f64, FormulaError> {
    if let Some(a) = args.get(idx)
        && !matches!(a, Ast::Lit(FormulaScalar::Empty))
    {
        return eval_num_arg(host, a);
    }
    Ok(def)
}

pub(super) fn eval_str_arg(host: &mut dyn EvalHost, ast: &Ast) -> Result<String, FormulaError> {
    let s = host.eval_expr(ast).into_scalar();
    coerce_to_string(&s)
}

pub(super) fn round_half_away(x: f64, digits: f64) -> f64 {
    let d = digits.trunc() as i32;
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    let ax = x.abs();
    let res = if d >= 0 {
        let f = 10.0_f64.powi(d.min(15));
        sign * (ax * f).round() / f
    } else {
        let f = 10.0_f64.powi((-d).min(15));
        sign * (ax / f).round() * f
    };
    if res == 0.0 { 0.0 } else { res }
}

fn round_up_digits(x: f64, digits: f64) -> f64 {
    let d = digits.trunc() as i32;
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    let ax = x.abs();
    let res = if d >= 0 {
        let f = 10.0_f64.powi(d.min(15));
        sign * (ax * f).ceil() / f
    } else {
        let f = 10.0_f64.powi((-d).min(15));
        sign * (ax / f).ceil() * f
    };
    if res == 0.0 { 0.0 } else { res }
}

fn round_down_digits(x: f64, digits: f64) -> f64 {
    let d = digits.trunc() as i32;
    let sign = if x < 0.0 { -1.0 } else { 1.0 };
    let ax = x.abs();
    let res = if d >= 0 {
        let f = 10.0_f64.powi(d.min(15));
        sign * (ax * f).floor() / f
    } else {
        let f = 10.0_f64.powi((-d).min(15));
        sign * (ax / f).floor() * f
    };
    if res == 0.0 { 0.0 } else { res }
}

// ---------- Date helpers matching TS ----------

pub(super) fn serial_to_ymd(serial: f64, date1904: bool) -> (i32, u8, u8) {
    let dp = serial_to_date_parts(serial, date1904);
    (dp.year, dp.month, dp.day)
}

pub(super) fn ymd_to_serial(
    year_in: i32,
    month_in: i32,
    day_in: i32,
    date1904: bool,
) -> Result<f64, FormulaError> {
    let mut y = year_in as i64;
    if (0..1900).contains(&y) {
        y += 1900;
    }
    let min_year = if date1904 { 1904 } else { 1900 };
    if y < min_year || y > 9999 {
        return Err(FormulaError::Num);
    }
    let total_months = y * 12 + ((month_in as i64) - 1);
    let ny_i64 = total_months.div_euclid(12);
    if ny_i64 < min_year - 10 || ny_i64 > 10_010 {
        return Err(FormulaError::Num);
    }
    let ny = ny_i64 as i32;
    let nm = (total_months.rem_euclid(12) + 1) as u8;
    let base_unix = days_from_civil(ny, nm, 1) + ((day_in as i64) - 1);
    let (ry, rm, rd) = civil_from_days(base_unix);
    if ry < (min_year as i32) || ry > 9999 {
        return Err(FormulaError::Num);
    }
    if !date1904 {
        if ry == 1900 && rm == 2 && rd == 29 {
            return Ok(60.0);
        }
        let s = if base_unix < days_from_civil(1900, 3, 1) {
            (base_unix - (-25_568)) as f64
        } else {
            (base_unix - (-25_569)) as f64
        };
        if s < 0.0 {
            return Err(FormulaError::Num);
        }
        Ok(s)
    } else {
        let s = (base_unix - (-24_107)) as f64;
        if s < 0.0 {
            return Err(FormulaError::Num);
        }
        Ok(s)
    }
}

pub(super) fn days_in_month(y: i32, m: u8) -> u8 {
    let next_unix = if m == 12 {
        days_from_civil(y + 1, 1, 1)
    } else {
        days_from_civil(y, m + 1, 1)
    };
    civil_from_days(next_unix - 1).2
}

fn parse_date_text(raw: &str, date1904: bool) -> Result<f64, FormulaError> {
    let s = raw.trim();
    if let Some((y, m, d)) = parse_iso_ymd(s) {
        return ymd_to_serial(y, m, d, date1904);
    }
    let parts: Vec<&str> = s.split('/').collect();
    if parts.len() == 3
        && let (Ok(m), Ok(d), Ok(y)) = (
            parts[0].parse::<i32>(),
            parts[1].parse::<i32>(),
            parts[2].parse::<i32>(),
        )
    {
        return ymd_to_serial(y, m, d, date1904);
    }
    Err(FormulaError::Value)
}

fn parse_iso_ymd(s: &str) -> Option<(i32, i32, i32)> {
    let date_part = s.split(['T', ' ']).next()?;
    let parts: Vec<&str> = date_part.split('-').collect();
    if parts.len() == 3 {
        let y = parts[0].parse::<i32>().ok()?;
        let m = parts[1].parse::<i32>().ok()?;
        let d = parts[2].parse::<i32>().ok()?;
        return Some((y, m, d));
    }
    None
}

fn is_weekend(serial: i64, date1904: bool) -> bool {
    let dp = serial_to_date_parts(serial as f64, date1904);
    let unix_days = days_from_civil(dp.year, dp.month, dp.day);
    // 1970-01-01 was Thursday (4 -> 0=Sun..6=Sat)
    let dow = (unix_days + 4).rem_euclid(7);
    dow == 0 || dow == 6
}

pub(super) fn parse_holiday_set(
    host: &mut dyn EvalHost,
    arg: Option<&Ast>,
) -> Result<HashSet<i64>, FormulaError> {
    let mut set = HashSet::new();
    let Some(a) = arg else {
        return Ok(set);
    };
    if matches!(a, Ast::Lit(FormulaScalar::Empty)) {
        return Ok(set);
    }
    for_each_arg_scalar_sparse(host, a, |v, _| {
        if let FormulaScalar::Error(e) = v {
            return Err(*e);
        }
        if matches!(v, FormulaScalar::Number(_)) {
            let n = coerce_to_number(v)?;
            set.insert(n.floor() as i64);
        }
        Ok(())
    })?;
    Ok(set)
}

// ---------- Financial helpers ----------

pub(super) fn pmt_calc(
    rate: f64,
    nper: f64,
    pv: f64,
    fv: f64,
    t: i32,
) -> Result<f64, FormulaError> {
    if nper == 0.0 {
        return Err(FormulaError::Num);
    }
    if rate == 0.0 {
        return Ok(-(pv + fv) / nper);
    }
    let pvif = (1.0 + rate).powf(nper);
    let pmt = (rate / (pvif - 1.0)) * -(pv * pvif + fv);
    Ok(if t == 1 { pmt / (1.0 + rate) } else { pmt })
}

// ---------- Main function dispatch ----------

pub fn evaluate_function(host: &mut dyn EvalHost, target: &FnTarget, args: &[Ast]) -> FormulaValue {
    let res = match target {
        FnTarget::Builtin { name, module } => match module {
            FnModule::Core => evaluate_function_inner(host, name, args),
            FnModule::Finance => super::fn_finance::eval_finance_fn(host, name, args)
                .unwrap_or(Err(FormulaError::Name)),
            FnModule::Date => {
                super::fn_dates::eval_date_fn(host, name, args).unwrap_or(Err(FormulaError::Name))
            }
            FnModule::Stats => {
                super::fn_stats::eval_stats_fn(host, name, args).unwrap_or(Err(FormulaError::Name))
            }
            FnModule::Math => {
                super::fn_math::eval_math_fn(host, name, args).unwrap_or(Err(FormulaError::Name))
            }
            FnModule::TextLookup => super::fn_text_lookup::eval_text_lookup_fn(host, name, args)
                .unwrap_or(Err(FormulaError::Name)),
            FnModule::Distributions => {
                super::fn_distributions::eval_distribution_fn(host, name, args)
            }
            FnModule::Engineering => super::fn_engineering::eval_engineering_fn(host, name, args),
            FnModule::Bonds => super::fn_bonds::eval_bonds_fn(host, name, args),
            FnModule::Extra => super::fn_extra::eval_extra_fn(host, name, args),
        },
        FnTarget::Dynamic(_) => Err(FormulaError::Name),
    };
    match res {
        Ok(v) => v,
        Err(e) => err_val(e),
    }
}

fn evaluate_function_inner(
    host: &mut dyn EvalHost,
    fn_name: &str,
    args: &[Ast],
) -> Result<FormulaValue, FormulaError> {
    match fn_name {
        // ===== LOGICAL =====
        "TRUE" => Ok(bool_val(true)),
        "FALSE" => Ok(bool_val(false)),
        "NA" => Err(FormulaError::Na),
        "NOT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let v = host.eval_expr(&args[0]).into_scalar();
            Ok(bool_val(!coerce_to_bool(&v)?))
        }
        "AND" | "OR" | "XOR" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let mut saw_bool = false;
            let mut trues = 0usize;
            let mut all_true = true;
            let mut any_true = false;
            for a in args {
                for_each_arg_scalar_sparse(host, a, |v, from_range| {
                    if let FormulaScalar::Error(e) = v {
                        return Err(*e);
                    }
                    match v {
                        FormulaScalar::Empty => {}
                        FormulaScalar::Str(_) => {
                            if !from_range {
                                let b = coerce_to_bool(v)?;
                                saw_bool = true;
                                if b {
                                    any_true = true;
                                    trues += 1;
                                } else {
                                    all_true = false;
                                }
                            }
                        }
                        FormulaScalar::Number(n) => {
                            saw_bool = true;
                            if *n != 0.0 {
                                any_true = true;
                                trues += 1;
                            } else {
                                all_true = false;
                            }
                        }
                        FormulaScalar::Bool(b) => {
                            saw_bool = true;
                            if *b {
                                any_true = true;
                                trues += 1;
                            } else {
                                all_true = false;
                            }
                        }
                        FormulaScalar::Error(_) => {}
                    }
                    Ok(())
                })?;
            }
            if !saw_bool {
                return Err(FormulaError::Value);
            }
            Ok(bool_val(match fn_name {
                "AND" => all_true,
                "OR" => any_true,
                _ => trues % 2 == 1,
            }))
        }
        "IF" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let cond = host.eval_expr(&args[0]).into_scalar();
            let b = coerce_to_bool(&cond)?;
            if b {
                Ok(host.eval_expr(&args[1]))
            } else if args.len() == 3 {
                Ok(host.eval_expr(&args[2]))
            } else {
                Ok(bool_val(false))
            }
        }
        "IFS" => {
            if args.len() < 2 || !args.len().is_multiple_of(2) {
                return Err(FormulaError::Value);
            }
            for pair in args.as_chunks::<2>().0 {
                let c = host.eval_expr(&pair[0]).into_scalar();
                if coerce_to_bool(&c)? {
                    return Ok(host.eval_expr(&pair[1]));
                }
            }
            Err(FormulaError::Na)
        }
        "SWITCH" => {
            if args.len() < 3 {
                return Err(FormulaError::Value);
            }
            let target = host.eval_expr(&args[0]).into_scalar();
            if let FormulaScalar::Error(e) = target {
                return Err(e);
            }
            let mut i = 1usize;
            while i + 1 < args.len() {
                let cand = host.eval_expr(&args[i]).into_scalar();
                if let FormulaScalar::Error(e) = cand {
                    return Err(e);
                }
                if compare_scalars(&target, &cand)? == 0
                    && std::mem::discriminant(&target) == std::mem::discriminant(&cand)
                {
                    return Ok(host.eval_expr(&args[i + 1]));
                }
                i += 2;
            }
            if args.len().is_multiple_of(2) {
                Ok(host.eval_expr(args.last().unwrap()))
            } else {
                Err(FormulaError::Na)
            }
        }
        "IFERROR" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let v = host.eval_expr(&args[0]);
            if matches!(v, FormulaValue::Scalar(FormulaScalar::Error(_))) {
                Ok(host.eval_expr(&args[1]))
            } else {
                Ok(v)
            }
        }
        "IFNA" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let v = host.eval_expr(&args[0]);
            if matches!(
                v,
                FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Na))
            ) {
                Ok(host.eval_expr(&args[1]))
            } else {
                Ok(v)
            }
        }

        // ===== MATH / STATS =====
        "SUM" | "SUMSQ" | "PRODUCT" | "AVERAGE" | "AVERAGEA" | "MIN" | "MINA" | "MAX" | "MAXA" => {
            let mut sum = 0.0f64;
            let mut sumsq = 0.0f64;
            let mut prod = 1.0f64;
            let mut count = 0usize;
            let mut min_v = f64::INFINITY;
            let mut max_v = f64::NEG_INFINITY;
            let inc_a = matches!(fn_name, "AVERAGEA" | "MINA" | "MAXA");
            for a in args {
                for_each_arg_scalar_sparse(host, a, |v, from_range| {
                    let n = if from_range {
                        match v {
                            FormulaScalar::Error(e) => return Err(*e),
                            FormulaScalar::Number(n) => *n,
                            FormulaScalar::Bool(b) if inc_a => {
                                if *b {
                                    1.0
                                } else {
                                    0.0
                                }
                            }
                            FormulaScalar::Str(_) if inc_a => 0.0,
                            _ => return Ok(()),
                        }
                    } else {
                        coerce_to_number(v)?
                    };
                    sum += n;
                    sumsq += n * n;
                    prod *= n;
                    count += 1;
                    if n < min_v {
                        min_v = n;
                    }
                    if n > max_v {
                        max_v = n;
                    }
                    Ok(())
                })?;
            }
            match fn_name {
                "SUM" => Ok(num_val(sum)),
                "SUMSQ" => Ok(num_val(sumsq)),
                "PRODUCT" => Ok(num_val(if count == 0 { 0.0 } else { prod })),
                "AVERAGE" | "AVERAGEA" => {
                    if count == 0 {
                        Err(FormulaError::Div0)
                    } else {
                        Ok(num_val(sum / (count as f64)))
                    }
                }
                "MIN" | "MINA" => Ok(num_val(if count == 0 { 0.0 } else { min_v })),
                _ => Ok(num_val(if count == 0 { 0.0 } else { max_v })),
            }
        }
        "COUNT" | "COUNTA" | "COUNTBLANK" => {
            if fn_name == "COUNTBLANK" {
                if args.len() != 1 {
                    return Err(FormulaError::Value);
                }
                let rr = host.resolve_ref(&args[0]).ok_or(FormulaError::Value)??;
                let cr = clamp_range(host, rr);
                let total = (cr.sheet_end.saturating_sub(cr.sheet_start) + 1)
                    * (cr.r1.saturating_sub(cr.r0) + 1)
                    * (cr.c1.saturating_sub(cr.c0) + 1);
                let mut non_blanks = 0usize;
                host.for_each_range_non_empty(cr, &mut |cell| {
                    if !matches!(cell, FormulaScalar::Str(st) if st.is_empty()) {
                        non_blanks += 1;
                    }
                    Ok(())
                })?;
                return Ok(num_val(total.saturating_sub(non_blanks) as f64));
            }
            let mut cnt = 0usize;
            for a in args {
                if let Some(res) = host.resolve_ref(a) {
                    let rr = res?;
                    let cr = clamp_range(host, rr);
                    if fn_name == "COUNTA" {
                        cnt += host.count_range_non_blank(cr);
                    } else {
                        host.for_each_range_non_empty(cr, &mut |cell| {
                            if matches!(cell, FormulaScalar::Number(_)) {
                                cnt += 1;
                            }
                            Ok(())
                        })?;
                    }
                } else {
                    match host.eval_expr(a) {
                        FormulaValue::Scalar(s) => match fn_name {
                            "COUNT" => {
                                if coerce_to_number(&s).is_ok() {
                                    cnt += 1;
                                }
                            }
                            _ => {
                                if !matches!(s, FormulaScalar::Empty) {
                                    cnt += 1;
                                }
                            }
                        },
                        FormulaValue::Array(arr) => {
                            for item in &arr.items {
                                match fn_name {
                                    "COUNT" => {
                                        if matches!(item, FormulaScalar::Number(_)) {
                                            cnt += 1;
                                        }
                                    }
                                    _ => {
                                        if !matches!(item, FormulaScalar::Empty) {
                                            cnt += 1;
                                        }
                                    }
                                }
                            }
                        }
                        FormulaValue::Lambda(_) => return Err(FormulaError::Value),
                    }
                }
            }
            Ok(num_val(cnt as f64))
        }
        "MEDIAN" | "LARGE" | "SMALL" => {
            if (fn_name == "LARGE" || fn_name == "SMALL") && args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let end_idx = if fn_name == "MEDIAN" {
                args.len()
            } else {
                args.len() - 1
            };
            let mut nums = Vec::new();
            for a in &args[..end_idx] {
                for_each_arg_scalar_sparse(host, a, |v, from_range| {
                    if let FormulaScalar::Error(e) = v {
                        return Err(*e);
                    }
                    if from_range {
                        if let FormulaScalar::Number(n) = v {
                            nums.push(*n);
                        }
                    } else {
                        nums.push(coerce_to_number(v)?);
                    }
                    Ok(())
                })?;
            }
            if fn_name != "MEDIAN" {
                let k = eval_num_arg(host, &args[1])?.trunc() as isize;
                if k < 1 || (k as usize) > nums.len() {
                    return Err(FormulaError::Num);
                }
                nums.sort_by(|a, b| a.total_cmp(b));
                let idx = if fn_name == "SMALL" {
                    (k - 1) as usize
                } else {
                    nums.len() - (k as usize)
                };
                return Ok(num_val(nums[idx]));
            }
            if nums.is_empty() {
                return Err(FormulaError::Num);
            }
            nums.sort_by(|a, b| a.total_cmp(b));
            let m = nums.len() / 2;
            Ok(num_val(if nums.len().is_multiple_of(2) {
                (nums[m - 1] + nums[m]) / 2.0
            } else {
                nums[m]
            }))
        }
        "SUMIF" | "COUNTIF" | "AVERAGEIF" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let cr_m = get_matrix(host, &args[0])?;
            let crit_s = host.eval_expr(&args[1]).into_scalar();
            let crit = compile_criterion(&crit_s);
            let tgt_m = if args.len() == 3 && fn_name != "COUNTIF" {
                Some(get_matrix(host, &args[2])?)
            } else {
                None
            };
            let mut sum = 0.0;
            let mut cnt = 0usize;
            if tgt_m.is_none()
                && !matches_criterion(&FormulaScalar::Empty, &crit)
                && let MatrixSrc::Range {
                    sheet,
                    r0,
                    c0,
                    rows,
                    cols,
                } = &cr_m
            {
                let cr = ResolvedRange {
                    sheet_start: *sheet,
                    sheet_end: *sheet,
                    r0: *r0,
                    c0: *c0,
                    r1: r0 + rows.saturating_sub(1),
                    c1: c0 + cols.saturating_sub(1),
                };
                host.for_each_range_non_empty(cr, &mut |cell| {
                    if matches_criterion(cell, &crit) {
                        if fn_name == "COUNTIF" {
                            cnt += 1;
                        } else if let FormulaScalar::Number(n) = cell {
                            sum += *n;
                            cnt += 1;
                        }
                    }
                    Ok(())
                })?;
            } else {
                for r in 0..cr_m.rows() {
                    for c in 0..cr_m.cols() {
                        let cell = cr_m.get(host, r, c);
                        if matches_criterion(&cell, &crit) {
                            if fn_name == "COUNTIF" {
                                cnt += 1;
                            } else {
                                let val = match &tgt_m {
                                    Some(tm) => tm.get(host, r, c),
                                    None => cell,
                                };
                                if let FormulaScalar::Number(n) = val {
                                    sum += n;
                                    cnt += 1;
                                }
                            }
                        }
                    }
                }
            }
            match fn_name {
                "COUNTIF" => Ok(num_val(cnt as f64)),
                "SUMIF" => Ok(num_val(sum)),
                _ => {
                    if cnt == 0 {
                        Err(FormulaError::Div0)
                    } else {
                        Ok(num_val(sum / (cnt as f64)))
                    }
                }
            }
        }
        "SUMIFS" | "AVERAGEIFS" | "MINIFS" | "MAXIFS" | "COUNTIFS" => {
            let is_count = fn_name == "COUNTIFS";
            if (is_count && (args.len() < 2 || !args.len().is_multiple_of(2)))
                || (!is_count && (args.len() < 3 || args.len().is_multiple_of(2)))
            {
                return Err(FormulaError::Value);
            }
            let target_m = get_matrix(host, &args[0])?;
            let start = usize::from(!is_count);
            let mut pair_mats = Vec::with_capacity((args.len() - start) / 2);
            for chunk in args[start..].as_chunks::<2>().0 {
                let m = get_matrix(host, &chunk[0])?;
                if m.rows() != target_m.rows() || m.cols() != target_m.cols() {
                    return Err(FormulaError::Value);
                }
                let cs = host.eval_expr(&chunk[1]).into_scalar();
                pair_mats.push((m, compile_criterion(&cs)));
            }
            let mut sum = 0.0;
            let mut cnt = 0usize;
            let mut best = if fn_name == "MINIFS" {
                f64::INFINITY
            } else {
                f64::NEG_INFINITY
            };
            for r in 0..target_m.rows() {
                for c in 0..target_m.cols() {
                    let mut ok = true;
                    for (m, crit) in &pair_mats {
                        if !matches_criterion(&m.get(host, r, c), crit) {
                            ok = false;
                            break;
                        }
                    }
                    if ok {
                        if is_count {
                            cnt += 1;
                        } else if let FormulaScalar::Number(n) = target_m.get(host, r, c) {
                            sum += n;
                            cnt += 1;
                            if fn_name == "MINIFS" && n < best {
                                best = n;
                            }
                            if fn_name == "MAXIFS" && n > best {
                                best = n;
                            }
                        }
                    }
                }
            }
            match fn_name {
                "COUNTIFS" => Ok(num_val(cnt as f64)),
                "SUMIFS" => Ok(num_val(sum)),
                "AVERAGEIFS" => {
                    if cnt == 0 {
                        Err(FormulaError::Div0)
                    } else {
                        Ok(num_val(sum / (cnt as f64)))
                    }
                }
                _ => Ok(num_val(if cnt == 0 { 0.0 } else { best })),
            }
        }
        "SUMPRODUCT" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let mut mats = Vec::with_capacity(args.len());
            let mut rows = 0usize;
            let mut cols = 0usize;
            for (idx, a) in args.iter().enumerate() {
                let m = get_matrix(host, a)?;
                if idx == 0 {
                    rows = m.rows();
                    cols = m.cols();
                } else if m.rows() != rows || m.cols() != cols {
                    return Err(FormulaError::Value);
                }
                mats.push(m);
            }
            let mut sum = 0.0;
            for r in 0..rows {
                for c in 0..cols {
                    let mut prod = 1.0;
                    for m in &mats {
                        match m.get(host, r, c) {
                            FormulaScalar::Error(e) => return Err(e),
                            FormulaScalar::Number(n) => prod *= n,
                            _ => prod *= 0.0,
                        }
                    }
                    sum += prod;
                }
            }
            Ok(num_val(sum))
        }
        "SUBTOTAL" => {
            if args.len() < 2 {
                return Err(FormulaError::Value);
            }
            let code = (eval_num_arg(host, &args[0])?.trunc() as i32) % 100;
            let rest = &args[1..];
            let sub_fn = match code {
                1 => "AVERAGE",
                2 => "COUNT",
                3 => "COUNTA",
                4 => "MAX",
                5 => "MIN",
                6 => "PRODUCT",
                9 => "SUM",
                _ => return Err(FormulaError::Value),
            };
            evaluate_function_inner(host, sub_fn, rest)
        }
        "ROUND" | "ROUNDUP" | "ROUNDDOWN" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let d = eval_num_arg(host, &args[1])?;
            Ok(num_val(match fn_name {
                "ROUND" => round_half_away(x, d),
                "ROUNDUP" => round_up_digits(x, d),
                _ => round_down_digits(x, d),
            }))
        }
        "MROUND" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let m = eval_num_arg(host, &args[1])?;
            if m == 0.0 {
                return Ok(num_val(0.0));
            }
            if (x > 0.0 && m < 0.0) || (x < 0.0 && m > 0.0) {
                return Err(FormulaError::Num);
            }
            Ok(num_val((x / m).round() * m))
        }
        "CEILING" | "CEILING.MATH" => {
            if args.is_empty() || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let sig = eval_num_arg_opt(host, args, 1, if x >= 0.0 { 1.0 } else { -1.0 })?;
            if x == 0.0 || sig == 0.0 {
                return Ok(num_val(0.0));
            }
            if fn_name == "CEILING" && x > 0.0 && sig < 0.0 {
                return Err(FormulaError::Num);
            }
            if fn_name == "CEILING" {
                return Ok(num_val((x / sig - 1e-12).ceil() * sig));
            }
            let s_abs = sig.abs();
            Ok(num_val((x / s_abs - 1e-12).ceil() * s_abs))
        }
        "FLOOR" | "FLOOR.MATH" => {
            if args.is_empty() || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let sig = eval_num_arg_opt(host, args, 1, if x >= 0.0 { 1.0 } else { -1.0 })?;
            if sig == 0.0 {
                return Err(FormulaError::Div0);
            }
            if x == 0.0 {
                return Ok(num_val(0.0));
            }
            if fn_name == "FLOOR" && x > 0.0 && sig < 0.0 {
                return Err(FormulaError::Num);
            }
            if fn_name == "FLOOR" {
                return Ok(num_val((x / sig + 1e-12).floor() * sig));
            }
            let s_abs = sig.abs();
            Ok(num_val((x / s_abs + 1e-12).floor() * s_abs))
        }
        "INT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(eval_num_arg(host, &args[0])?.floor()))
        }
        "TRUNC" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let d = eval_num_arg_opt(host, args, 1, 0.0)?;
            Ok(num_val(round_down_digits(x, d)))
        }
        "ABS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(eval_num_arg(host, &args[0])?.abs()))
        }
        "SIGN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            Ok(num_val(if x > 0.0 {
                1.0
            } else if x < 0.0 {
                -1.0
            } else {
                0.0
            }))
        }
        "MOD" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let n = eval_num_arg(host, &args[0])?;
            let d = eval_num_arg(host, &args[1])?;
            if d == 0.0 {
                return Err(FormulaError::Div0);
            }
            Ok(num_val(n - d * (n / d).floor()))
        }
        "POWER" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let base = eval_num_arg(host, &args[0])?;
            let exp = eval_num_arg(host, &args[1])?;
            if base == 0.0 && exp == 0.0 {
                return Err(FormulaError::Num);
            }
            if base == 0.0 && exp < 0.0 {
                return Err(FormulaError::Div0);
            }
            Ok(num_val(base.powf(exp)))
        }
        "SQRT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x < 0.0 {
                Err(FormulaError::Num)
            } else {
                Ok(num_val(x.sqrt()))
            }
        }
        "LN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x <= 0.0 {
                Err(FormulaError::Num)
            } else {
                Ok(num_val(x.ln()))
            }
        }
        "LOG10" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            if x <= 0.0 {
                Err(FormulaError::Num)
            } else {
                Ok(num_val(x.log10()))
            }
        }
        "LOG" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let base = eval_num_arg_opt(host, args, 1, 10.0)?;
            if x <= 0.0 || base <= 0.0 || base == 1.0 {
                Err(FormulaError::Num)
            } else {
                Ok(num_val(x.ln() / base.ln()))
            }
        }
        "EXP" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(eval_num_arg(host, &args[0])?.exp()))
        }
        "PI" => Ok(num_val(std::f64::consts::PI)),
        "SIN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(eval_num_arg(host, &args[0])?.sin()))
        }
        "COS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(eval_num_arg(host, &args[0])?.cos()))
        }
        "TAN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(eval_num_arg(host, &args[0])?.tan()))
        }
        "RADIANS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(
                eval_num_arg(host, &args[0])? * (std::f64::consts::PI / 180.0),
            ))
        }
        "DEGREES" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(num_val(
                eval_num_arg(host, &args[0])? * (180.0 / std::f64::consts::PI),
            ))
        }
        "FACT" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let x = eval_num_arg(host, &args[0])?;
            let n = x.trunc();
            if !n.is_finite() || n < 0.0 || n > 170.0 {
                return Err(FormulaError::Num);
            }
            let mut acc = 1.0f64;
            for k in 2..=(n as u64) {
                acc *= k as f64;
            }
            Ok(num_val(acc))
        }

        // ===== LOOKUP & REF =====
        "CHOOSE" => {
            if args.len() < 2 {
                return Err(FormulaError::Value);
            }
            let idx = eval_num_arg(host, &args[0])?.trunc() as isize;
            if idx < 1 || (idx as usize) >= args.len() {
                return Err(FormulaError::Value);
            }
            Ok(host.eval_expr(&args[idx as usize]))
        }
        "ROW" | "COLUMN" => {
            if args.is_empty() {
                return Ok(num_val(if fn_name == "ROW" {
                    (host.current_row() + 1) as f64
                } else {
                    (host.current_col() + 1) as f64
                }));
            }
            let r = host.resolve_ref(&args[0]).ok_or(FormulaError::Value)??;
            Ok(num_val(if fn_name == "ROW" {
                (r.r0 + 1) as f64
            } else {
                (r.c0 + 1) as f64
            }))
        }
        "ROWS" | "COLUMNS" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let m = get_matrix(host, &args[0])?;
            Ok(num_val(if fn_name == "ROWS" {
                m.rows() as f64
            } else {
                m.cols() as f64
            }))
        }
        "MATCH" | "XMATCH" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let needle = host.eval_expr(&args[0]).into_scalar();
            if let FormulaScalar::Error(e) = needle {
                return Err(e);
            }
            let def_mode = if fn_name == "XMATCH" { 0.0 } else { 1.0 };
            let m_mode = eval_num_arg_opt(host, args, 2, def_mode)?.trunc() as i32;
            let is_wild_mode = m_mode == 2
                || (fn_name == "MATCH"
                    && m_mode == 0
                    && matches!(&needle, FormulaScalar::Str(s) if s.contains('*') || s.contains('?') || s.contains('~')));

            if m_mode == 0
                && !is_wild_mode
                && let Some(res) = host.resolve_ref(&args[1])
            {
                let cr = clamp_range(host, res?);
                let rows = cr.r1 - cr.r0 + 1;
                let cols = cr.c1 - cr.c0 + 1;
                if rows != 1 && cols != 1 {
                    return Err(FormulaError::Na);
                }
                return match host.lookup_exact_cached(cr, rows == 1, &needle) {
                    Some(idx) => Ok(num_val((idx + 1) as f64)),
                    None => Err(FormulaError::Na),
                };
            }

            let m = get_matrix(host, &args[1])?;
            if m.rows() != 1 && m.cols() != 1 {
                return Err(FormulaError::Na);
            }
            let len = m.rows().max(m.cols());
            let get_at = |i: usize| {
                if m.rows() == 1 {
                    m.get(host, 0, i)
                } else {
                    m.get(host, i, 0)
                }
            };
            if m_mode == 0 || m_mode == 2 {
                let wild = match &needle {
                    FormulaScalar::Str(s)
                        if m_mode == 2 || s.contains('*') || s.contains('?') || s.contains('~') =>
                    {
                        Some(compile_wildcard(s))
                    }
                    _ => None,
                };
                for i in 0..len {
                    let cand = get_at(i);
                    if matches!(cand, FormulaScalar::Empty)
                        && !matches!(needle, FormulaScalar::Empty)
                    {
                        continue;
                    }
                    if let (Some(wt), FormulaScalar::Str(cs)) = (&wild, &cand) {
                        if match_wildcard_tokens(wt, cs) {
                            return Ok(num_val((i + 1) as f64));
                        }
                    } else if std::mem::discriminant(&cand) == std::mem::discriminant(&needle)
                        && compare_scalars(&needle, &cand)? == 0
                    {
                        return Ok(num_val((i + 1) as f64));
                    }
                }
                return Err(FormulaError::Na);
            }
            let mut best: Option<usize> = None;
            for i in 0..len {
                let cand = get_at(i);
                if matches!(cand, FormulaScalar::Empty)
                    || std::mem::discriminant(&cand) != std::mem::discriminant(&needle)
                {
                    continue;
                }
                let cmp = compare_scalars(&cand, &needle)?;
                if m_mode == 1 {
                    if cmp <= 0 {
                        best = Some(i);
                    } else {
                        break;
                    }
                } else if cmp >= 0 {
                    best = Some(i);
                } else {
                    break;
                }
            }
            match best {
                Some(idx) => Ok(num_val((idx + 1) as f64)),
                None => Err(FormulaError::Na),
            }
        }
        "INDEX" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let m = get_matrix(host, &args[0])?;
            let r_in = eval_num_arg(host, &args[1])?.trunc() as isize;
            let c_in = eval_num_arg_opt(host, args, 2, 0.0)?.trunc() as isize;
            if r_in < 0 || c_in < 0 {
                return Err(FormulaError::Value);
            }
            if r_in == 0 && c_in == 0 {
                let total = check_array_dims(m.rows(), m.cols())?;
                let mut items = Vec::with_capacity(total);
                for r in 0..m.rows() {
                    for c in 0..m.cols() {
                        items.push(m.get(host, r, c));
                    }
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: m.rows(),
                    cols: m.cols(),
                    items,
                }));
            }
            if r_in == 0 {
                let col_idx = (c_in - 1) as usize;
                if col_idx >= m.cols() {
                    return Err(FormulaError::Ref);
                }
                check_array_dims(m.rows(), 1)?;
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: m.rows(),
                    cols: 1,
                    items: (0..m.rows()).map(|r| m.get(host, r, col_idx)).collect(),
                }));
            }
            let row_idx = if m.rows() == 1 && args.len() == 2 {
                0
            } else {
                (r_in - 1) as usize
            };
            let col_idx = if m.rows() == 1 && args.len() == 2 {
                (r_in - 1) as usize
            } else if c_in == 0 {
                0
            } else {
                (c_in - 1) as usize
            };
            if row_idx >= m.rows() || col_idx >= m.cols() {
                return Err(FormulaError::Ref);
            }
            Ok(FormulaValue::Scalar(m.get(host, row_idx, col_idx)))
        }
        "VLOOKUP" | "HLOOKUP" => {
            if args.len() < 3 || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let is_h = fn_name == "HLOOKUP";
            let line_idx = eval_num_arg(host, &args[2])?.trunc() as isize;
            if line_idx < 1 {
                return Err(FormulaError::Value);
            }
            let l_idx = line_idx as usize;
            let approx = match args.get(3) {
                None | Some(Ast::Lit(FormulaScalar::Empty)) => true,
                Some(Ast::Lit(FormulaScalar::Bool(b))) => *b,
                Some(a) => {
                    let b = host.eval_expr(a).into_scalar();
                    coerce_to_bool(&b)?
                }
            };

            if !approx
                && let Ast::Cell {
                    sheet: None,
                    row: nr,
                    col: nc,
                } = &args[0]
                && let Some(res) = host.resolve_ref(&args[1])
            {
                let cr = clamp_range(host, res?);
                let rows = cr.r1 - cr.r0 + 1;
                let cols = cr.c1 - cr.c0 + 1;
                if l_idx > if is_h { rows } else { cols } {
                    return Err(FormulaError::Ref);
                }
                let lookup_cr = if is_h {
                    ResolvedRange {
                        sheet_start: cr.sheet_start,
                        sheet_end: cr.sheet_start,
                        r0: cr.r0,
                        c0: cr.c0,
                        r1: cr.r0,
                        c1: cr.c1,
                    }
                } else {
                    ResolvedRange {
                        sheet_start: cr.sheet_start,
                        sheet_end: cr.sheet_start,
                        r0: cr.r0,
                        c0: cr.c0,
                        r1: cr.r1,
                        c1: cr.c0,
                    }
                };
                let cur_s = host.current_sheet();
                if let Some(lookup_res) =
                    host.lookup_exact_cached_cell(lookup_cr, is_h, cur_s, *nr, *nc)
                {
                    let idx = lookup_res?.ok_or(FormulaError::Na)?;
                    return Ok(FormulaValue::Scalar(if is_h {
                        host.get_cell_scalar(cr.sheet_start, cr.r0 + l_idx - 1, cr.c0 + idx)
                    } else {
                        host.get_cell_scalar(cr.sheet_start, cr.r0 + idx, cr.c0 + l_idx - 1)
                    }));
                }
            }

            let needle = host.eval_expr(&args[0]).into_scalar();
            if let FormulaScalar::Error(e) = needle {
                return Err(e);
            }

            if !approx
                && !matches!(&needle, FormulaScalar::Str(s) if s.contains('*') || s.contains('?') || s.contains('~'))
                && let Some(res) = host.resolve_ref(&args[1])
            {
                let cr = clamp_range(host, res?);
                let rows = cr.r1 - cr.r0 + 1;
                let cols = cr.c1 - cr.c0 + 1;
                if l_idx > if is_h { rows } else { cols } {
                    return Err(FormulaError::Ref);
                }
                let found = if is_h {
                    host.lookup_exact_cached(
                        ResolvedRange {
                            sheet_start: cr.sheet_start,
                            sheet_end: cr.sheet_start,
                            r0: cr.r0,
                            c0: cr.c0,
                            r1: cr.r0,
                            c1: cr.c1,
                        },
                        true,
                        &needle,
                    )
                } else {
                    host.lookup_exact_cached(
                        ResolvedRange {
                            sheet_start: cr.sheet_start,
                            sheet_end: cr.sheet_start,
                            r0: cr.r0,
                            c0: cr.c0,
                            r1: cr.r1,
                            c1: cr.c0,
                        },
                        false,
                        &needle,
                    )
                };
                let idx = found.ok_or(FormulaError::Na)?;
                return Ok(FormulaValue::Scalar(if is_h {
                    host.get_cell_scalar(cr.sheet_start, cr.r0 + l_idx - 1, cr.c0 + idx)
                } else {
                    host.get_cell_scalar(cr.sheet_start, cr.r0 + idx, cr.c0 + l_idx - 1)
                }));
            }

            let m = get_matrix(host, &args[1])?;
            if l_idx > if is_h { m.rows() } else { m.cols() } {
                return Err(FormulaError::Ref);
            }
            let count = if is_h { m.cols() } else { m.rows() };
            let get_k = |k: usize| {
                if is_h {
                    m.get(host, 0, k)
                } else {
                    m.get(host, k, 0)
                }
            };
            let get_r = |k: usize| {
                if is_h {
                    m.get(host, l_idx - 1, k)
                } else {
                    m.get(host, k, l_idx - 1)
                }
            };
            if !approx {
                let wild = match &needle {
                    FormulaScalar::Str(s)
                        if s.contains('*') || s.contains('?') || s.contains('~') =>
                    {
                        Some(compile_wildcard(s))
                    }
                    _ => None,
                };
                for k in 0..count {
                    let cand = get_k(k);
                    if matches!(cand, FormulaScalar::Empty)
                        && !matches!(needle, FormulaScalar::Empty)
                    {
                        continue;
                    }
                    if let (Some(wt), FormulaScalar::Str(cs)) = (&wild, &cand) {
                        if match_wildcard_tokens(wt, cs) {
                            return Ok(FormulaValue::Scalar(get_r(k)));
                        }
                    } else if std::mem::discriminant(&cand) == std::mem::discriminant(&needle)
                        && compare_scalars(&needle, &cand)? == 0
                    {
                        return Ok(FormulaValue::Scalar(get_r(k)));
                    }
                }
                return Err(FormulaError::Na);
            }
            let mut best: Option<usize> = None;
            for k in 0..count {
                let cand = get_k(k);
                if matches!(cand, FormulaScalar::Empty)
                    || std::mem::discriminant(&cand) != std::mem::discriminant(&needle)
                {
                    continue;
                }
                if compare_scalars(&cand, &needle)? <= 0 {
                    best = Some(k);
                } else {
                    break;
                }
            }
            match best {
                Some(idx) => Ok(FormulaValue::Scalar(get_r(idx))),
                None => Err(FormulaError::Na),
            }
        }
        "XLOOKUP" => {
            if args.len() < 3 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let needle = host.eval_expr(&args[0]).into_scalar();
            if let FormulaScalar::Error(e) = needle {
                return Err(e);
            }
            let m_mode = eval_num_arg_opt(host, args, 4, 0.0)?.trunc() as i32;
            let s_mode = eval_num_arg_opt(host, args, 5, 1.0)?.trunc() as i32;
            if m_mode == 0
                && s_mode == 1
                && !matches!(&needle, FormulaScalar::Str(s) if s.contains('*') || s.contains('?') || s.contains('~'))
                && let (Some(Ok(lr)), Some(Ok(rr))) =
                    (host.resolve_ref(&args[1]), host.resolve_ref(&args[2]))
            {
                let l_cr = clamp_range(host, lr);
                let r_cr = clamp_range(host, rr);
                let l_rows = l_cr.r1 - l_cr.r0 + 1;
                let l_cols = l_cr.c1 - l_cr.c0 + 1;
                let r_rows = r_cr.r1 - r_cr.r0 + 1;
                let r_cols = r_cr.c1 - r_cr.c0 + 1;
                validate_xlookup_dims(l_rows, l_cols, r_rows, r_cols)?;
                if l_rows == 1 || l_cols == 1 {
                    if let Some(found) = host.lookup_exact_cached(l_cr, l_rows == 1, &needle) {
                        if l_rows == 1 {
                            if r_rows <= 1 {
                                return Ok(FormulaValue::Scalar(host.get_cell_scalar(
                                    r_cr.sheet_start,
                                    r_cr.r0,
                                    r_cr.c0 + found,
                                )));
                            }
                            let items = (0..r_rows)
                                .map(|rr| {
                                    host.get_cell_scalar(
                                        r_cr.sheet_start,
                                        r_cr.r0 + rr,
                                        r_cr.c0 + found,
                                    )
                                })
                                .collect();
                            return Ok(FormulaValue::Array(ArrayVal {
                                rows: r_rows,
                                cols: 1,
                                items,
                            }));
                        }
                        if r_cols <= 1 {
                            return Ok(FormulaValue::Scalar(host.get_cell_scalar(
                                r_cr.sheet_start,
                                r_cr.r0 + found,
                                r_cr.c0,
                            )));
                        }
                        let items = (0..r_cols)
                            .map(|cc| {
                                host.get_cell_scalar(
                                    r_cr.sheet_start,
                                    r_cr.r0 + found,
                                    r_cr.c0 + cc,
                                )
                            })
                            .collect();
                        return Ok(FormulaValue::Array(ArrayVal {
                            rows: 1,
                            cols: r_cols,
                            items,
                        }));
                    }
                    return if let Some(fb) = args.get(3) {
                        Ok(host.eval_expr(fb))
                    } else {
                        Err(FormulaError::Na)
                    };
                }
            }
            let l_mat = get_matrix(host, &args[1])?;
            let r_mat = get_matrix(host, &args[2])?;
            validate_xlookup_dims(l_mat.rows(), l_mat.cols(), r_mat.rows(), r_mat.cols())?;
            let len = l_mat.rows().max(l_mat.cols());
            let get_l = |i: usize| {
                if l_mat.rows() == 1 {
                    l_mat.get(host, 0, i)
                } else {
                    l_mat.get(host, i, 0)
                }
            };
            let get_r = |host: &dyn EvalHost, i: usize| -> FormulaValue {
                if l_mat.rows() == 1 {
                    if r_mat.rows() <= 1 {
                        return FormulaValue::Scalar(r_mat.get(host, 0, i));
                    }
                    return FormulaValue::Array(ArrayVal {
                        rows: r_mat.rows(),
                        cols: 1,
                        items: (0..r_mat.rows()).map(|rr| r_mat.get(host, rr, i)).collect(),
                    });
                }
                if r_mat.cols() <= 1 {
                    return FormulaValue::Scalar(r_mat.get(host, i, 0));
                }
                FormulaValue::Array(ArrayVal {
                    rows: 1,
                    cols: r_mat.cols(),
                    items: (0..r_mat.cols()).map(|cc| r_mat.get(host, i, cc)).collect(),
                })
            };
            let wild = if m_mode == 2 {
                if let FormulaScalar::Str(s) = &needle {
                    Some(compile_wildcard(s))
                } else {
                    None
                }
            } else {
                None
            };
            let mut matched: Option<usize> = None;
            if s_mode == -1 {
                for i in (0..len).rev() {
                    let cand = get_l(i);
                    if let (Some(wt), FormulaScalar::Str(cs)) = (&wild, &cand) {
                        if match_wildcard_tokens(wt, cs) {
                            matched = Some(i);
                            break;
                        }
                    } else if std::mem::discriminant(&cand) == std::mem::discriminant(&needle)
                        && compare_scalars(&cand, &needle)? == 0
                    {
                        matched = Some(i);
                        break;
                    }
                }
            } else {
                for i in 0..len {
                    let cand = get_l(i);
                    if let (Some(wt), FormulaScalar::Str(cs)) = (&wild, &cand) {
                        if match_wildcard_tokens(wt, cs) {
                            matched = Some(i);
                            break;
                        }
                    } else if std::mem::discriminant(&cand) == std::mem::discriminant(&needle)
                        && compare_scalars(&cand, &needle)? == 0
                    {
                        matched = Some(i);
                        break;
                    }
                }
            }
            if let Some(idx) = matched {
                return Ok(get_r(host, idx));
            }
            if let Some(fb) = args.get(3) {
                Ok(host.eval_expr(fb))
            } else {
                Err(FormulaError::Na)
            }
        }
        "OFFSET" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let base = host.resolve_ref(&args[0]).ok_or(FormulaError::Value)??;
            let row_off = eval_num_arg(host, &args[1])?.trunc() as isize;
            let col_off = eval_num_arg(host, &args[2])?.trunc() as isize;
            let h =
                eval_num_arg_opt(host, args, 3, (base.r1 - base.r0 + 1) as f64)?.trunc() as isize;
            let w =
                eval_num_arg_opt(host, args, 4, (base.c1 - base.c0 + 1) as f64)?.trunc() as isize;
            if h <= 0 || w <= 0 {
                return Err(FormulaError::Ref);
            }
            let r0 = (base.r0 as isize) + row_off;
            let c0 = (base.c0 as isize) + col_off;
            if r0 < 0
                || c0 < 0
                || ((r0 + h) as usize) > EXCEL_MAX_ROWS
                || ((c0 + w) as usize) > EXCEL_MAX_COLS
            {
                return Err(FormulaError::Ref);
            }
            let ur0 = r0 as usize;
            let uc0 = c0 as usize;
            let uh = h as usize;
            let uw = w as usize;
            if uh == 1 && uw == 1 {
                return Ok(FormulaValue::Scalar(host.get_cell_scalar(
                    base.sheet_start,
                    ur0,
                    uc0,
                )));
            }
            let total = check_array_dims(uh, uw)?;
            let mut items = Vec::with_capacity(total);
            for r in 0..uh {
                for c in 0..uw {
                    items.push(host.get_cell_scalar(base.sheet_start, ur0 + r, uc0 + c));
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: uh,
                cols: uw,
                items,
            }))
        }
        "INDIRECT" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(FormulaValue::Scalar(host.lookup_indirect(&s)))
        }
        "TRANSPOSE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let m = get_matrix(host, &args[0])?;
            let total = check_array_dims(m.rows(), m.cols())?;
            let mut items = vec![FormulaScalar::Empty; total];
            for r in 0..m.rows() {
                for c in 0..m.cols() {
                    items[c * m.rows() + r] = m.get(host, r, c);
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: m.cols(),
                cols: m.rows(),
                items,
            }))
        }

        // ===== TEXT =====
        "CONCAT" | "CONCATENATE" => {
            let mut out = String::new();
            let mut total_u16 = 0usize;
            for a in args {
                if fn_name == "CONCAT" {
                    for_each_arg_scalar_sparse(host, a, |v, _| {
                        let part = coerce_to_string(v)?;
                        total_u16 = total_u16.saturating_add(utf16_len(&part));
                        if total_u16 > MAX_EXCEL_STR_LEN {
                            return Err(FormulaError::Value);
                        }
                        out.push_str(&part);
                        Ok(())
                    })?;
                } else {
                    let s = host.eval_expr(a).into_scalar();
                    let part = coerce_to_string(&s)?;
                    total_u16 = total_u16.saturating_add(utf16_len(&part));
                    if total_u16 > MAX_EXCEL_STR_LEN {
                        return Err(FormulaError::Value);
                    }
                    out.push_str(&part);
                }
            }
            Ok(str_val(out))
        }
        "TEXTJOIN" => {
            if args.len() < 3 {
                return Err(FormulaError::Value);
            }
            let delim = eval_str_arg(host, &args[0])?;
            let delim_u16 = utf16_len(&delim);
            let ig_s = host.eval_expr(&args[1]).into_scalar();
            let ignore_empty = coerce_to_bool(&ig_s)?;
            let mut parts: Vec<String> = Vec::new();
            let mut total_u16 = 0usize;
            for a in &args[2..] {
                if ignore_empty {
                    for_each_arg_scalar_sparse(host, a, |v, _| {
                        let s = coerce_to_string(v)?;
                        if s.is_empty() {
                            return Ok(());
                        }
                        let sep = if parts.is_empty() { 0 } else { delim_u16 };
                        total_u16 = total_u16.saturating_add(sep + utf16_len(&s));
                        if total_u16 > MAX_EXCEL_STR_LEN {
                            return Err(FormulaError::Value);
                        }
                        parts.push(s);
                        Ok(())
                    })?;
                } else {
                    for_each_scalar(host, a, |v| {
                        let s = coerce_to_string(v)?;
                        let sep = if parts.is_empty() { 0 } else { delim_u16 };
                        total_u16 = total_u16.saturating_add(sep + utf16_len(&s));
                        if total_u16 > MAX_EXCEL_STR_LEN {
                            return Err(FormulaError::Value);
                        }
                        parts.push(s);
                        Ok(())
                    })?;
                }
            }
            Ok(str_val(parts.join(&delim)))
        }
        "LEFT" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let n = eval_num_arg_opt(host, args, 1, 1.0)?.trunc() as isize;
            if n < 0 {
                return Err(FormulaError::Value);
            }
            let u16s: Vec<u16> = s.encode_utf16().take(n as usize).collect();
            Ok(str_val(String::from_utf16_lossy(&u16s)))
        }
        "RIGHT" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let n = eval_num_arg_opt(host, args, 1, 1.0)?.trunc() as isize;
            if n < 0 {
                return Err(FormulaError::Value);
            }
            let u16s: Vec<u16> = s.encode_utf16().collect();
            let take = (n as usize).min(u16s.len());
            Ok(str_val(String::from_utf16_lossy(
                &u16s[u16s.len() - take..],
            )))
        }
        "MID" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let start = eval_num_arg(host, &args[1])?.trunc() as isize;
            let len = eval_num_arg(host, &args[2])?.trunc() as isize;
            if start < 1 || len < 0 {
                return Err(FormulaError::Value);
            }
            let st = (start - 1) as usize;
            let u16s: Vec<u16> = s.encode_utf16().skip(st).take(len as usize).collect();
            Ok(str_val(String::from_utf16_lossy(&u16s)))
        }
        "LEN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(num_val(s.encode_utf16().count() as f64))
        }
        "TRIM" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let out = s
                .split(' ')
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            Ok(str_val(out))
        }
        "UPPER" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(str_val(eval_str_arg(host, &args[0])?.to_uppercase()))
        }
        "LOWER" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(str_val(eval_str_arg(host, &args[0])?.to_lowercase()))
        }
        "PROPER" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let mut out = String::with_capacity(s.len());
            let mut start_word = true;
            for ch in s.chars() {
                if ch.is_alphabetic() {
                    if start_word {
                        for uc in ch.to_uppercase() {
                            out.push(uc);
                        }
                        start_word = false;
                    } else {
                        for lc in ch.to_lowercase() {
                            out.push(lc);
                        }
                    }
                } else {
                    out.push(ch);
                    start_word = true;
                }
            }
            Ok(str_val(out))
        }
        "FIND" | "SEARCH" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let needle = eval_str_arg(host, &args[0])?;
            let hay = eval_str_arg(host, &args[1])?;
            let start = eval_num_arg_opt(host, args, 2, 1.0)?.trunc() as isize;
            let hay_u16_len = utf16_len(&hay);
            if start < 1 || (start as usize) > hay_u16_len + 1 {
                return Err(FormulaError::Value);
            }
            let st0_u16 = (start - 1) as usize;
            if fn_name == "FIND" {
                let hay_u16: Vec<u16> = hay.encode_utf16().collect();
                let needle_u16: Vec<u16> = needle.encode_utf16().collect();
                if needle_u16.is_empty() {
                    return Ok(num_val(start as f64));
                }
                if let Some(pos) = hay_u16[st0_u16..]
                    .windows(needle_u16.len())
                    .position(|w| w == needle_u16.as_slice())
                {
                    Ok(num_val((st0_u16 + pos + 1) as f64))
                } else {
                    Err(FormulaError::Value)
                }
            } else {
                let mut u16_acc = 0usize;
                let mut char_offsets: Vec<usize> = Vec::with_capacity(hay.chars().count() + 1);
                let mut start_char = None;
                for ch in hay.chars() {
                    if start_char.is_none() && u16_acc >= st0_u16 {
                        start_char = Some(char_offsets.len());
                    }
                    char_offsets.push(u16_acc);
                    u16_acc += ch.len_utf16();
                }
                char_offsets.push(u16_acc);
                let st0_char = start_char.unwrap_or(char_offsets.len() - 1);
                if let Some(char_idx) = search_wildcard(&needle, &hay, st0_char) {
                    Ok(num_val((char_offsets[char_idx] + 1) as f64))
                } else {
                    Err(FormulaError::Value)
                }
            }
        }
        "SUBSTITUTE" => {
            if args.len() < 3 || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let text = eval_str_arg(host, &args[0])?;
            let old_s = eval_str_arg(host, &args[1])?;
            let new_s = eval_str_arg(host, &args[2])?;
            if old_s.is_empty() {
                return Ok(str_val(text));
            }
            if args.len() == 4 {
                let inst = eval_num_arg(host, &args[3])?.trunc() as isize;
                if inst < 1 {
                    return Err(FormulaError::Value);
                }
                let mut count = 0isize;
                let mut out = String::new();
                let mut rem = text.as_str();
                while let Some(pos) = rem.find(&old_s) {
                    count += 1;
                    out.push_str(&rem[..pos]);
                    if count == inst {
                        out.push_str(&new_s);
                        out.push_str(&rem[pos + old_s.len()..]);
                        return Ok(str_val(out));
                    }
                    out.push_str(&old_s);
                    rem = &rem[pos + old_s.len()..];
                }
                out.push_str(rem);
                Ok(str_val(out))
            } else {
                Ok(str_val(text.replace(&old_s, &new_s)))
            }
        }
        "REPLACE" => {
            if args.len() != 4 {
                return Err(FormulaError::Value);
            }
            let text = eval_str_arg(host, &args[0])?;
            let start = eval_num_arg(host, &args[1])?.trunc() as isize;
            let num_c = eval_num_arg(host, &args[2])?.trunc() as isize;
            let new_t = eval_str_arg(host, &args[3])?;
            if start < 1 || num_c < 0 {
                return Err(FormulaError::Value);
            }
            let chars: Vec<char> = text.chars().collect();
            let s0 = ((start - 1) as usize).min(chars.len());
            let e0 = (s0 + (num_c as usize)).min(chars.len());
            let mut out: String = chars[..s0].iter().collect();
            out.push_str(&new_t);
            out.extend(chars[e0..].iter());
            Ok(str_val(out))
        }
        "VALUE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let parse_one = |v: &FormulaScalar| -> FormulaScalar {
                if let FormulaScalar::Str(s) = v {
                    let clean = s.trim().replace([',', '$'], "");
                    if let Some(p) = clean.strip_suffix('%') {
                        return match p.trim().parse::<f64>() {
                            Ok(f) if f.is_finite() => FormulaScalar::Number(f / 100.0),
                            _ => FormulaScalar::Error(FormulaError::Value),
                        };
                    }
                    return match clean.parse::<f64>() {
                        Ok(f) if f.is_finite() => FormulaScalar::Number(f),
                        _ => FormulaScalar::Error(FormulaError::Value),
                    };
                }
                match coerce_to_number(v) {
                    Ok(n) if n.is_finite() => FormulaScalar::Number(if n == 0.0 { 0.0 } else { n }),
                    Ok(_) => FormulaScalar::Error(FormulaError::Num),
                    Err(e) => FormulaScalar::Error(e),
                }
            };
            match host.eval_expr(&args[0]) {
                FormulaValue::Array(arr) => {
                    let items = arr.items.iter().map(parse_one).collect();
                    Ok(FormulaValue::Array(ArrayVal {
                        rows: arr.rows,
                        cols: arr.cols,
                        items,
                    }))
                }
                FormulaValue::Scalar(v) => Ok(FormulaValue::Scalar(parse_one(&v))),
                FormulaValue::Lambda(_) => Err(FormulaError::Value),
            }
        }
        "TEXT" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let val = host.eval_expr(&args[0]).into_scalar();
            if let FormulaScalar::Error(e) = val {
                return Err(e);
            }
            let fmt = eval_str_arg(host, &args[1])?;
            if let FormulaScalar::Str(_) = val {
                return Ok(FormulaValue::Scalar(val));
            }
            let n = coerce_to_number(&val)?;
            let fl = fmt.to_ascii_lowercase();
            if fl == "yyyy-mm-dd" {
                let (y, m, d) = serial_to_ymd(n, host.date1904());
                return Ok(str_val(format!("{y:04}-{m:02}-{d:02}")));
            }
            let dec = fmt
                .split('.')
                .nth(1)
                .map(|p| p.chars().take_while(|c| *c == '0' || *c == '#').count())
                .unwrap_or(0);
            if fmt.ends_with('%') {
                return Ok(str_val(format!("{:.*}%", dec, n * 100.0)));
            }
            let raw_num = format!("{:.*}", dec, n);
            let body = if fmt.contains(',') {
                add_thousands_sep(&raw_num)
            } else {
                raw_num
            };
            Ok(str_val(if fmt.starts_with('$') {
                format!("${body}")
            } else {
                body
            }))
        }
        "EXACT" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let a = eval_str_arg(host, &args[0])?;
            let b = eval_str_arg(host, &args[1])?;
            Ok(bool_val(a == b))
        }
        "REPT" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let n = eval_num_arg(host, &args[1])?.trunc() as isize;
            if n < 0 {
                return Err(FormulaError::Value);
            }
            let rep = n as usize;
            if utf16_len(&s).saturating_mul(rep) > MAX_EXCEL_STR_LEN {
                return Err(FormulaError::Value);
            }
            Ok(str_val(s.repeat(rep)))
        }
        "CHAR" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let c = eval_num_arg(host, &args[0])?.trunc() as isize;
            if !(1..=255).contains(&c) {
                return Err(FormulaError::Value);
            }
            let ch = char::from_u32(c as u32).ok_or(FormulaError::Value)?;
            Ok(str_val(ch.to_string()))
        }
        "CODE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            let ch = s.chars().next().ok_or(FormulaError::Value)?;
            Ok(num_val((ch as u32) as f64))
        }
        "CLEAN" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(str_val(
                s.chars().filter(|&c| (c as u32) >= 32).collect::<String>(),
            ))
        }
        "T" => {
            let v = host.eval_expr(&args[0]).into_scalar();
            match v {
                FormulaScalar::Error(e) => Err(e),
                FormulaScalar::Str(s) => Ok(str_val(s)),
                _ => Ok(str_val("")),
            }
        }
        "N" => {
            let v = host.eval_expr(&args[0]).into_scalar();
            match v {
                FormulaScalar::Error(e) => Err(e),
                FormulaScalar::Number(n) => Ok(num_val(n)),
                FormulaScalar::Bool(b) => Ok(num_val(if b { 1.0 } else { 0.0 })),
                _ => Ok(num_val(0.0)),
            }
        }

        // ===== DATE & TIME =====
        "DATE" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let y = eval_num_arg(host, &args[0])?.trunc() as i32;
            let m = eval_num_arg(host, &args[1])?.trunc() as i32;
            let d = eval_num_arg(host, &args[2])?.trunc() as i32;
            Ok(num_val(ymd_to_serial(y, m, d, host.date1904())?))
        }
        "DATEVALUE" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_str_arg(host, &args[0])?;
            Ok(num_val(parse_date_text(&s, host.date1904())?.floor()))
        }
        "TIME" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let h = eval_num_arg(host, &args[0])?;
            let m = eval_num_arg(host, &args[1])?;
            let s = eval_num_arg(host, &args[2])?;
            let total = (h * 3600.0 + m * 60.0 + s) / 86_400.0;
            if total < 0.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(total - total.floor()))
        }
        "YEAR" | "MONTH" | "DAY" | "HOUR" | "MINUTE" | "SECOND" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            let s = eval_num_arg(host, &args[0])?;
            if s < 0.0 {
                return Err(FormulaError::Num);
            }
            let dp = serial_to_date_parts(s, host.date1904());
            Ok(num_val(match fn_name {
                "YEAR" => dp.year as f64,
                "MONTH" => dp.month as f64,
                "DAY" => dp.day as f64,
                "HOUR" => dp.hour as f64,
                "MINUTE" => dp.minute as f64,
                _ => dp.second as f64,
            }))
        }
        "WEEKDAY" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_num_arg(host, &args[0])?;
            let rt = eval_num_arg_opt(host, args, 1, 1.0)?.trunc() as i32;
            let dp = serial_to_date_parts(s, host.date1904());
            let sun0 = (days_from_civil(dp.year, dp.month, dp.day) + 4).rem_euclid(7) as i32;
            let res = match rt {
                1 => sun0 + 1,
                2 => ((sun0 + 6) % 7) + 1,
                3 => (sun0 + 6) % 7,
                _ => return Err(FormulaError::Num),
            };
            Ok(num_val(res as f64))
        }
        "EOMONTH" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_num_arg(host, &args[0])?;
            let m = eval_num_arg(host, &args[1])?.trunc() as i32;
            let (y, mo, _) = serial_to_ymd(s, host.date1904());
            let tot = y * 12 + (mo as i32 - 1) + m;
            let ty = tot.div_euclid(12);
            let tm = (tot.rem_euclid(12) + 1) as u8;
            let last_d = days_in_month(ty, tm) as i32;
            Ok(num_val(ymd_to_serial(
                ty,
                tm as i32,
                last_d,
                host.date1904(),
            )?))
        }
        "EDATE" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let s = eval_num_arg(host, &args[0])?;
            let m = eval_num_arg(host, &args[1])?.trunc() as i32;
            let (y, mo, d) = serial_to_ymd(s, host.date1904());
            let tot = y * 12 + (mo as i32 - 1) + m;
            let ty = tot.div_euclid(12);
            let tm = (tot.rem_euclid(12) + 1) as u8;
            let clamp_d = (d.min(days_in_month(ty, tm))) as i32;
            Ok(num_val(ymd_to_serial(
                ty,
                tm as i32,
                clamp_d,
                host.date1904(),
            )?))
        }
        "DAYS" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let end_d = eval_num_arg(host, &args[0])?.floor();
            let start_d = eval_num_arg(host, &args[1])?.floor();
            Ok(num_val(end_d - start_d))
        }
        "DATEDIF" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let start = eval_num_arg(host, &args[0])?;
            let end = eval_num_arg(host, &args[1])?;
            let unit = eval_str_arg(host, &args[2])?.to_ascii_uppercase();
            if start.floor() > end.floor() {
                return Err(FormulaError::Num);
            }
            if unit == "D" {
                return Ok(num_val(end.floor() - start.floor()));
            }
            let (sy, sm, sd) = serial_to_ymd(start, host.date1904());
            let (ey, em, ed) = serial_to_ymd(end, host.date1904());
            let mut years = ey - sy;
            let mut months = (em as i32) - (sm as i32);
            let mut days = (ed as i32) - (sd as i32);
            if days < 0 {
                months -= 1;
                let prev_month = if em == 1 { 12 } else { em - 1 };
                let prev_year = if em == 1 { ey - 1 } else { ey };
                days += days_in_month(prev_year, prev_month) as i32;
            }
            if months < 0 {
                years -= 1;
                months += 12;
            }
            match unit.as_str() {
                "Y" => Ok(num_val(years as f64)),
                "M" => Ok(num_val((years * 12 + months) as f64)),
                "YM" => Ok(num_val(months as f64)),
                "MD" => Ok(num_val(days as f64)),
                _ => Err(FormulaError::Num),
            }
        }
        "NETWORKDAYS" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let s0 = eval_num_arg(host, &args[0])?.floor() as i64;
            let s1 = eval_num_arg(host, &args[1])?.floor() as i64;
            let hols = parse_holiday_set(host, args.get(2))?;
            let (lo, hi, sign) = if s0 <= s1 { (s0, s1, 1) } else { (s1, s0, -1) };
            let mut count = 0i64;
            for d in lo..=hi {
                if !is_weekend(d, host.date1904()) && !hols.contains(&d) {
                    count += 1;
                }
            }
            Ok(num_val((count * sign) as f64))
        }
        "WORKDAY" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let mut cur = eval_num_arg(host, &args[0])?.floor() as i64;
            let days = eval_num_arg(host, &args[1])?.trunc() as i64;
            let hols = parse_holiday_set(host, args.get(2))?;
            let step = if days >= 0 { 1 } else { -1 };
            let mut rem = days.abs();
            while rem > 0 {
                cur += step;
                if !is_weekend(cur, host.date1904()) && !hols.contains(&cur) {
                    rem -= 1;
                }
            }
            Ok(num_val(cur as f64))
        }

        // ===== INFO =====
        "ISBLANK" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]).into_scalar(),
            FormulaScalar::Empty
        ))),
        "ISERROR" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]),
            FormulaValue::Scalar(FormulaScalar::Error(_))
        ))),
        "ISERR" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]),
            FormulaValue::Scalar(FormulaScalar::Error(e)) if e != FormulaError::Na
        ))),
        "ISNA" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]),
            FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Na))
        ))),
        "ISLOGICAL" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]).into_scalar(),
            FormulaScalar::Bool(_)
        ))),
        "ISNUMBER" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]).into_scalar(),
            FormulaScalar::Number(_)
        ))),
        "ISTEXT" => Ok(bool_val(matches!(
            host.eval_expr(&args[0]).into_scalar(),
            FormulaScalar::Str(_)
        ))),
        "ISNONTEXT" => Ok(bool_val(!matches!(
            host.eval_expr(&args[0]).into_scalar(),
            FormulaScalar::Str(_)
        ))),
        "TYPE" => match host.eval_expr(&args[0]) {
            FormulaValue::Array(_) => Ok(num_val(64.0)),
            FormulaValue::Lambda(_) => Ok(num_val(16.0)),
            FormulaValue::Scalar(FormulaScalar::Empty | FormulaScalar::Number(_)) => {
                Ok(num_val(1.0))
            }
            FormulaValue::Scalar(FormulaScalar::Str(_)) => Ok(num_val(2.0)),
            FormulaValue::Scalar(FormulaScalar::Bool(_)) => Ok(num_val(4.0)),
            FormulaValue::Scalar(FormulaScalar::Error(_)) => Ok(num_val(16.0)),
        },
        "ERROR.TYPE" => match host.eval_expr(&args[0]) {
            FormulaValue::Scalar(FormulaScalar::Error(e)) => {
                Ok(num_val(e.error_type_code() as f64))
            }
            _ => Err(FormulaError::Na),
        },

        // ===== FINANCIAL =====
        "PMT" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            let nper = eval_num_arg(host, &args[1])?;
            let pv = eval_num_arg(host, &args[2])?;
            let fv = eval_num_arg_opt(host, args, 3, 0.0)?;
            let t = i32::from(eval_num_arg_opt(host, args, 4, 0.0)? != 0.0);
            Ok(num_val(pmt_calc(rate, nper, pv, fv, t)?))
        }
        "PV" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            let nper = eval_num_arg(host, &args[1])?;
            let pmt = eval_num_arg(host, &args[2])?;
            let fv = eval_num_arg_opt(host, args, 3, 0.0)?;
            let t = f64::from(eval_num_arg_opt(host, args, 4, 0.0)? != 0.0);
            if rate == 0.0 {
                return Ok(num_val(-fv - pmt * nper));
            }
            let pvif = (1.0 + rate).powf(nper);
            Ok(num_val(
                -(pmt * (1.0 + rate * t) * ((pvif - 1.0) / rate) + fv) / pvif,
            ))
        }
        "FV" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            let nper = eval_num_arg(host, &args[1])?;
            let pmt = eval_num_arg(host, &args[2])?;
            let pv = eval_num_arg_opt(host, args, 3, 0.0)?;
            let t = f64::from(eval_num_arg_opt(host, args, 4, 0.0)? != 0.0);
            if rate == 0.0 {
                return Ok(num_val(-pv - pmt * nper));
            }
            let pvif = (1.0 + rate).powf(nper);
            Ok(num_val(
                -(pv * pvif + pmt * (1.0 + rate * t) * ((pvif - 1.0) / rate)),
            ))
        }
        "NPV" => {
            if args.len() < 2 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            if rate == -1.0 {
                return Err(FormulaError::Div0);
            }
            let mut cfs = Vec::new();
            for a in &args[1..] {
                for_each_scalar(host, a, |v| {
                    if let FormulaScalar::Error(e) = v {
                        return Err(*e);
                    }
                    if let FormulaScalar::Number(n) = v {
                        cfs.push(*n);
                    }
                    Ok(())
                })?;
            }
            let mut sum = 0.0;
            for (i, cf) in cfs.iter().enumerate() {
                sum += cf / (1.0 + rate).powi((i + 1) as i32);
            }
            Ok(num_val(sum))
        }
        "IRR" => {
            if args.is_empty() || args.len() > 2 {
                return Err(FormulaError::Value);
            }
            let mut cfs = Vec::new();
            for_each_scalar(host, &args[0], |v| {
                if let FormulaScalar::Error(e) = v {
                    return Err(*e);
                }
                if let FormulaScalar::Number(n) = v {
                    cfs.push(*n);
                }
                Ok(())
            })?;
            let mut rate = eval_num_arg_opt(host, args, 1, 0.1)?;
            for _ in 0..100 {
                let mut f = 0.0;
                let mut df = 0.0;
                for (t, cf) in cfs.iter().enumerate() {
                    let denom = (1.0 + rate).powi(t as i32);
                    if denom == 0.0 {
                        return Err(FormulaError::Num);
                    }
                    f += cf / denom;
                    if t > 0 {
                        df -= (t as f64) * cf / (denom * (1.0 + rate));
                    }
                }
                if f.abs() < 1e-10 {
                    return Ok(num_val(rate));
                }
                if df.abs() < 1e-14 {
                    break;
                }
                let next = rate - f / df;
                if !next.is_finite() || next <= -1.0 {
                    return Err(FormulaError::Num);
                }
                if (next - rate).abs() < 1e-10 {
                    return Ok(num_val(next));
                }
                rate = next;
            }
            Err(FormulaError::Num)
        }
        "RATE" => {
            if args.len() < 3 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let nper = eval_num_arg(host, &args[0])?;
            let pmt = eval_num_arg(host, &args[1])?;
            let pv = eval_num_arg(host, &args[2])?;
            let fv = eval_num_arg_opt(host, args, 3, 0.0)?;
            let tp = f64::from(eval_num_arg_opt(host, args, 4, 0.0)? != 0.0);
            let mut rate = eval_num_arg_opt(host, args, 5, 0.1)?;
            if nper <= 0.0 {
                return Err(FormulaError::Num);
            }
            for _ in 0..100 {
                let (y, dy) = if rate.abs() < 1e-8 {
                    (
                        pv * (1.0 + nper * rate) + pmt * (1.0 + rate * tp) * nper + fv,
                        pv * nper + pmt * (tp * nper + 0.5 * nper * (nper - 1.0)),
                    )
                } else {
                    let f = (1.0 + rate).powf(nper);
                    let df = nper * (1.0 + rate).powf(nper - 1.0);
                    let ann = (f - 1.0) / rate;
                    let d_ann = (df * rate - (f - 1.0)) / (rate * rate);
                    (
                        pv * f + pmt * (1.0 + rate * tp) * ann + fv,
                        pv * df + pmt * (tp * ann + (1.0 + rate * tp) * d_ann),
                    )
                };
                if y.abs() < 1e-12 {
                    return Ok(num_val(rate));
                }
                if dy.abs() < 1e-18 {
                    break;
                }
                let next = rate - y / dy;
                if !next.is_finite() {
                    return Err(FormulaError::Num);
                }
                if (next - rate).abs() < 1e-12 {
                    return Ok(num_val(next));
                }
                rate = next;
            }
            Err(FormulaError::Num)
        }
        "NPER" => {
            if args.len() < 3 || args.len() > 5 {
                return Err(FormulaError::Value);
            }
            let rate = eval_num_arg(host, &args[0])?;
            let pmt = eval_num_arg(host, &args[1])?;
            let pv = eval_num_arg(host, &args[2])?;
            let fv = eval_num_arg_opt(host, args, 3, 0.0)?;
            let tp = f64::from(eval_num_arg_opt(host, args, 4, 0.0)? != 0.0);
            if rate == 0.0 {
                return if pmt == 0.0 {
                    Err(FormulaError::Div0)
                } else {
                    Ok(num_val(-(pv + fv) / pmt))
                };
            }
            if 1.0 + rate <= 0.0 {
                return Err(FormulaError::Num);
            }
            let z = (pmt * (1.0 + rate * tp)) / rate;
            let num = z - fv;
            let den = pv + z;
            if den == 0.0 {
                return Err(FormulaError::Num);
            }
            let ratio = num / den;
            if ratio <= 0.0 {
                return Err(FormulaError::Num);
            }
            Ok(num_val(ratio.ln() / (1.0 + rate).ln()))
        }

        // ===== EXCEL 365 DYNAMIC ARRAYS & LAMBDA =====
        "LET" => {
            if args.len() < 3 || args.len().is_multiple_of(2) {
                return Err(FormulaError::Value);
            }
            host.push_scope();
            let mut res: Option<Result<FormulaValue, FormulaError>> = None;
            let mut i = 0usize;
            while i + 1 < args.len() {
                let Ast::Name { name, sheet: None } = &args[i] else {
                    res = Some(Err(FormulaError::Value));
                    break;
                };
                let val = host.eval_expr(&args[i + 1]);
                host.set_scope_var(name.clone(), val);
                i += 2;
            }
            let out = match res {
                Some(err) => err,
                None => Ok(host.eval_expr(args.last().unwrap())),
            };
            host.pop_scope();
            out
        }
        "LAMBDA" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let mut params = Vec::with_capacity(args.len() - 1);
            for a in &args[..args.len() - 1] {
                let Ast::Name { name, sheet: None } = a else {
                    return Err(FormulaError::Value);
                };
                params.push(name.clone());
            }
            Ok(FormulaValue::Lambda(Box::new(LambdaVal {
                params,
                body: Arc::new(args.last().unwrap().clone()),
                closure: host.capture_scope(),
                sheet: host.current_sheet(),
            })))
        }
        "ISOMITTED" => {
            if args.len() != 1 {
                return Err(FormulaError::Value);
            }
            Ok(bool_val(host.is_omitted_arg(&args[0])))
        }
        "MAP" => {
            if args.len() < 2 {
                return Err(FormulaError::Value);
            }
            let lam = resolve_callable(host, args.last().unwrap())?;
            let mut mats = Vec::with_capacity(args.len() - 1);
            let mut max_rows = 1usize;
            let mut max_cols = 1usize;
            for a in &args[..args.len() - 1] {
                let av = to_lambda_array_val(host, a)?;
                max_rows = max_rows.max(av.rows);
                max_cols = max_cols.max(av.cols);
                mats.push(av);
            }
            for m in &mats {
                if (m.rows != 1 && m.rows != max_rows) || (m.cols != 1 && m.cols != max_cols) {
                    return Err(FormulaError::Value);
                }
            }
            check_array_dims(max_rows, max_cols)?;
            let mut items = Vec::with_capacity(max_rows * max_cols);
            for r in 0..max_rows {
                for c in 0..max_cols {
                    let mut call_args = Vec::with_capacity(mats.len());
                    for m in &mats {
                        let mr = if m.rows == 1 { 0 } else { r };
                        let mc = if m.cols == 1 { 0 } else { c };
                        let sc = m
                            .items
                            .get(mr * m.cols + mc)
                            .cloned()
                            .unwrap_or(FormulaScalar::Empty);
                        call_args.push(FormulaValue::Scalar(sc));
                    }
                    items.push(invoke_callable(host, &lam, call_args).into_scalar());
                    if host.is_eval_timed_out() {
                        return Err(FormulaError::Calc);
                    }
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: max_rows,
                cols: max_cols,
                items,
            }))
        }
        "REDUCE" | "SCAN" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let has_init = args.len() == 3;
            let lam = resolve_callable(host, args.last().unwrap())?;
            let arr = to_lambda_array_val(host, if has_init { &args[1] } else { &args[0] })?;
            if fn_name == "REDUCE" {
                if !has_init {
                    if arr.items.is_empty() {
                        return Err(FormulaError::Calc);
                    }
                    let mut acc = FormulaValue::Scalar(arr.items[0].clone());
                    for item in arr.items.into_iter().skip(1) {
                        acc = invoke_callable(host, &lam, vec![acc, FormulaValue::Scalar(item)]);
                        if host.is_eval_timed_out() {
                            return Err(FormulaError::Calc);
                        }
                    }
                    return Ok(acc);
                }
                let mut acc = host.eval_expr(&args[0]);
                for item in arr.items {
                    acc = invoke_callable(host, &lam, vec![acc, FormulaValue::Scalar(item)]);
                    if host.is_eval_timed_out() {
                        return Err(FormulaError::Calc);
                    }
                }
                return Ok(acc);
            }
            let mut acc = if has_init {
                host.eval_expr(&args[0])
            } else {
                FormulaValue::Scalar(FormulaScalar::Empty)
            };
            let mut out = Vec::with_capacity(arr.items.len());
            for item in arr.items {
                acc = invoke_callable(host, &lam, vec![acc, FormulaValue::Scalar(item)]);
                if host.is_eval_timed_out() {
                    return Err(FormulaError::Calc);
                }
                out.push(acc.clone().into_scalar());
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: arr.rows,
                cols: arr.cols,
                items: out,
            }))
        }
        "BYROW" | "BYCOL" => {
            if args.len() != 2 {
                return Err(FormulaError::Value);
            }
            let arr = to_lambda_array_val(host, &args[0])?;
            let lam = resolve_callable(host, &args[1])?;
            if fn_name == "BYROW" {
                let mut out = Vec::with_capacity(arr.rows);
                for r in 0..arr.rows {
                    let row_slice = arr.items[r * arr.cols..(r + 1) * arr.cols].to_vec();
                    let res = invoke_callable(
                        host,
                        &lam,
                        vec![FormulaValue::Array(ArrayVal {
                            rows: 1,
                            cols: arr.cols,
                            items: row_slice,
                        })],
                    );
                    if host.is_eval_timed_out() {
                        return Err(FormulaError::Calc);
                    }
                    if let FormulaValue::Array(ref a) = res
                        && a.items.len() > 1
                    {
                        return Err(FormulaError::Calc);
                    }
                    out.push(res.into_scalar());
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: arr.rows,
                    cols: 1,
                    items: out,
                }));
            }
            let mut out = Vec::with_capacity(arr.cols);
            for c in 0..arr.cols {
                let mut col_slice = Vec::with_capacity(arr.rows);
                for r in 0..arr.rows {
                    col_slice.push(
                        arr.items
                            .get(r * arr.cols + c)
                            .cloned()
                            .unwrap_or(FormulaScalar::Empty),
                    );
                }
                let res = invoke_callable(
                    host,
                    &lam,
                    vec![FormulaValue::Array(ArrayVal {
                        rows: arr.rows,
                        cols: 1,
                        items: col_slice,
                    })],
                );
                if host.is_eval_timed_out() {
                    return Err(FormulaError::Calc);
                }
                if let FormulaValue::Array(ref a) = res
                    && a.items.len() > 1
                {
                    return Err(FormulaError::Calc);
                }
                out.push(res.into_scalar());
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: 1,
                cols: arr.cols,
                items: out,
            }))
        }
        "MAKEARRAY" => {
            if args.len() != 3 {
                return Err(FormulaError::Value);
            }
            let rows = eval_num_arg(host, &args[0])?.trunc() as isize;
            let cols = eval_num_arg(host, &args[1])?.trunc() as isize;
            if rows < 1
                || cols < 1
                || (rows as usize) > EXCEL_MAX_ROWS
                || (cols as usize) > EXCEL_MAX_COLS
            {
                return Err(FormulaError::Value);
            }
            let rows_u = rows as usize;
            let cols_u = cols as usize;
            let total = check_array_dims(rows_u, cols_u)?;
            let lam = resolve_callable(host, &args[2])?;
            let mut out = Vec::with_capacity(total);
            for r in 0..rows_u {
                for c in 0..cols_u {
                    let v = invoke_callable(
                        host,
                        &lam,
                        vec![
                            FormulaValue::Scalar(FormulaScalar::Number((r + 1) as f64)),
                            FormulaValue::Scalar(FormulaScalar::Number((c + 1) as f64)),
                        ],
                    );
                    if host.is_eval_timed_out() {
                        return Err(FormulaError::Calc);
                    }
                    out.push(v.into_scalar());
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: rows_u,
                cols: cols_u,
                items: out,
            }))
        }
        "SEQUENCE" => {
            if args.is_empty() || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let rows = eval_num_arg(host, &args[0])?.trunc() as isize;
            let cols = eval_num_arg_opt(host, args, 1, 1.0)?.trunc() as isize;
            let start = eval_num_arg_opt(host, args, 2, 1.0)?;
            let step = eval_num_arg_opt(host, args, 3, 1.0)?;
            if rows < 1 || cols < 1 {
                return Err(FormulaError::Calc);
            }
            let ru = rows as usize;
            let cu = cols as usize;
            if ru > EXCEL_MAX_ROWS || cu > EXCEL_MAX_COLS {
                return Err(FormulaError::Num);
            }
            let n = check_array_dims(ru, cu)?;
            let mut items = Vec::with_capacity(n);
            for i in 0..n {
                items.push(FormulaScalar::Number(start + (i as f64) * step));
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: ru,
                cols: cu,
                items,
            }))
        }
        "FILTER" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let inc = to_array_val(host, &args[1])?;
            if inc.cols == 1 && inc.rows == data.rows {
                let mut out = Vec::new();
                let mut matched = 0usize;
                for r in 0..data.rows {
                    let cond = inc.items.get(r).unwrap_or(&FormulaScalar::Empty);
                    if coerce_to_bool(cond)? {
                        matched += 1;
                        out.extend_from_slice(&data.items[r * data.cols..(r + 1) * data.cols]);
                    }
                }
                if matched == 0 {
                    return if let Some(fb) = args.get(2) {
                        Ok(host.eval_expr(fb))
                    } else {
                        Err(FormulaError::Calc)
                    };
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: matched,
                    cols: data.cols,
                    items: out,
                }));
            }
            if inc.rows == 1 && inc.cols == data.cols {
                let mut keep_cols = Vec::new();
                for c in 0..data.cols {
                    let cond = inc.items.get(c).unwrap_or(&FormulaScalar::Empty);
                    if coerce_to_bool(cond)? {
                        keep_cols.push(c);
                    }
                }
                if keep_cols.is_empty() {
                    return if let Some(fb) = args.get(2) {
                        Ok(host.eval_expr(fb))
                    } else {
                        Err(FormulaError::Calc)
                    };
                }
                let mut out = Vec::with_capacity(data.rows * keep_cols.len());
                for r in 0..data.rows {
                    for &c in &keep_cols {
                        out.push(data.items[r * data.cols + c].clone());
                    }
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: data.rows,
                    cols: keep_cols.len(),
                    items: out,
                }));
            }
            Err(FormulaError::Value)
        }
        "SORT" => {
            if args.is_empty() || args.len() > 4 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let sort_idx = eval_num_arg_opt(host, args, 1, 1.0)?.trunc() as isize;
            let sort_order = eval_num_arg_opt(host, args, 2, 1.0)?.trunc() as i32;
            let by_col = if let Some(a) = args.get(3)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                coerce_to_bool(&host.eval_expr(a).into_scalar())?
            } else {
                false
            };
            if sort_order != 1 && sort_order != -1 {
                return Err(FormulaError::Value);
            }
            let k_idx = sort_idx - 1;
            if !by_col {
                if k_idx < 0 || (k_idx as usize) >= data.cols {
                    return Err(FormulaError::Value);
                }
                let kc = k_idx as usize;
                let mut indices: Vec<usize> = (0..data.rows).collect();
                indices.sort_by(|&a, &b| {
                    compare_scalars_for_sort(
                        &data.items[a * data.cols + kc],
                        &data.items[b * data.cols + kc],
                        sort_order,
                    )
                });
                let mut out = Vec::with_capacity(data.rows * data.cols);
                for r in indices {
                    out.extend_from_slice(&data.items[r * data.cols..(r + 1) * data.cols]);
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: data.rows,
                    cols: data.cols,
                    items: out,
                }));
            }
            if k_idx < 0 || (k_idx as usize) >= data.rows {
                return Err(FormulaError::Value);
            }
            let kr = k_idx as usize;
            let mut indices: Vec<usize> = (0..data.cols).collect();
            indices.sort_by(|&a, &b| {
                compare_scalars_for_sort(
                    &data.items[kr * data.cols + a],
                    &data.items[kr * data.cols + b],
                    sort_order,
                )
            });
            let mut out = Vec::with_capacity(data.rows * data.cols);
            for r in 0..data.rows {
                for &c in &indices {
                    out.push(data.items[r * data.cols + c].clone());
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: data.rows,
                cols: data.cols,
                items: out,
            }))
        }
        "SORTBY" => {
            if args.len() < 2 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let mut specs: Vec<(ArrayVal, i32)> = Vec::new();
            let mut i = 1usize;
            while i < args.len() {
                let by_arr = to_array_val(host, &args[i])?;
                let ord = if i + 1 < args.len() {
                    let n = eval_num_arg(host, &args[i + 1])?.trunc() as i32;
                    if n != 1 && n != -1 {
                        return Err(FormulaError::Value);
                    }
                    i += 2;
                    n
                } else {
                    i += 1;
                    1
                };
                specs.push((by_arr, ord));
            }
            let first_by = &specs[0].0;
            let by_rows = (first_by.rows == data.rows && first_by.cols == 1)
                || (first_by.rows == data.rows && data.rows > 1);
            if by_rows {
                for (arr, _) in &specs {
                    if arr.rows != data.rows {
                        return Err(FormulaError::Value);
                    }
                }
                let mut indices: Vec<usize> = (0..data.rows).collect();
                indices.sort_by(|&a, &b| {
                    for (arr, ord) in &specs {
                        let cmp = compare_scalars_for_sort(
                            &arr.items[a * arr.cols],
                            &arr.items[b * arr.cols],
                            *ord,
                        );
                        if cmp != std::cmp::Ordering::Equal {
                            return cmp;
                        }
                    }
                    std::cmp::Ordering::Equal
                });
                let mut out = Vec::with_capacity(data.rows * data.cols);
                for r in indices {
                    out.extend_from_slice(&data.items[r * data.cols..(r + 1) * data.cols]);
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: data.rows,
                    cols: data.cols,
                    items: out,
                }));
            }
            for (arr, _) in &specs {
                if arr.cols != data.cols {
                    return Err(FormulaError::Value);
                }
            }
            let mut indices: Vec<usize> = (0..data.cols).collect();
            indices.sort_by(|&a, &b| {
                for (arr, ord) in &specs {
                    let cmp = compare_scalars_for_sort(&arr.items[a], &arr.items[b], *ord);
                    if cmp != std::cmp::Ordering::Equal {
                        return cmp;
                    }
                }
                std::cmp::Ordering::Equal
            });
            let mut out = Vec::with_capacity(data.rows * data.cols);
            for r in 0..data.rows {
                for &c in &indices {
                    out.push(data.items[r * data.cols + c].clone());
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: data.rows,
                cols: data.cols,
                items: out,
            }))
        }
        "UNIQUE" => {
            if args.is_empty() || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let by_col = if let Some(a) = args.get(1)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                coerce_to_bool(&host.eval_expr(a).into_scalar())?
            } else {
                false
            };
            let exactly_once = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                coerce_to_bool(&host.eval_expr(a).into_scalar())?
            } else {
                false
            };
            let outer_len = if by_col { data.cols } else { data.rows };
            let inner_len = if by_col { data.rows } else { data.cols };
            let mut counts: HashMap<String, usize> = HashMap::new();
            let mut order: Vec<(String, usize)> = Vec::new();
            for o in 0..outer_len {
                let mut key = String::new();
                for i in 0..inner_len {
                    let sc = if by_col {
                        &data.items[i * data.cols + o]
                    } else {
                        &data.items[o * data.cols + i]
                    };
                    push_unique_key(&mut key, sc);
                    if i + 1 < inner_len {
                        key.push('\u{0001}');
                    }
                }
                let entry = counts.entry(key.clone()).or_insert(0);
                if *entry == 0 {
                    order.push((key, o));
                }
                *entry += 1;
            }
            let kept: Vec<usize> = order
                .into_iter()
                .filter(|(k, _)| !exactly_once || counts.get(k) == Some(&1))
                .map(|(_, idx)| idx)
                .collect();
            if kept.is_empty() {
                return Err(FormulaError::Calc);
            }
            if !by_col {
                let mut out = Vec::with_capacity(kept.len() * data.cols);
                for r in &kept {
                    out.extend_from_slice(&data.items[r * data.cols..(r + 1) * data.cols]);
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: kept.len(),
                    cols: data.cols,
                    items: out,
                }));
            }
            let mut out = Vec::with_capacity(data.rows * kept.len());
            for r in 0..data.rows {
                for &c in &kept {
                    out.push(data.items[r * data.cols + c].clone());
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: data.rows,
                cols: kept.len(),
                items: out,
            }))
        }
        "TAKE" | "DROP" => {
            if args.len() < 2 || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let r_arg = if !matches!(args[1], Ast::Lit(FormulaScalar::Empty)) {
                Some(eval_num_arg(host, &args[1])?.trunc() as isize)
            } else {
                None
            };
            let c_arg = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                Some(eval_num_arg(host, a)?.trunc() as isize)
            } else {
                None
            };
            let is_take = fn_name == "TAKE";
            let (r0, r1) = slice_bounds(data.rows, r_arg, is_take);
            let (c0, c1) = slice_bounds(data.cols, c_arg, is_take);
            let out_rows = r1.saturating_sub(r0);
            let out_cols = c1.saturating_sub(c0);
            if out_rows == 0 || out_cols == 0 {
                return Err(FormulaError::Calc);
            }
            let mut out = Vec::with_capacity(out_rows * out_cols);
            for r in r0..r1 {
                for c in c0..c1 {
                    out.push(data.items[r * data.cols + c].clone());
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: out_rows,
                cols: out_cols,
                items: out,
            }))
        }
        "HSTACK" | "VSTACK" => {
            if args.is_empty() {
                return Err(FormulaError::Value);
            }
            let mut parts = Vec::with_capacity(args.len());
            for a in args {
                parts.push(to_array_val(host, a)?);
            }
            let na = FormulaScalar::Error(FormulaError::Na);
            if fn_name == "HSTACK" {
                let max_rows = parts.iter().map(|p| p.rows).max().unwrap_or(0);
                let total_cols = parts
                    .iter()
                    .try_fold(0usize, |acc, p| acc.checked_add(p.cols))
                    .ok_or(FormulaError::Num)?;
                let total = check_array_dims(max_rows, total_cols)?;
                let mut out = Vec::with_capacity(total);
                for r in 0..max_rows {
                    for p in &parts {
                        if r < p.rows {
                            out.extend_from_slice(&p.items[r * p.cols..(r + 1) * p.cols]);
                        } else {
                            out.resize(out.len() + p.cols, na.clone());
                        }
                    }
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: max_rows,
                    cols: total_cols,
                    items: out,
                }));
            }
            let total_rows = parts
                .iter()
                .try_fold(0usize, |acc, p| acc.checked_add(p.rows))
                .ok_or(FormulaError::Num)?;
            let max_cols = parts.iter().map(|p| p.cols).max().unwrap_or(0);
            let total = check_array_dims(total_rows, max_cols)?;
            let mut out = Vec::with_capacity(total);
            for p in &parts {
                for r in 0..p.rows {
                    out.extend_from_slice(&p.items[r * p.cols..(r + 1) * p.cols]);
                    if p.cols < max_cols {
                        out.resize(out.len() + (max_cols - p.cols), na.clone());
                    }
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: total_rows,
                cols: max_cols,
                items: out,
            }))
        }
        "CHOOSECOLS" | "CHOOSEROWS" => {
            if args.len() < 2 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let is_cols = fn_name == "CHOOSECOLS";
            let limit = if is_cols { data.cols } else { data.rows };
            let mut indices = Vec::with_capacity(args.len() - 1);
            for a in &args[1..] {
                let k = eval_num_arg(host, a)?.trunc() as isize;
                if k == 0 || k.unsigned_abs() > limit {
                    return Err(FormulaError::Value);
                }
                let idx = if k > 0 {
                    (k - 1) as usize
                } else {
                    (limit as isize + k) as usize
                };
                indices.push(idx);
            }
            if is_cols {
                let total = check_array_dims(data.rows, indices.len())?;
                let mut out = Vec::with_capacity(total);
                for r in 0..data.rows {
                    for &c in &indices {
                        out.push(data.items[r * data.cols + c].clone());
                    }
                }
                return Ok(FormulaValue::Array(ArrayVal {
                    rows: data.rows,
                    cols: indices.len(),
                    items: out,
                }));
            }
            let total = check_array_dims(indices.len(), data.cols)?;
            let mut out = Vec::with_capacity(total);
            for &r in &indices {
                out.extend_from_slice(&data.items[r * data.cols..(r + 1) * data.cols]);
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: indices.len(),
                cols: data.cols,
                items: out,
            }))
        }
        "TOCOL" | "TOROW" => {
            if args.is_empty() || args.len() > 3 {
                return Err(FormulaError::Value);
            }
            let data = to_array_val(host, &args[0])?;
            let ignore = eval_num_arg_opt(host, args, 1, 0.0)?.trunc() as i32;
            if !(0..=3).contains(&ignore) {
                return Err(FormulaError::Value);
            }
            let by_col = if let Some(a) = args.get(2)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                coerce_to_bool(&host.eval_expr(a).into_scalar())?
            } else {
                false
            };
            let mut out = Vec::with_capacity(data.items.len());
            if by_col {
                for c in 0..data.cols {
                    for r in 0..data.rows {
                        let sc = &data.items[r * data.cols + c];
                        if should_skip_tocol(sc, ignore) {
                            continue;
                        }
                        out.push(sc.clone());
                    }
                }
            } else {
                for sc in &data.items {
                    if should_skip_tocol(sc, ignore) {
                        continue;
                    }
                    out.push(sc.clone());
                }
            }
            if out.is_empty() {
                return Err(FormulaError::Calc);
            }
            let n = out.len();
            if fn_name == "TOCOL" {
                Ok(FormulaValue::Array(ArrayVal {
                    rows: n,
                    cols: 1,
                    items: out,
                }))
            } else {
                Ok(FormulaValue::Array(ArrayVal {
                    rows: 1,
                    cols: n,
                    items: out,
                }))
            }
        }
        "TEXTSPLIT" => {
            if args.len() < 2 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let text = coerce_to_string(&host.eval_expr(&args[0]).into_scalar())?;
            let col_delims = extract_delimiter_list(host, args.get(1))?;
            let row_delims = extract_delimiter_list(host, args.get(2))?;
            if col_delims.is_empty() && row_delims.is_empty() {
                return Err(FormulaError::Value);
            }
            let ignore_empty = if let Some(a) = args.get(3)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                coerce_to_bool(&host.eval_expr(a).into_scalar())?
            } else {
                false
            };
            let match_mode = eval_num_arg_opt(host, args, 4, 0.0)?.trunc() as i32;
            let case_insensitive = match_mode == 1;
            let pad_with = if let Some(a) = args.get(5)
                && !matches!(a, Ast::Lit(FormulaScalar::Empty))
            {
                host.eval_expr(a).into_scalar()
            } else {
                FormulaScalar::Error(FormulaError::Na)
            };

            let mut row_parts = if row_delims.is_empty() {
                vec![text]
            } else {
                split_by_delims(&text, &row_delims, case_insensitive)
            };
            if ignore_empty {
                row_parts.retain(|s| !s.is_empty());
            }
            let mut grid: Vec<Vec<String>> = Vec::with_capacity(row_parts.len());
            let mut max_cols = 0usize;
            for rp in row_parts {
                let mut cols = if col_delims.is_empty() {
                    vec![rp]
                } else {
                    split_by_delims(&rp, &col_delims, case_insensitive)
                };
                if ignore_empty {
                    cols.retain(|s| !s.is_empty());
                }
                max_cols = max_cols.max(cols.len());
                grid.push(cols);
            }
            if grid.is_empty() || max_cols == 0 {
                return Err(FormulaError::Calc);
            }
            let rows_n = grid.len();
            let total = check_array_dims(rows_n, max_cols)?;
            let mut items = Vec::with_capacity(total);
            for row in grid {
                for c in 0..max_cols {
                    if let Some(cell) = row.get(c) {
                        items.push(FormulaScalar::Str(cell.clone()));
                    } else {
                        items.push(pad_with.clone());
                    }
                }
            }
            Ok(FormulaValue::Array(ArrayVal {
                rows: rows_n,
                cols: max_cols,
                items,
            }))
        }
        "TEXTBEFORE" | "TEXTAFTER" => {
            if args.len() < 2 || args.len() > 6 {
                return Err(FormulaError::Value);
            }
            let text = coerce_to_string(&host.eval_expr(&args[0]).into_scalar())?;
            let delim = coerce_to_string(&host.eval_expr(&args[1]).into_scalar())?;
            let inst = eval_num_arg_opt(host, args, 2, 1.0)?.trunc() as isize;
            if inst == 0 {
                return Err(FormulaError::Value);
            }
            let match_mode = eval_num_arg_opt(host, args, 3, 0.0)?.trunc() as i32;
            let case_insensitive = match_mode == 1;
            let allow_end = eval_num_arg_opt(host, args, 4, 0.0)?.trunc() as i32 == 1;
            let is_before = fn_name == "TEXTBEFORE";
            if delim.is_empty() {
                let res = if is_before {
                    if inst > 0 { String::new() } else { text }
                } else if inst > 0 {
                    text
                } else {
                    String::new()
                };
                return Ok(str_val(res));
            }
            let positions = find_all_delim_char_ranges(&text, &delim, case_insensitive);
            let target_idx = if inst > 0 {
                inst - 1
            } else {
                (positions.len() as isize) + inst
            };
            if target_idx < 0 || (target_idx as usize) >= positions.len() {
                if allow_end {
                    let s = if inst > 0 {
                        if is_before { text } else { String::new() }
                    } else if is_before {
                        String::new()
                    } else {
                        text
                    };
                    return Ok(str_val(s));
                }
                return if let Some(fb) = args.get(5)
                    && !matches!(fb, Ast::Lit(FormulaScalar::Empty))
                {
                    Ok(host.eval_expr(fb))
                } else {
                    Err(FormulaError::Na)
                };
            }
            let (byte_start, byte_end) = positions[target_idx as usize];
            if is_before {
                Ok(str_val(&text[..byte_start]))
            } else {
                Ok(str_val(&text[byte_end..]))
            }
        }

        _ => Err(FormulaError::Name),
    }
}

fn validate_xlookup_dims(
    l_rows: usize,
    l_cols: usize,
    r_rows: usize,
    r_cols: usize,
) -> Result<(), FormulaError> {
    if l_rows != 1 && l_cols != 1 {
        return Err(FormulaError::Value);
    }
    if l_rows == 1 && l_cols > 1 && r_cols != l_cols {
        return Err(FormulaError::Value);
    }
    if l_rows > 1 && l_cols == 1 && r_rows != l_rows {
        return Err(FormulaError::Value);
    }
    if l_rows == 1 && l_cols == 1 && (r_rows != 1 || r_cols != 1) {
        return Err(FormulaError::Value);
    }
    Ok(())
}

fn to_array_val_inner(
    host: &mut dyn EvalHost,
    ast: &Ast,
    allow_scalar_err: bool,
) -> Result<ArrayVal, FormulaError> {
    if let Some(res) = host.resolve_ref(ast) {
        let rr = res?;
        let cr = clamp_range(host, rr);
        let rows = cr.r1.saturating_sub(cr.r0) + 1;
        let cols = cr.c1.saturating_sub(cr.c0) + 1;
        let total = check_array_dims(rows, cols)?;
        let mut items = Vec::with_capacity(total);
        for r in cr.r0..=cr.r1 {
            for c in cr.c0..=cr.c1 {
                items.push(host.get_cell_scalar(cr.sheet_start, r, c));
            }
        }
        return Ok(ArrayVal { rows, cols, items });
    }
    match host.eval_expr(ast) {
        FormulaValue::Array(a) => Ok(a),
        FormulaValue::Scalar(FormulaScalar::Error(e)) if !allow_scalar_err => Err(e),
        FormulaValue::Scalar(s) => Ok(ArrayVal {
            rows: 1,
            cols: 1,
            items: vec![s],
        }),
        FormulaValue::Lambda(_) => Err(FormulaError::Value),
    }
}

fn to_array_val(host: &mut dyn EvalHost, ast: &Ast) -> Result<ArrayVal, FormulaError> {
    to_array_val_inner(host, ast, false)
}

fn to_lambda_array_val(host: &mut dyn EvalHost, ast: &Ast) -> Result<ArrayVal, FormulaError> {
    to_array_val_inner(host, ast, true)
}

enum Callable {
    Lambda(Box<LambdaVal>),
    Eta(FnTarget),
}

fn resolve_callable(host: &mut dyn EvalHost, ast: &Ast) -> Result<Callable, FormulaError> {
    if let Ast::Name { sheet: None, name } = ast {
        match host.eval_expr(ast) {
            FormulaValue::Lambda(l) => return Ok(Callable::Lambda(l)),
            FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Name)) => {
                let target = resolve_fn_target(name);
                if matches!(target, FnTarget::Builtin { .. }) {
                    return Ok(Callable::Eta(target));
                }
                return Err(FormulaError::Name);
            }
            FormulaValue::Scalar(FormulaScalar::Error(e)) => return Err(e),
            _ => return Err(FormulaError::Value),
        }
    }
    match host.eval_expr(ast) {
        FormulaValue::Lambda(l) => Ok(Callable::Lambda(l)),
        FormulaValue::Scalar(FormulaScalar::Error(e)) => Err(e),
        _ => Err(FormulaError::Value),
    }
}

fn invoke_callable(
    host: &mut dyn EvalHost,
    callee: &Callable,
    args: Vec<FormulaValue>,
) -> FormulaValue {
    match callee {
        Callable::Lambda(lam) => host.invoke_lambda(lam, args),
        Callable::Eta(target) => {
            host.push_scope();
            let mut ast_args = Vec::with_capacity(args.len());
            for (idx, val) in args.into_iter().enumerate() {
                let param = format!("__ETA_{idx}");
                host.set_scope_var(param.clone(), val);
                ast_args.push(Ast::Name {
                    sheet: None,
                    name: param,
                });
            }
            let res = evaluate_function(host, target, &ast_args);
            host.pop_scope();
            res
        }
    }
}

fn compare_scalars_for_sort(
    a: &FormulaScalar,
    b: &FormulaScalar,
    order: i32,
) -> std::cmp::Ordering {
    let ae = matches!(a, FormulaScalar::Empty);
    let be = matches!(b, FormulaScalar::Empty);
    if ae && be {
        return std::cmp::Ordering::Equal;
    }
    if ae {
        return std::cmp::Ordering::Greater;
    }
    if be {
        return std::cmp::Ordering::Less;
    }
    let raw = match compare_scalars(a, b) {
        Ok(c) => c.cmp(&0),
        Err(_) => {
            if matches!(a, FormulaScalar::Error(_)) {
                if matches!(b, FormulaScalar::Error(_)) {
                    std::cmp::Ordering::Equal
                } else {
                    std::cmp::Ordering::Greater
                }
            } else {
                std::cmp::Ordering::Less
            }
        }
    };
    if order >= 0 { raw } else { raw.reverse() }
}

fn push_unique_key(buf: &mut String, s: &FormulaScalar) {
    match s {
        FormulaScalar::Empty => buf.push_str("E:"),
        FormulaScalar::Number(n) => {
            let clean = if *n == 0.0 { 0.0 } else { *n };
            buf.push_str(&format!("N:{clean}"));
        }
        FormulaScalar::Bool(b) => buf.push_str(if *b { "B:1" } else { "B:0" }),
        FormulaScalar::Str(txt) => {
            buf.push_str("S:");
            buf.push_str(&txt.to_lowercase());
        }
        FormulaScalar::Error(e) => {
            buf.push_str("X:");
            buf.push_str(e.as_str());
        }
    }
}

fn slice_bounds(dim_len: usize, count: Option<isize>, is_take: bool) -> (usize, usize) {
    let Some(k) = count else {
        return (0, dim_len);
    };
    let len_i = dim_len as isize;
    if is_take {
        if k == 0 {
            return (0, 0);
        }
        if k > 0 {
            return (0, (k.min(len_i)) as usize);
        }
        return ((len_i + k).max(0) as usize, dim_len);
    }
    if k == 0 {
        return (0, dim_len);
    }
    if k > 0 {
        return ((k.min(len_i)) as usize, dim_len);
    }
    (0, (len_i + k).max(0) as usize)
}

fn should_skip_tocol(sc: &FormulaScalar, ignore: i32) -> bool {
    ((ignore == 1 || ignore == 3) && matches!(sc, FormulaScalar::Empty))
        || ((ignore == 2 || ignore == 3) && matches!(sc, FormulaScalar::Error(_)))
}

fn extract_delimiter_list(
    host: &mut dyn EvalHost,
    ast: Option<&Ast>,
) -> Result<Vec<String>, FormulaError> {
    let Some(a) = ast else {
        return Ok(Vec::new());
    };
    if matches!(a, Ast::Lit(FormulaScalar::Empty)) {
        return Ok(Vec::new());
    }
    let av = to_array_val(host, a)?;
    let mut out = Vec::new();
    for item in &av.items {
        if matches!(item, FormulaScalar::Empty) {
            continue;
        }
        let s = coerce_to_string(item)?;
        if !s.is_empty() {
            out.push(s);
        }
    }
    Ok(out)
}

fn starts_with_chars(
    text_chars: &[(usize, char)],
    pos: usize,
    delim: &[char],
    case_insensitive: bool,
) -> Option<(usize, usize)> {
    if pos + delim.len() > text_chars.len() {
        return None;
    }
    for (k, &dc) in delim.iter().enumerate() {
        let tc = text_chars[pos + k].1;
        if case_insensitive {
            if !tc.to_lowercase().eq(dc.to_lowercase()) {
                return None;
            }
        } else if tc != dc {
            return None;
        }
    }
    let byte_start = text_chars[pos].0;
    let byte_end = if pos + delim.len() < text_chars.len() {
        text_chars[pos + delim.len()].0
    } else {
        usize::MAX
    };
    Some((byte_start, byte_end))
}

fn find_all_delim_char_ranges(
    text: &str,
    delim: &str,
    case_insensitive: bool,
) -> Vec<(usize, usize)> {
    let tchars: Vec<(usize, char)> = text.char_indices().collect();
    let dchars: Vec<char> = delim.chars().collect();
    let mut out = Vec::new();
    let mut pos = 0usize;
    while pos + dchars.len() <= tchars.len() {
        if let Some((bs, be_raw)) = starts_with_chars(&tchars, pos, &dchars, case_insensitive) {
            let be = if be_raw == usize::MAX {
                text.len()
            } else {
                be_raw
            };
            out.push((bs, be));
            pos += dchars.len();
        } else {
            pos += 1;
        }
    }
    out
}

fn split_by_delims(text: &str, delims: &[String], case_insensitive: bool) -> Vec<String> {
    if delims.is_empty() {
        return vec![text.to_owned()];
    }
    let tchars: Vec<(usize, char)> = text.char_indices().collect();
    let dlist: Vec<Vec<char>> = delims.iter().map(|d| d.chars().collect()).collect();
    let mut out = Vec::new();
    let mut start_byte = 0usize;
    let mut pos = 0usize;
    while pos <= tchars.len() {
        let mut best: Option<(usize, usize, usize)> = None;
        for dc in &dlist {
            if !dc.is_empty()
                && let Some((bs, be_raw)) = starts_with_chars(&tchars, pos, dc, case_insensitive)
                && best.is_none_or(|(_, _, bl)| dc.len() > bl)
            {
                let be = if be_raw == usize::MAX {
                    text.len()
                } else {
                    be_raw
                };
                best = Some((bs, be, dc.len()));
            }
        }
        if let Some((bs, be, clen)) = best {
            out.push(text[start_byte..bs].to_owned());
            start_byte = be;
            pos += clen;
        } else {
            pos += 1;
        }
    }
    out.push(text[start_byte..].to_owned());
    out
}

fn add_thousands_sep(raw: &str) -> String {
    let (neg, unsigned) = match raw.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, raw),
    };
    let (int_part, frac_part) = match unsigned.split_once('.') {
        Some((a, b)) => (a, Some(b)),
        None => (unsigned, None),
    };
    let bytes = int_part.as_bytes();
    let mut out = String::with_capacity(raw.len() + 4);
    if neg {
        out.push('-');
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if idx > 0 && (bytes.len() - idx).is_multiple_of(3) {
            out.push(',');
        }
        out.push(b as char);
    }
    if let Some(f) = frac_part {
        out.push('.');
        out.push_str(f);
    }
    out
}
