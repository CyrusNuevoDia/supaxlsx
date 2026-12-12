import { BONDS_FN_NAMES, evalBondsFn } from "./fn-bonds";
import { evalDateFunction } from "./fn-dates";
import { DISTRIBUTION_FN_NAMES, evalDistributionFn } from "./fn-distributions";
import { ENGINEERING_FN_NAMES, evalEngineeringFn } from "./fn-engineering";
import { EXTRA_FN_NAMES, evalExtraFn } from "./fn-extra";
import { evalFinanceFunction } from "./fn-finance";
import { evalMathFunction } from "./fn-math";
import { evalStatsFunction } from "./fn-stats";
import { evalTextLookupFunction } from "./fn-text-lookup";
import { evalRegexFunction } from "./regex";
import {
  EMPTY_VAL,
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  FALSE_VAL,
  MAX_ARRAY_CELLS,
  MAX_EXCEL_STR_LEN,
  TRUE_VAL,
  arrVal,
  boolVal,
  errVal,
  numVal,
  strVal,
} from "./types";
import type {
  ArrayVal,
  ErrorVal,
  FormulaAST,
  FormulaErrorCode,
  FormulaScalar,
  FormulaValue,
  LambdaVal,
  ResolvedRange,
} from "./types";

export type LookupKey = string | number | boolean | symbol;

const EMPTY_LOOKUP_KEY = Symbol("empty");

export interface EvalContext {
  currentSheet: number;
  currentRow: number;
  currentCol: number;
  readonly date1904: boolean;
  evalExpr: (ast: FormulaAST) => FormulaValue;
  resolveRef: (ast: FormulaAST) => ResolvedRange | ErrorVal | null;
  getCellScalar: (sheet: number, row: number, col: number) => FormulaScalar;
  getUsedBounds: (sheet: number) => { maxRow: number; maxCol: number };
  getSheetName: (sheet: number) => string;
  getSheetIndex: (name: string) => number;
  getSheetCount: () => number;
  getCellFormula: (sheet: number, row: number, col: number) => string | null;
  pushScope: (scope: Map<string, FormulaValue>) => void;
  popScope: () => void;
  captureScope: () => Map<string, FormulaValue>;
  invokeLambda: (lambda: LambdaVal, args: ReadonlyArray<FormulaValue>) => FormulaValue;
  isOmittedArg: (ast: FormulaAST) => boolean;
  getExactLookupIndex: (
    sheet: number,
    r0: number,
    c0: number,
    r1: number,
    c1: number,
    isRowMajor: boolean,
  ) => Map<LookupKey, number>;
  forEachRangeScalar: (
    sheet: number,
    r0: number,
    c0: number,
    r1: number,
    c1: number,
    visitor: (val: FormulaScalar, row: number, col: number) => ErrorVal | false | void,
  ) => ErrorVal | null;
  trimRangeBounds: (
    ref: ResolvedRange,
    trimRows: number,
    trimCols: number,
  ) => ResolvedRange | ErrorVal;
  isEvalTimedOut?: () => boolean;
}

export function asScalar(v: FormulaValue): FormulaScalar {
  if (v.kind === "array") {
    return v.items[0] ?? EMPTY_VAL;
  }
  if (v.kind === "lambda") {
    return errVal("#CALC!");
  }
  return v;
}

export function coerceToNumber(v: FormulaScalar): number | ErrorVal {
  switch (v.kind) {
    case "empty":
      return 0;
    case "number":
      return Number.isFinite(v.value) ? v.value : errVal("#NUM!");
    case "bool":
      return v.value ? 1 : 0;
    case "error":
      return v;
    case "string": {
      const s = v.value.trim();
      if (s.length === 0) {return errVal("#VALUE!");}
      const n = Number(s);
      if (Number.isFinite(n)) {return n;}
      if (s.endsWith("%")) {
        const p = Number(s.slice(0, -1).trim());
        if (Number.isFinite(p)) {return p / 100;}
      }
      return errVal("#VALUE!");
    }
  }
}

export function coerceToBool(v: FormulaScalar): boolean | ErrorVal {
  switch (v.kind) {
    case "empty":
      return false;
    case "bool":
      return v.value;
    case "number":
      return v.value !== 0;
    case "error":
      return v;
    case "string": {
      const up = v.value.trim().toUpperCase();
      if (up === "TRUE") {return true;}
      if (up === "FALSE") {return false;}
      return errVal("#VALUE!");
    }
  }
}

export function coerceToString(v: FormulaScalar): string | ErrorVal {
  switch (v.kind) {
    case "empty":
      return "";
    case "string":
      return v.value;
    case "bool":
      return v.value ? "TRUE" : "FALSE";
    case "error":
      return v;
    case "number": {
      if (Object.is(v.value, -0)) {return "0";}
      return String(v.value);
    }
  }
}

function scalarTypeRank(x: FormulaScalar): number {
  return x.kind === "number" ? 1 : x.kind === "string" ? 2 : 3;
}

export function compareScalars(a: FormulaScalar, b: FormulaScalar): number | ErrorVal {
  if (a.kind === "error") {return a;}
  if (b.kind === "error") {return b;}

  // Empty matches the other operand's zero/empty value in Excel comparisons
  let la = a;
  let rb = b;
  if (la.kind === "empty" && rb.kind === "empty") {return 0;}
  if (la.kind === "empty") {
    la =
      rb.kind === "number"
        ? numVal(0)
        : rb.kind === "string"
          ? strVal("")
          : FALSE_VAL;
  } else if (rb.kind === "empty") {
    rb =
      la.kind === "number"
        ? numVal(0)
        : la.kind === "string"
          ? strVal("")
          : FALSE_VAL;
  }

  const ra = scalarTypeRank(la);
  const rbRank = scalarTypeRank(rb);
  if (ra !== rbRank) {return ra - rbRank;}

  if (la.kind === "number" && rb.kind === "number") {
    if (Math.abs(la.value - rb.value) === 0) {return 0;}
    return la.value < rb.value ? -1 : 1;
  }
  if (la.kind === "string" && rb.kind === "string") {
    const ls = la.value.toLowerCase();
    const rs = rb.value.toLowerCase();
    return ls < rs ? -1 : ls > rs ? 1 : 0;
  }
  if (la.kind === "bool" && rb.kind === "bool") {
    if (la.value === rb.value) {return 0;}
    return la.value ? 1 : -1;
  }
  return 0;
}

export function scalarKeyForLookup(v: FormulaScalar): LookupKey | null {
  switch (v.kind) {
    case "empty":
      return EMPTY_LOOKUP_KEY;
    case "number":
      return Object.is(v.value, -0) ? 0 : v.value;
    case "bool":
      return v.value;
    case "string":
      return v.value.toLowerCase();
    case "error":
      return null;
  }
}

function hasWildcard(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 42 || ch === 63 || ch === 126) {return true;}
  }
  return false;
}

type ExternalFnHandler = (
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
) => FormulaValue | null | undefined;

let externalFnDispatchCache: ReadonlyMap<string, ExternalFnHandler> | undefined;

function getExternalFnDispatch(): ReadonlyMap<string, ExternalFnHandler> {
  if (externalFnDispatchCache !== undefined) {
    return externalFnDispatchCache;
  }
  const m = new Map<string, ExternalFnHandler>();
  const reg = (names: ReadonlyArray<string>, fn: ExternalFnHandler) => {
    for (const name of names) {m.set(name, fn);}
  };
  reg(
    ["XNPV", "XIRR", "MIRR", "IPMT", "PPMT", "CUMIPMT", "CUMPRINC", "SLN", "SYD", "DB", "DDB", "EFFECT", "NOMINAL"],
    evalFinanceFunction,
  );
  reg(
    ["TODAY", "NOW", "TIMEVALUE", "DAYS360", "YEARFRAC", "ISOWEEKNUM", "WEEKNUM", "NETWORKDAYS.INTL", "WORKDAY.INTL"],
    evalDateFunction,
  );
  reg(
    [
      "VAR", "VAR.S", "VARA", "STDEV", "STDEV.S", "STDEVA",
      "VARP", "VAR.P", "VARPA", "STDEVP", "STDEV.P", "STDEVPA",
      "AVEDEV", "DEVSQ", "RANK", "RANK.EQ", "RANK.AVG",
      "PERCENTILE", "PERCENTILE.INC", "PERCENTILE.EXC",
      "QUARTILE", "QUARTILE.INC", "QUARTILE.EXC",
      "PERCENTRANK", "PERCENTRANK.INC", "PERCENTRANK.EXC",
      "GEOMEAN", "HARMEAN", "TRIMMEAN", "MODE", "MODE.SNGL",
      "CORREL", "PEARSON", "RSQ", "COVAR", "COVARIANCE.P", "COVARIANCE.S",
      "SLOPE", "INTERCEPT", "STEYX", "FORECAST", "FORECAST.LINEAR",
      "STANDARDIZE", "NORM.DIST", "NORMDIST", "NORM.S.DIST", "NORMSDIST",
      "NORM.INV", "NORMINV", "NORM.S.INV", "NORMSINV",
      "COMBIN", "COMBINA", "PERMUT", "PERMUTATIONA", "FACTDOUBLE",
      "SKEW", "KURT", "FREQUENCY",
    ],
    evalStatsFunction,
  );
  reg(
    [
      "ASIN", "ACOS", "ATAN", "ATAN2", "SINH", "COSH", "TANH",
      "ASINH", "ACOSH", "ATANH", "COT", "CSC", "SEC",
      "GCD", "LCM", "EVEN", "ODD", "QUOTIENT",
      "ISO.CEILING", "CEILING.PRECISE", "FLOOR.PRECISE",
      "SUMX2MY2", "SUMX2PY2", "SUMXMY2", "SERIESSUM", "SQRTPI", "MULTINOMIAL",
      "MMULT", "MDETERM", "MINVERSE", "AGGREGATE",
      "BASE", "DECIMAL", "BIN2DEC", "DEC2BIN", "HEX2DEC", "DEC2HEX", "OCT2DEC", "DEC2OCT",
      "ROMAN", "ARABIC", "DELTA", "GESTEP",
      "BITAND", "BITOR", "BITXOR", "BITLSHIFT", "BITRSHIFT",
      "RAND", "RANDBETWEEN",
    ],
    evalMathFunction,
  );
  reg(
    [
      "LOOKUP", "ADDRESS", "FORMULATEXT", "ISFORMULA", "SHEET", "SHEETS", "AREAS",
      "HYPERLINK", "NUMBERVALUE", "FIXED", "DOLLAR", "UNICHAR", "UNICODE",
      "VALUETOTEXT", "ARRAYTOTEXT", "ENCODEURL", "ISEVEN", "ISODD", "ISREF",
      "WRAPROWS", "WRAPCOLS", "EXPAND", "PERCENTOF",
    ],
    evalTextLookupFunction,
  );
  reg(["REGEXTEST", "REGEXEXTRACT", "REGEXREPLACE"], evalRegexFunction);
  reg(DISTRIBUTION_FN_NAMES, evalDistributionFn);
  reg(ENGINEERING_FN_NAMES, evalEngineeringFn);
  reg(BONDS_FN_NAMES, evalBondsFn);
  reg(EXTRA_FN_NAMES, evalExtraFn);
  externalFnDispatchCache = m;
  return m;
}

export function wildcardToRegExp(pattern: string): RegExp {
  let rx = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "~" && i + 1 < pattern.length) {
      const next = pattern[++i]!;
      rx += next.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    } else if (ch === "*") {
      rx += String.raw`[\s\S]*`;
    } else if (ch === "?") {
      rx += String.raw`[\s\S]`;
    } else {
      rx += ch.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    }
  }
  rx += "$";
  return new RegExp(rx, "i");
}

function buildCriteriaPredicate(crit: FormulaScalar): (cell: FormulaScalar) => boolean {
  if (crit.kind === "empty") {
    return (c) => c.kind === "empty" || (c.kind === "number" && c.value === 0);
  }
  if (crit.kind === "number") {
    const target = crit.value;
    return (c) => c.kind === "number" && c.value === target;
  }
  if (crit.kind === "bool") {
    const target = crit.value;
    return (c) => c.kind === "bool" && c.value === target;
  }
  if (crit.kind === "error") {
    const code = crit.code;
    return (c) => c.kind === "error" && c.code === code;
  }
  const s = crit.value;
  let op = "=";
  let rest = s;
  if (s.startsWith(">=") || s.startsWith("<=") || s.startsWith("<>")) {
    op = s.slice(0, 2);
    rest = s.slice(2);
  } else if (s.startsWith(">") || s.startsWith("<") || s.startsWith("=")) {
    op = s.slice(0, 1);
    rest = s.slice(1);
  }

  // Blank check "=" or "<>"
  if ((op === "=" || op === "<>") && rest.length === 0) {
    return op === "="
      ? (c) => c.kind === "empty"
      : (c) => c.kind !== "empty";
  }

  const trimmed = rest.trim();
  const numValParsed = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
  const isNum = Number.isFinite(numValParsed);
  const isBool = trimmed.toUpperCase() === "TRUE" || trimmed.toUpperCase() === "FALSE";
  const critUpper = rest.toLowerCase();
  const hasWild = op === "=" || op === "<>" ? hasWildcard(rest) : false;
  const rx = hasWild ? wildcardToRegExp(rest) : null;

  return (cell) => {
    if (op === "=" || op === "<>") {
      const wantEq = op === "=";
      let match = false;
      if (rx && cell.kind === "string") {
        match = rx.test(cell.value);
      } else if (isNum && cell.kind === "number") {
        match = cell.value === numValParsed;
      } else if (isBool && cell.kind === "bool") {
        match = cell.value === (trimmed.toUpperCase() === "TRUE");
      } else if (cell.kind === "string") {
        match = cell.value.toLowerCase() === critUpper;
      }
      return wantEq ? match : !match;
    }

    if (cell.kind !== "number") {
      if (cell.kind === "string" && !isNum) {
        const a = cell.value.toLowerCase();
        const b = critUpper;
        if (op === ">") {return a > b;}
        if (op === ">=") {return a >= b;}
        if (op === "<") {return a < b;}
        if (op === "<=") {return a <= b;}
      }
      return false;
    }
    if (!isNum) {return false;}
    if (op === ">") {return cell.value > numValParsed;}
    if (op === ">=") {return cell.value >= numValParsed;}
    if (op === "<") {return cell.value < numValParsed;}
    if (op === "<=") {return cell.value <= numValParsed;}
    return false;
  };
}

export function clampRange(ctx: EvalContext, ref: ResolvedRange): ResolvedRange {
  if (ref.r1 >= 1_000_000 || ref.c1 >= 16_000) {
    let ubR = ref.r0;
    let ubC = ref.c0;
    for (let s = ref.sheetStart; s <= ref.sheetEnd; s++) {
      const b = ctx.getUsedBounds(s);
      if (b.maxRow > ubR) {ubR = b.maxRow;}
      if (b.maxCol > ubC) {ubC = b.maxCol;}
    }
    return {
      sheetStart: ref.sheetStart,
      sheetEnd: ref.sheetEnd,
      r0: ref.r0,
      c0: ref.c0,
      r1: Math.min(ref.r1, ubR),
      c1: Math.min(ref.c1, ubC),
    };
  }
  return ref;
}

/** Visit every scalar inside an argument AST (if range, ignores blanks/strings according to numeric aggregate rules). */
export function forEachArgScalar(
  ctx: EvalContext,
  arg: FormulaAST,
  onVal: (val: FormulaScalar, fromRange: boolean) => ErrorVal | void,
  includeEmpty = false,
): ErrorVal | null {
  const ref = ctx.resolveRef(arg);
  if (ref) {
    if ("kind" in ref) {return ref;}
    const cr = clampRange(ctx, ref);
    if (!includeEmpty) {
      for (let s = cr.sheetStart; s <= cr.sheetEnd; s++) {
        const err = ctx.forEachRangeScalar(s, cr.r0, cr.c0, cr.r1, cr.c1, (v) => {
          if (v.kind === "error") {return v;}
          return onVal(v, true);
        });
        if (err) {return err;}
      }
      return null;
    }
    for (let s = cr.sheetStart; s <= cr.sheetEnd; s++) {
      for (let r = cr.r0; r <= cr.r1; r++) {
        for (let c = cr.c0; c <= cr.c1; c++) {
          const v = ctx.getCellScalar(s, r, c);
          if (v.kind === "error") {return v;}
          const res = onVal(v, true);
          if (res) {return res;}
        }
      }
    }
    return null;
  }
  const ev = ctx.evalExpr(arg);
  if (ev.kind === "error") {return ev;}
  if (ev.kind === "lambda") {return errVal("#VALUE!");}
  if (ev.kind === "array") {
    for (const item of ev.items) {
      if (item.kind === "error") {return item;}
      const res = onVal(item, true);
      if (res) {return res;}
    }
    return null;
  }
  const res = onVal(ev, false);
  return res ?? null;
}

export function getMatrix(
  ctx: EvalContext,
  ast: FormulaAST,
): { rows: number; cols: number; get: (r: number, c: number) => FormulaScalar } | ErrorVal {
  const ref = ctx.resolveRef(ast);
  if (ref) {
    if ("kind" in ref) {return ref;}
    const cr = clampRange(ctx, ref);
    const rows = Math.max(0, cr.r1 - cr.r0 + 1);
    const cols = Math.max(0, cr.c1 - cr.c0 + 1);
    const sheet = cr.sheetStart;
    return {
      rows,
      cols,
      get: (r, c) => ctx.getCellScalar(sheet, cr.r0 + r, cr.c0 + c),
    };
  }
  const ev = ctx.evalExpr(ast);
  if (ev.kind === "error") {return ev;}
  if (ev.kind === "lambda") {return errVal("#VALUE!");}
  if (ev.kind === "array") {
    return {
      rows: ev.rows,
      cols: ev.cols,
      get: (r, c) => ev.items[r * ev.cols + c] ?? EMPTY_VAL,
    };
  }
  return {
    rows: 1,
    cols: 1,
    get: () => ev,
  };
}

// ---------- Date/Time serial helpers matching Excel 1900 (with Lotus serial 60) & 1904 ----------

const MS_PER_DAY = 86_400_000;

interface YMDParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dow: number;
}

function pad2Digits(x: number): string {
  return String(x).padStart(2, "0");
}

export function serialToYMD(serial: number, date1904: boolean): YMDParts {
  let dayInt = Math.floor(serial);
  let frac = serial - dayInt;
  if (frac < 0) {
    frac += 1;
    dayInt -= 1;
  }
  const totalSecs = Math.round(frac * 86_400) % 86_400;
  const hour = Math.floor(totalSecs / 3600);
  const minute = Math.floor((totalSecs % 3600) / 60);
  const second = totalSecs % 60;

  if (!date1904 && dayInt === 60) {
    return { year: 1900, month: 2, day: 29, hour, minute, second, dow: 3 };
  }
  let ms: number;
  if (date1904) {
    ms = Date.UTC(1904, 0, 1) + dayInt * MS_PER_DAY;
  } else {
    const adjusted = dayInt > 60 ? dayInt - 1 : dayInt;
    ms = Date.UTC(1899, 11, 31) + adjusted * MS_PER_DAY;
  }
  const dt = new Date(ms);
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
    hour,
    minute,
    second,
    dow: dt.getUTCDay(), // 0 = Sun
  };
}

export function ymdToSerial(year: number, month: number, day: number, date1904: boolean): number | ErrorVal {
  const y = year >= 0 && year < 1900 ? year + 1900 : year;
  if (y < (date1904 ? 1904 : 1900) || y > 9999) {return errVal("#NUM!");}
  const dt = new Date(Date.UTC(y, month - 1, day));
  if (date1904) {
    return Math.round((dt.getTime() - Date.UTC(1904, 0, 1)) / MS_PER_DAY);
  }
  const diff = Math.round((dt.getTime() - Date.UTC(1899, 11, 31)) / MS_PER_DAY);
  return diff >= 60 ? diff + 1 : diff;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function roundHalfAwayFromZero(val: number, digits: number): number {
  const d = Math.trunc(digits);
  if (d >= 0) {
    const factor = 10 ** d;
    return Math.sign(val) * Math.round(Math.abs(val) * factor) / factor;
  }
  const factor = 10 ** (-d);
  return Math.sign(val) * Math.round(Math.abs(val) / factor) * factor;
}

function roundUpDigits(val: number, digits: number): number {
  const d = Math.trunc(digits);
  if (d >= 0) {
    const factor = 10 ** d;
    return (val >= 0 ? Math.ceil(val * factor) : -Math.ceil(-val * factor)) / factor;
  }
  const factor = 10 ** (-d);
  return (val >= 0 ? Math.ceil(val / factor) : -Math.ceil(-val / factor)) * factor;
}

function roundDownDigits(val: number, digits: number): number {
  const d = Math.trunc(digits);
  if (d >= 0) {
    const factor = 10 ** d;
    return Math.trunc(val * factor) / factor;
  }
  const factor = 10 ** (-d);
  return Math.trunc(val / factor) * factor;
}

function toProperCase(s: string): string {
  let out = "";
  let newWord = true;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const isAlpha = /[a-zA-Z\u00C0-\u024F]/.test(ch);
    if (isAlpha) {
      out += newWord ? ch.toUpperCase() : ch.toLowerCase();
      newWord = false;
    } else {
      out += ch;
      newWord = true;
    }
  }
  return out;
}

function parseDateText(raw: string, date1904: boolean): number | ErrorVal {
  const s = raw.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(s);
  if (iso) {
    const base = ymdToSerial(Number(iso[1]), Number(iso[2]), Number(iso[3]), date1904);
    if (typeof base !== "number") {return base;}
    const frac = iso[4] ? (Number(iso[4]) * 3600 + Number(iso[5]) * 60 + Number(iso[6] ?? 0)) / 86_400 : 0;
    return base + frac;
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (slash) {
    return ymdToSerial(Number(slash[3]), Number(slash[1]), Number(slash[2]), date1904);
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {return errVal("#VALUE!");}
  const d = new Date(ms);
  return ymdToSerial(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), date1904);
}

function isWeekend(serial: number, date1904: boolean): boolean {
  const dow = serialToYMD(serial, date1904).dow;
  return dow === 0 || dow === 6;
}

export function collectHolidaySet(ctx: EvalContext, ast?: FormulaAST): Set<number> | ErrorVal {
  const set = new Set<number>();
  if (!ast) {return set;}
  const err = forEachArgScalar(ctx, ast, (v) => {
    if (v.kind === "empty") {return;}
    const n = coerceToNumber(v);
    if (typeof n !== "number") {return n;}
    set.add(Math.floor(n));
  });
  return err ?? set;
}

function matchCriteriaRanges(
  ctx: EvalContext,
  targetRangeAst: FormulaAST,
  pairs: ReadonlyArray<{ rangeAst: FormulaAST; critAst: FormulaAST }>,
  onMatch: (val: FormulaScalar) => void,
): ErrorVal | null {
  const tRef0 = ctx.resolveRef(targetRangeAst);
  if (!tRef0) {return errVal("#VALUE!");}
  if ("kind" in tRef0) {return tRef0;}
  const tRef = clampRange(ctx, tRef0);
  const rows = tRef.r1 - tRef.r0 + 1;
  const cols = tRef.c1 - tRef.c0 + 1;

  const compiled: Array<{
    sheet: number;
    r0: number;
    c0: number;
    pred: (c: FormulaScalar) => boolean;
  }> = [];

  for (const p of pairs) {
    const rRef0 = ctx.resolveRef(p.rangeAst);
    if (!rRef0) {return errVal("#VALUE!");}
    if ("kind" in rRef0) {return rRef0;}
    const rRef = clampRange(ctx, rRef0);
    if (rRef.r1 - rRef.r0 + 1 !== rows || rRef.c1 - rRef.c0 + 1 !== cols) {
      return errVal("#VALUE!");
    }
    const cVal = asScalar(ctx.evalExpr(p.critAst));
    if (cVal.kind === "error") {return cVal;}
    compiled.push({
      sheet: rRef.sheetStart,
      r0: rRef.r0,
      c0: rRef.c0,
      pred: buildCriteriaPredicate(cVal),
    });
  }

  const anchorIdx = compiled.findIndex((c) => !c.pred(EMPTY_VAL));
  if (anchorIdx >= 0 && rows * cols > 64) {
    const anchor = compiled[anchorIdx]!;
    return ctx.forEachRangeScalar(
      anchor.sheet,
      anchor.r0,
      anchor.c0,
      anchor.r0 + rows - 1,
      anchor.c0 + cols - 1,
      (av, absR, absC) => {
        if (!anchor.pred(av)) {return;}
        const dr = absR - anchor.r0;
        const dc = absC - anchor.c0;
        for (let i = 0; i < compiled.length; i++) {
          if (i === anchorIdx) {continue;}
          const cond = compiled[i]!;
          if (!cond.pred(ctx.getCellScalar(cond.sheet, cond.r0 + dr, cond.c0 + dc))) {
            return;
          }
        }
        onMatch(ctx.getCellScalar(tRef.sheetStart, tRef.r0 + dr, tRef.c0 + dc));
      },
    );
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let ok = true;
      for (const cond of compiled) {
        const cv = ctx.getCellScalar(cond.sheet, cond.r0 + r, cond.c0 + c);
        if (!cond.pred(cv)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const tv = ctx.getCellScalar(tRef.sheetStart, tRef.r0 + r, tRef.c0 + c);
        onMatch(tv);
      }
    }
  }
  return null;
}

export function evalNumArg(ctx: EvalContext, ast: FormulaAST | undefined, def?: number): number | ErrorVal {
  if (!ast) {
    return def !== undefined ? def : errVal("#VALUE!");
  }
  const s = asScalar(ctx.evalExpr(ast));
  if (s.kind === "empty" && def !== undefined) {return def;}
  return coerceToNumber(s);
}

export function evalStrArg(ctx: EvalContext, ast: FormulaAST | undefined, def?: string): string | ErrorVal {
  if (!ast) {
    return def !== undefined ? def : errVal("#VALUE!");
  }
  const s = asScalar(ctx.evalExpr(ast));
  if (s.kind === "empty" && def !== undefined) {return def;}
  return coerceToString(s);
}

type CallableLambda =
  | { readonly kind: "lambda"; readonly fn: LambdaVal }
  | { readonly kind: "eta"; readonly fnName: string };

function resolveCallableArg(ctx: EvalContext, ast: FormulaAST): CallableLambda | ErrorVal {
  const val = ctx.evalExpr(ast);
  if (val.kind === "lambda") {
    return { kind: "lambda", fn: val };
  }
  if (val.kind === "error" && val.code === "#NAME?" && ast.type === "name" && !ast.sheet) {
    return { kind: "eta", fnName: ast.name.toUpperCase() };
  }
  return val.kind === "error" ? val : errVal("#VALUE!");
}

function invokeCallable(
  ctx: EvalContext,
  callable: CallableLambda,
  callArgs: ReadonlyArray<FormulaValue>,
): FormulaValue {
  if (callable.kind === "lambda") {
    return ctx.invokeLambda(callable.fn, callArgs);
  }
  const scope = new Map<string, FormulaValue>();
  const astArgs: Array<FormulaAST> = new Array<FormulaAST>(callArgs.length);
  for (let i = 0; i < callArgs.length; i++) {
    const key = `__ETA_${i}`;
    scope.set(key, callArgs[i]!);
    astArgs[i] = { type: "name", name: key };
  }
  ctx.pushScope(scope);
  try {
    return evaluateFunctionCall(ctx, callable.fnName, astArgs);
  } finally {
    ctx.popScope();
  }
}

export function evaluateFunctionCall(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue {
  switch (fnName) {
    // ================= LOGICAL (SHORT-CIRCUITING FIRST) =================
    case "TRUE":
      return TRUE_VAL;
    case "FALSE":
      return FALSE_VAL;
    case "NA":
      return errVal("#N/A");
    case "IF": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const cond = coerceToBool(asScalar(ctx.evalExpr(args[0]!)));
      if (typeof cond !== "boolean") {return cond;}
      if (cond) {return ctx.evalExpr(args[1]!);}
      return args.length >= 3 ? ctx.evalExpr(args[2]!) : FALSE_VAL;
    }
    case "IFS": {
      if (args.length < 2 || args.length % 2 !== 0) {return errVal("#VALUE!");}
      for (let i = 0; i < args.length; i += 2) {
        const cond = coerceToBool(asScalar(ctx.evalExpr(args[i]!)));
        if (typeof cond !== "boolean") {return cond;}
        if (cond) {return ctx.evalExpr(args[i + 1]!);}
      }
      return errVal("#N/A");
    }
    case "SWITCH": {
      if (args.length < 3) {return errVal("#VALUE!");}
      const target = asScalar(ctx.evalExpr(args[0]!));
      if (target.kind === "error") {return target;}
      let i = 1;
      while (i + 1 < args.length) {
        const pat = asScalar(ctx.evalExpr(args[i]!));
        if (pat.kind !== "error" && compareScalars(target, pat) === 0) {
          return ctx.evalExpr(args[i + 1]!);
        }
        i += 2;
      }
      if (i < args.length) {return ctx.evalExpr(args[i]!);}
      return errVal("#N/A");
    }
    case "IFERROR": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const val = ctx.evalExpr(args[0]!);
      return val.kind === "error" ? ctx.evalExpr(args[1]!) : val;
    }
    case "IFNA": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const val = ctx.evalExpr(args[0]!);
      return val.kind === "error" && val.code === "#N/A" ? ctx.evalExpr(args[1]!) : val;
    }
    case "NOT": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const b = coerceToBool(asScalar(ctx.evalExpr(args[0]!)));
      return typeof b === "boolean" ? boolVal(!b) : b;
    }
    case "AND":
    case "OR":
    case "XOR": {
      if (args.length === 0) {return errVal("#VALUE!");}
      let anyFound = false;
      let acc = fnName === "AND";
      let trueCount = 0;
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty" && fromRange) {return;}
          if (v.kind === "string" && fromRange) {return;}
          const b = v.kind === "bool" ? v.value : v.kind === "number" ? v.value !== 0 : coerceToBool(v);
          if (typeof b !== "boolean") {
            if (!fromRange) {return b;}
            return;
          }
          anyFound = true;
          if (fnName === "AND") {acc = acc && b;}
          else if (fnName === "OR") {acc = acc || b;}
          else if (b) {trueCount++;}
        });
        if (err) {return err;}
      }
      if (!anyFound) {return errVal("#VALUE!");}
      if (fnName === "XOR") {return boolVal((trueCount & 1) === 1);}
      return boolVal(acc);
    }

    // ================= MATH / STATS =================
    case "SUM":
    case "SUMSQ": {
      let sum = 0;
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty" || (fromRange && (v.kind === "string" || v.kind === "bool"))) {
            return;
          }
          const n = coerceToNumber(v);
          if (typeof n !== "number") {return n;}
          sum += fnName === "SUMSQ" ? n * n : n;
        });
        if (err) {return err;}
      }
      return numVal(sum);
    }
    case "PRODUCT": {
      let prod = 1;
      let count = 0;
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty" || (fromRange && (v.kind === "string" || v.kind === "bool"))) {
            return;
          }
          const n = coerceToNumber(v);
          if (typeof n !== "number") {return n;}
          prod *= n;
          count++;
        });
        if (err) {return err;}
      }
      return numVal(count === 0 ? 0 : prod);
    }
    case "AVERAGE":
    case "AVERAGEA": {
      let sum = 0;
      let count = 0;
      const includeNonNum = fnName === "AVERAGEA";
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty") {return;}
          if (fromRange) {
            if (v.kind === "number") {
              sum += v.value;
              count++;
            } else if (includeNonNum) {
              sum += v.kind === "bool" ? (v.value ? 1 : 0) : 0;
              count++;
            }
          } else {
            const n = coerceToNumber(v);
            if (typeof n !== "number") {return n;}
            sum += n;
            count++;
          }
        });
        if (err) {return err;}
      }
      return count === 0 ? errVal("#DIV/0!") : numVal(sum / count);
    }
    case "COUNT": {
      let count = 0;
      for (const a of args) {
        const ref = ctx.resolveRef(a);
        if (ref) {
          if ("kind" in ref) {continue;}
          const cr = clampRange(ctx, ref);
          for (let s = cr.sheetStart; s <= cr.sheetEnd; s++) {
            ctx.forEachRangeScalar(s, cr.r0, cr.c0, cr.r1, cr.c1, (v) => {
              if (v.kind === "number") {count++;}
            });
          }
        } else {
          const ev = ctx.evalExpr(a);
          if (ev.kind === "array") {
            for (const item of ev.items) {
              if (item.kind === "number") {count++;}
            }
          } else if (ev.kind === "number") {
            count++;
          } else if (ev.kind === "bool" || ev.kind === "string") {
            const n = coerceToNumber(ev);
            if (typeof n === "number") {count++;}
          }
        }
      }
      return numVal(count);
    }
    case "COUNTA": {
      let count = 0;
      for (const a of args) {
        const ref = ctx.resolveRef(a);
        if (ref) {
          if ("kind" in ref) {count++;}
          else {
            const cr = clampRange(ctx, ref);
            for (let s = cr.sheetStart; s <= cr.sheetEnd; s++) {
              ctx.forEachRangeScalar(s, cr.r0, cr.c0, cr.r1, cr.c1, () => {
                count++;
              });
            }
          }
        } else {
          const ev = ctx.evalExpr(a);
          if (ev.kind === "array") {
            for (const it of ev.items) {
              if (it.kind !== "empty") {count++;}
            }
          } else if (ev.kind !== "empty") {
            count++;
          }
        }
      }
      return numVal(count);
    }
    case "COUNTBLANK": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const ref0 = ctx.resolveRef(args[0]!);
      if (!ref0) {return errVal("#VALUE!");}
      if ("kind" in ref0) {return ref0;}
      const cr = clampRange(ctx, ref0);
      const total =
        Math.max(0, cr.sheetEnd - cr.sheetStart + 1) *
        Math.max(0, cr.r1 - cr.r0 + 1) *
        Math.max(0, cr.c1 - cr.c0 + 1);
      let nonBlanks = 0;
      for (let s = cr.sheetStart; s <= cr.sheetEnd; s++) {
        ctx.forEachRangeScalar(s, cr.r0, cr.c0, cr.r1, cr.c1, (v) => {
          if (v.kind !== "string" || v.value.length > 0) {
            nonBlanks++;
          }
        });
      }
      return numVal(total - nonBlanks);
    }
    case "MIN":
    case "MAX":
    case "MINA":
    case "MAXA": {
      const isMin = fnName === "MIN" || fnName === "MINA";
      const incA = fnName === "MINA" || fnName === "MAXA";
      let best = isMin ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      let count = 0;
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty") {return;}
          let n: number;
          if (fromRange) {
            if (v.kind === "number") {n = v.value;}
            else if (incA) {n = v.kind === "bool" ? (v.value ? 1 : 0) : 0;}
            else {return;}
          } else {
            const cn = coerceToNumber(v);
            if (typeof cn !== "number") {return cn;}
            n = cn;
          }
          count++;
          if (isMin ? n < best : n > best) {best = n;}
        });
        if (err) {return err;}
      }
      return numVal(count === 0 ? 0 : best);
    }
    case "MEDIAN":
    case "LARGE":
    case "SMALL": {
      const vals: Array<number> = [];
      const limitArgs = fnName === "MEDIAN" ? args : args.slice(0, 1);
      for (const a of limitArgs) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty" || (fromRange && (v.kind === "string" || v.kind === "bool"))) {
            return;
          }
          const n = coerceToNumber(v);
          if (typeof n !== "number") {return n;}
          vals.push(n);
        });
        if (err) {return err;}
      }
      if (vals.length === 0) {return errVal("#NUM!");}
      vals.sort((a, b) => a - b);
      if (fnName === "MEDIAN") {
        const mid = vals.length >>> 1;
        return numVal((vals.length & 1) === 1 ? vals[mid]! : (vals[mid - 1]! + vals[mid]!) / 2);
      }
      const kNum = evalNumArg(ctx, args[1]);
      if (typeof kNum !== "number") {return kNum;}
      const k = Math.trunc(kNum);
      if (k < 1 || k > vals.length) {return errVal("#NUM!");}
      return numVal(fnName === "SMALL" ? vals[k - 1]! : vals[vals.length - k]!);
    }
    case "SUMIF": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const target = args[2] ?? args[0]!;
      let sum = 0;
      const err = matchCriteriaRanges(
        ctx,
        target,
        [{ rangeAst: args[0]!, critAst: args[1]! }],
        (v) => {
          if (v.kind === "number") {sum += v.value;}
        },
      );
      return err ?? numVal(sum);
    }
    case "AVERAGEIF": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const target = args[2] ?? args[0]!;
      let sum = 0;
      let count = 0;
      const err = matchCriteriaRanges(
        ctx,
        target,
        [{ rangeAst: args[0]!, critAst: args[1]! }],
        (v) => {
          if (v.kind === "number") {
            sum += v.value;
            count++;
          }
        },
      );
      if (err) {return err;}
      return count === 0 ? errVal("#DIV/0!") : numVal(sum / count);
    }
    case "COUNTIF": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const ref0 = ctx.resolveRef(args[0]!);
      if (ref0 && !("kind" in ref0)) {
        const cr = clampRange(ctx, ref0);
        const rows = Math.max(0, cr.r1 - cr.r0 + 1);
        const cols = Math.max(0, cr.c1 - cr.c0 + 1);
        const cVal = asScalar(ctx.evalExpr(args[1]!));
        if (cVal.kind === "error") {return cVal;}
        const pred = buildCriteriaPredicate(cVal);
        if (pred(EMPTY_VAL) && rows * cols > 64) {
          let nonEmpty = 0;
          let matchedNonEmpty = 0;
          ctx.forEachRangeScalar(cr.sheetStart, cr.r0, cr.c0, cr.r1, cr.c1, (v) => {
            nonEmpty++;
            if (pred(v)) {matchedNonEmpty++;}
          });
          return numVal(rows * cols - nonEmpty + matchedNonEmpty);
        }
      }
      let count = 0;
      const err = matchCriteriaRanges(
        ctx,
        args[0]!,
        [{ rangeAst: args[0]!, critAst: args[1]! }],
        () => {
          count++;
        },
      );
      return err ?? numVal(count);
    }
    case "SUMIFS":
    case "AVERAGEIFS":
    case "MINIFS":
    case "MAXIFS": {
      if (args.length < 3 || args.length % 2 === 0) {return errVal("#VALUE!");}
      const pairs: Array<{ rangeAst: FormulaAST; critAst: FormulaAST }> = [];
      for (let i = 1; i < args.length; i += 2) {
        pairs.push({ rangeAst: args[i]!, critAst: args[i + 1]! });
      }
      let sum = 0;
      let count = 0;
      let best = fnName === "MINIFS" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
      const err = matchCriteriaRanges(ctx, args[0]!, pairs, (v) => {
        if (v.kind === "number") {
          sum += v.value;
          count++;
          if (fnName === "MINIFS" && v.value < best) {best = v.value;}
          if (fnName === "MAXIFS" && v.value > best) {best = v.value;}
        }
      });
      if (err) {return err;}
      if (fnName === "SUMIFS") {return numVal(sum);}
      if (fnName === "AVERAGEIFS") {return count === 0 ? errVal("#DIV/0!") : numVal(sum / count);}
      return numVal(count === 0 ? 0 : best);
    }
    case "COUNTIFS": {
      if (args.length < 2 || args.length % 2 !== 0) {return errVal("#VALUE!");}
      const pairs: Array<{ rangeAst: FormulaAST; critAst: FormulaAST }> = [];
      for (let i = 0; i < args.length; i += 2) {
        pairs.push({ rangeAst: args[i]!, critAst: args[i + 1]! });
      }
      let count = 0;
      const err = matchCriteriaRanges(ctx, args[0]!, pairs, () => {
        count++;
      });
      return err ?? numVal(count);
    }
    case "SUMPRODUCT": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const mats: Array<{ rows: number; cols: number; get: (r: number, c: number) => FormulaScalar }> = [];
      let rows = -1;
      let cols = -1;
      for (const a of args) {
        const m = getMatrix(ctx, a);
        if ("kind" in m) {return m;}
        if (rows === -1) {
          rows = m.rows;
          cols = m.cols;
        } else if (m.rows !== rows || m.cols !== cols) {
          return errVal("#VALUE!");
        }
        mats.push(m);
      }
      let sum = 0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          let prod = 1;
          for (const m of mats) {
            const v = m.get(r, c);
            if (v.kind === "error") {return v;}
            const num = v.kind === "number" ? v.value : 0;
            prod *= num;
          }
          sum += prod;
        }
      }
      return numVal(sum);
    }
    case "SUBTOTAL": {
      if (args.length < 2) {return errVal("#VALUE!");}
      const fnNum = evalNumArg(ctx, args[0]);
      if (typeof fnNum !== "number") {return fnNum;}
      const code = Math.trunc(fnNum) % 100;
      const rest = args.slice(1);
      switch (code) {
        case 1:
          return evaluateFunctionCall(ctx, "AVERAGE", rest);
        case 2:
          return evaluateFunctionCall(ctx, "COUNT", rest);
        case 3:
          return evaluateFunctionCall(ctx, "COUNTA", rest);
        case 4:
          return evaluateFunctionCall(ctx, "MAX", rest);
        case 5:
          return evaluateFunctionCall(ctx, "MIN", rest);
        case 6:
          return evaluateFunctionCall(ctx, "PRODUCT", rest);
        case 9:
          return evaluateFunctionCall(ctx, "SUM", rest);
        default:
          return errVal("#VALUE!");
      }
    }
    case "ROUND":
    case "ROUNDUP":
    case "ROUNDDOWN": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const d = evalNumArg(ctx, args[1]);
      if (typeof d !== "number") {return d;}
      if (fnName === "ROUND") {return numVal(roundHalfAwayFromZero(x, d));}
      if (fnName === "ROUNDUP") {return numVal(roundUpDigits(x, d));}
      return numVal(roundDownDigits(x, d));
    }
    case "MROUND": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const mult = evalNumArg(ctx, args[1]);
      if (typeof mult !== "number") {return mult;}
      if (mult === 0) {return numVal(0);}
      if ((x > 0 && mult < 0) || (x < 0 && mult > 0)) {return errVal("#NUM!");}
      return numVal(Math.round(x / mult) * mult);
    }
    case "CEILING":
    case "CEILING.MATH": {
      if (args.length < 1 || args.length > 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const sig = evalNumArg(ctx, args[1], x >= 0 ? 1 : -1);
      if (typeof sig !== "number") {return sig;}
      if (x === 0 || sig === 0) {return numVal(0);}
      if (fnName === "CEILING" && x > 0 && sig < 0) {return errVal("#NUM!");}
      if (fnName === "CEILING") {
        return numVal(Math.ceil(x / sig - 1e-12) * sig);
      }
      const sAbs = Math.abs(sig);
      return numVal(Math.ceil(x / sAbs - 1e-12) * sAbs);
    }
    case "FLOOR":
    case "FLOOR.MATH": {
      if (args.length < 1 || args.length > 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const sig = evalNumArg(ctx, args[1], x >= 0 ? 1 : -1);
      if (typeof sig !== "number") {return sig;}
      if (sig === 0) {return errVal("#DIV/0!");}
      if (x === 0) {return numVal(0);}
      if (fnName === "FLOOR" && x > 0 && sig < 0) {return errVal("#NUM!");}
      if (fnName === "FLOOR") {
        return numVal(Math.floor(x / sig + 1e-12) * sig);
      }
      const sAbs = Math.abs(sig);
      return numVal(Math.floor(x / sAbs + 1e-12) * sAbs);
    }
    case "INT": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal(Math.floor(x)) : x;
    }
    case "TRUNC": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const d = evalNumArg(ctx, args[1], 0);
      if (typeof d !== "number") {return d;}
      return numVal(roundDownDigits(x, d));
    }
    case "ABS": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal(Math.abs(x)) : x;
    }
    case "SIGN": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal(x > 0 ? 1 : x < 0 ? -1 : 0) : x;
    }
    case "MOD": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const n = evalNumArg(ctx, args[0]);
      if (typeof n !== "number") {return n;}
      const d = evalNumArg(ctx, args[1]);
      if (typeof d !== "number") {return d;}
      if (d === 0) {return errVal("#DIV/0!");}
      return numVal(n - d * Math.floor(n / d));
    }
    case "POWER": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const base = evalNumArg(ctx, args[0]);
      if (typeof base !== "number") {return base;}
      const exp = evalNumArg(ctx, args[1]);
      if (typeof exp !== "number") {return exp;}
      if (base === 0 && exp === 0) {return errVal("#NUM!");}
      if (base === 0 && exp < 0) {return errVal("#DIV/0!");}
      const res = base ** exp;
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }
    case "SQRT": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      return x < 0 ? errVal("#NUM!") : numVal(Math.sqrt(x));
    }
    case "LN": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      return x <= 0 ? errVal("#NUM!") : numVal(Math.log(x));
    }
    case "LOG10": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      return x <= 0 ? errVal("#NUM!") : numVal(Math.log10(x));
    }
    case "LOG": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const base = evalNumArg(ctx, args[1], 10);
      if (typeof base !== "number") {return base;}
      if (x <= 0 || base <= 0 || base === 1) {return errVal("#NUM!");}
      return numVal(Math.log(x) / Math.log(base));
    }
    case "EXP": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const res = Math.exp(x);
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }
    case "PI":
      return numVal(Math.PI);
    case "RADIANS": {
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal((x * Math.PI) / 180) : x;
    }
    case "DEGREES": {
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal((x * 180) / Math.PI) : x;
    }
    case "SIN": {
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal(Math.sin(x)) : x;
    }
    case "COS": {
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal(Math.cos(x)) : x;
    }
    case "TAN": {
      const x = evalNumArg(ctx, args[0]);
      return typeof x === "number" ? numVal(Math.tan(x)) : x;
    }
    case "FACT": {
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const n = Math.trunc(x);
      if (n < 0 || n > 170) {return errVal("#NUM!");}
      let f = 1;
      for (let i = 2; i <= n; i++) {f *= i;}
      return numVal(f);
    }

    // ================= LOOKUP & REFERENCE =================
    case "CHOOSE": {
      if (args.length < 2) {return errVal("#VALUE!");}
      const idx = evalNumArg(ctx, args[0]);
      if (typeof idx !== "number") {return idx;}
      const k = Math.trunc(idx);
      if (k < 1 || k >= args.length) {return errVal("#VALUE!");}
      return ctx.evalExpr(args[k]!);
    }
    case "ROW": {
      if (args.length === 0) {return numVal(ctx.currentRow + 1);}
      const ref = ctx.resolveRef(args[0]!);
      if (!ref) {return errVal("#VALUE!");}
      if ("kind" in ref) {return ref;}
      return numVal(ref.r0 + 1);
    }
    case "COLUMN": {
      if (args.length === 0) {return numVal(ctx.currentCol + 1);}
      const ref = ctx.resolveRef(args[0]!);
      if (!ref) {return errVal("#VALUE!");}
      if ("kind" in ref) {return ref;}
      return numVal(ref.c0 + 1);
    }
    case "ROWS": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const m = getMatrix(ctx, args[0]!);
      return "kind" in m ? m : numVal(m.rows);
    }
    case "COLUMNS": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const m = getMatrix(ctx, args[0]!);
      return "kind" in m ? m : numVal(m.cols);
    }
    case "INDEX": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const m = getMatrix(ctx, args[0]!);
      if ("kind" in m) {return m;}
      const rArg = evalNumArg(ctx, args[1], 0);
      if (typeof rArg !== "number") {return rArg;}
      let ri: number;
      let ci: number;
      if (args.length === 2) {
        if (m.rows === 1) {
          ri = 1;
          ci = Math.trunc(rArg);
        } else if (m.cols === 1) {
          ri = Math.trunc(rArg);
          ci = 1;
        } else {
          ri = Math.trunc(rArg);
          ci = 0;
        }
      } else {
        ri = Math.trunc(rArg);
        if (isOmittedEmpty(args[2]!)) {
          ci = 0;
        } else {
          const cArg = evalNumArg(ctx, args[2], 0);
          if (typeof cArg !== "number") {return cArg;}
          ci = Math.trunc(cArg);
        }
      }
      if (ri < 0 || ri > m.rows || ci < 0 || ci > m.cols) {return errVal("#REF!");}
      if (ri === 0 && ci === 0) {
        if (m.rows * m.cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        if (m.rows === 1 && m.cols === 1) {return m.get(0, 0);}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(m.rows * m.cols);
        let idx = 0;
        for (let r = 0; r < m.rows; r++) {
          for (let c = 0; c < m.cols; c++) {items[idx++] = m.get(r, c);}
        }
        return arrVal(m.rows, m.cols, items);
      }
      if (ri === 0) {
        if (m.rows > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        if (m.rows === 1) {return m.get(0, ci - 1);}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(m.rows);
        for (let r = 0; r < m.rows; r++) {items[r] = m.get(r, ci - 1);}
        return arrVal(m.rows, 1, items);
      }
      if (ci === 0) {
        if (m.cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        if (m.cols === 1) {return m.get(ri - 1, 0);}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(m.cols);
        for (let c = 0; c < m.cols; c++) {items[c] = m.get(ri - 1, c);}
        return arrVal(1, m.cols, items);
      }
      return m.get(ri - 1, ci - 1);
    }
    case "MATCH": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const needle = asScalar(ctx.evalExpr(args[0]!));
      if (needle.kind === "error") {return needle;}
      const matchTypeNum = evalNumArg(ctx, args[2], 1);
      if (typeof matchTypeNum !== "number") {return matchTypeNum;}
      const matchType = Math.trunc(matchTypeNum);

      const ref0 = ctx.resolveRef(args[1]!);
      if (ref0 && !("kind" in ref0) && matchType === 0 && !(needle.kind === "string" && hasWildcard(needle.value))) {
        const cr = clampRange(ctx, ref0);
        const rows = cr.r1 - cr.r0 + 1;
        const cols = cr.c1 - cr.c0 + 1;
        if (rows !== 1 && cols !== 1) {return errVal("#N/A");}
        const key = scalarKeyForLookup(needle);
        if (key !== null) {
          const idxMap = ctx.getExactLookupIndex(cr.sheetStart, cr.r0, cr.c0, cr.r1, cr.c1, rows === 1);
          const found = idxMap.get(key);
          return found !== undefined ? numVal(found + 1) : errVal("#N/A");
        }
      }

      const m = getMatrix(ctx, args[1]!);
      if ("kind" in m) {return m;}
      if (m.rows !== 1 && m.cols !== 1) {return errVal("#N/A");}
      const len = Math.max(m.rows, m.cols);
      const getAt = (idx: number) => (m.rows === 1 ? m.get(0, idx) : m.get(idx, 0));

      if (matchType === 0) {
        const rx = needle.kind === "string" && hasWildcard(needle.value) ? wildcardToRegExp(needle.value) : null;
        for (let i = 0; i < len; i++) {
          const cand = getAt(i);
          if (cand.kind === "empty" && needle.kind !== "empty") {continue;}
          if (rx && cand.kind === "string") {
            if (rx.test(cand.value)) {return numVal(i + 1);}
          } else if (compareScalars(needle, cand) === 0 && needle.kind === cand.kind) {
            return numVal(i + 1);
          }
        }
        return errVal("#N/A");
      }

      // Approximate sorted match (1 = largest <= needle; -1 = smallest >= needle)
      let bestIdx = -1;
      for (let i = 0; i < len; i++) {
        const cand = getAt(i);
        if (cand.kind === "empty" || cand.kind !== needle.kind) {continue;}
        const cmp = compareScalars(cand, needle);
        if (typeof cmp !== "number") {continue;}
        if (matchType > 0) {
          if (cmp <= 0) {bestIdx = i;}
          else {break;}
        } else if (cmp >= 0) {
          bestIdx = i;
        } else {
          break;
        }
      }
      return bestIdx >= 0 ? numVal(bestIdx + 1) : errVal("#N/A");
    }
    case "XMATCH": {
      if (args.length < 2 || args.length > 4) {return errVal("#VALUE!");}
      const matchMode = evalNumArg(ctx, args[2], 0);
      if (typeof matchMode !== "number") {return matchMode;}
      const m = Math.trunc(matchMode);
      const searchMode = evalNumArg(ctx, args[3], 1);
      if (typeof searchMode !== "number") {return searchMode;}
      const sm = Math.trunc(searchMode);
      if (m === 0 && sm === 1) {
        return evaluateFunctionCall(ctx, "MATCH", [args[0]!, args[1]!, { type: "lit", val: numVal(0) }]);
      }
      const needle = asScalar(ctx.evalExpr(args[0]!));
      if (needle.kind === "error") {return needle;}
      const mat = getMatrix(ctx, args[1]!);
      if ("kind" in mat) {return mat;}
      if (mat.rows !== 1 && mat.cols !== 1) {return errVal("#N/A");}
      const len = Math.max(mat.rows, mat.cols);
      const getAt = (idx: number) => (mat.rows === 1 ? mat.get(0, idx) : mat.get(idx, 0));
      const rx = m === 2 && needle.kind === "string" ? wildcardToRegExp(needle.value) : null;
      const start = sm === -1 ? len - 1 : 0;
      const step = sm === -1 ? -1 : 1;
      for (let i = start; i >= 0 && i < len; i += step) {
        const cand = getAt(i);
        if (rx && cand.kind === "string") {
          if (rx.test(cand.value)) {return numVal(i + 1);}
        } else if ((m === 0 || m === 2) && cand.kind === needle.kind && compareScalars(cand, needle) === 0) {
          return numVal(i + 1);
        }
      }
      return errVal("#N/A");
    }
    case "VLOOKUP":
    case "HLOOKUP": {
      const isH = fnName === "HLOOKUP";
      if (args.length < 3 || args.length > 4) {return errVal("#VALUE!");}
      const needle = asScalar(ctx.evalExpr(args[0]!));
      if (needle.kind === "error") {return needle;}
      const idxArg = evalNumArg(ctx, args[2]);
      if (typeof idxArg !== "number") {return idxArg;}
      const lineIdx = Math.trunc(idxArg);
      const exactArg = evalNumArg(ctx, args[3], 1);
      if (typeof exactArg !== "number") {return exactArg;}
      const approx = exactArg !== 0;

      const ref0 = ctx.resolveRef(args[1]!);
      if (ref0 && !("kind" in ref0)) {
        const cr = clampRange(ctx, ref0);
        const rows = cr.r1 - cr.r0 + 1;
        const cols = cr.c1 - cr.c0 + 1;
        if (lineIdx < 1 || lineIdx > (isH ? rows : cols)) {return errVal("#REF!");}
        if (!approx && !(needle.kind === "string" && hasWildcard(needle.value))) {
          const key = scalarKeyForLookup(needle);
          if (key !== null) {
            const idxMap = isH
              ? ctx.getExactLookupIndex(cr.sheetStart, cr.r0, cr.c0, cr.r0, cr.c1, true)
              : ctx.getExactLookupIndex(cr.sheetStart, cr.r0, cr.c0, cr.r1, cr.c0, false);
            const found = idxMap.get(key);
            if (found === undefined) {return errVal("#N/A");}
            return isH
              ? ctx.getCellScalar(cr.sheetStart, cr.r0 + lineIdx - 1, cr.c0 + found)
              : ctx.getCellScalar(cr.sheetStart, cr.r0 + found, cr.c0 + lineIdx - 1);
          }
        }
      }

      const m = getMatrix(ctx, args[1]!);
      if ("kind" in m) {return m;}
      if (lineIdx < 1 || lineIdx > (isH ? m.rows : m.cols)) {return errVal("#REF!");}
      const count = isH ? m.cols : m.rows;
      const getKey = (k: number) => (isH ? m.get(0, k) : m.get(k, 0));
      const getRes = (k: number) => (isH ? m.get(lineIdx - 1, k) : m.get(k, lineIdx - 1));

      if (!approx) {
        const rx = needle.kind === "string" && hasWildcard(needle.value) ? wildcardToRegExp(needle.value) : null;
        for (let k = 0; k < count; k++) {
          const cand = getKey(k);
          if (cand.kind === "empty" && needle.kind !== "empty") {continue;}
          if (rx && cand.kind === "string") {
            if (rx.test(cand.value)) {return getRes(k);}
          } else if (cand.kind === needle.kind && compareScalars(needle, cand) === 0) {
            return getRes(k);
          }
        }
        return errVal("#N/A");
      }

      let best = -1;
      for (let k = 0; k < count; k++) {
        const cand = getKey(k);
        if (cand.kind === "empty" || cand.kind !== needle.kind) {continue;}
        const cmp = compareScalars(cand, needle);
        if (typeof cmp === "number" && cmp <= 0) {best = k;}
        else {break;}
      }
      return best >= 0 ? getRes(best) : errVal("#N/A");
    }
    case "XLOOKUP": {
      if (args.length < 3 || args.length > 6) {return errVal("#VALUE!");}
      const needle = asScalar(ctx.evalExpr(args[0]!));
      if (needle.kind === "error") {return needle;}
      const matchMode = evalNumArg(ctx, args[4], 0);
      if (typeof matchMode !== "number") {return matchMode;}
      const mMode = Math.trunc(matchMode);
      const searchMode = evalNumArg(ctx, args[5], 1);
      if (typeof searchMode !== "number") {return searchMode;}
      const sMode = Math.trunc(searchMode);

      const lRef0 = ctx.resolveRef(args[1]!);
      const rRef0 = ctx.resolveRef(args[2]!);
      if (lRef0 && !("kind" in lRef0) && rRef0 && !("kind" in rRef0) && mMode === 0 && sMode === 1 && !(needle.kind === "string" && hasWildcard(needle.value))) {
        const lCr = clampRange(ctx, lRef0);
        const rCr = clampRange(ctx, rRef0);
        const lRows = lCr.r1 - lCr.r0 + 1;
        const lCols = lCr.c1 - lCr.c0 + 1;
        const rRows = rCr.r1 - rCr.r0 + 1;
        const rCols = rCr.c1 - rCr.c0 + 1;
        if (lRows !== 1 && lCols !== 1) {return errVal("#VALUE!");}
        if (lRows === 1 && lCols > 1 && rCols !== lCols) {return errVal("#VALUE!");}
        if (lCols === 1 && lRows > 1 && rRows !== lRows) {return errVal("#VALUE!");}
        if (lRows === 1 && lCols === 1 && (rRows !== 1 || rCols !== 1)) {return errVal("#VALUE!");}
        const key = scalarKeyForLookup(needle);
        if ((lRows === 1 || lCols === 1) && key !== null) {
          const idxMap = ctx.getExactLookupIndex(lCr.sheetStart, lCr.r0, lCr.c0, lCr.r1, lCr.c1, lRows === 1);
          const found = idxMap.get(key);
          if (found !== undefined) {
            if (lRows === 1) {
              if (rRows <= 1) {
                return ctx.getCellScalar(rCr.sheetStart, rCr.r0, rCr.c0 + found);
              }
              const items: Array<FormulaScalar> = new Array<FormulaScalar>(rRows);
              for (let rr = 0; rr < rRows; rr++) {
                items[rr] = ctx.getCellScalar(rCr.sheetStart, rCr.r0 + rr, rCr.c0 + found);
              }
              return arrVal(rRows, 1, items);
            }
            if (rCols <= 1) {
              return ctx.getCellScalar(rCr.sheetStart, rCr.r0 + found, rCr.c0);
            }
            const items: Array<FormulaScalar> = new Array<FormulaScalar>(rCols);
            for (let cc = 0; cc < rCols; cc++) {
              items[cc] = ctx.getCellScalar(rCr.sheetStart, rCr.r0 + found, rCr.c0 + cc);
            }
            return arrVal(1, rCols, items);
          }
          return args[3] ? ctx.evalExpr(args[3]) : errVal("#N/A");
        }
      }

      const lMat = getMatrix(ctx, args[1]!);
      if ("kind" in lMat) {return lMat;}
      const rMat = getMatrix(ctx, args[2]!);
      if ("kind" in rMat) {return rMat;}
      if (lMat.rows !== 1 && lMat.cols !== 1) {return errVal("#VALUE!");}
      if (lMat.rows === 1 && lMat.cols > 1 && rMat.cols !== lMat.cols) {return errVal("#VALUE!");}
      if (lMat.cols === 1 && lMat.rows > 1 && rMat.rows !== lMat.rows) {return errVal("#VALUE!");}
      if (lMat.rows === 1 && lMat.cols === 1 && (rMat.rows !== 1 || rMat.cols !== 1)) {
        return errVal("#VALUE!");
      }
      const len = Math.max(lMat.rows, lMat.cols);
      const getL = (i: number) => (lMat.rows === 1 ? lMat.get(0, i) : lMat.get(i, 0));
      const getR = (i: number): FormulaValue => {
        if (lMat.rows === 1) {
          if (rMat.rows <= 1) {return rMat.get(0, i);}
          const items: Array<FormulaScalar> = new Array<FormulaScalar>(rMat.rows);
          for (let rr = 0; rr < rMat.rows; rr++) {items[rr] = rMat.get(rr, i);}
          return arrVal(rMat.rows, 1, items);
        }
        if (rMat.cols <= 1) {return rMat.get(i, 0);}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(rMat.cols);
        for (let cc = 0; cc < rMat.cols; cc++) {items[cc] = rMat.get(i, cc);}
        return arrVal(1, rMat.cols, items);
      };

      const rx = mMode === 2 && needle.kind === "string" ? wildcardToRegExp(needle.value) : null;
      const start = sMode === -1 ? len - 1 : 0;
      const step = sMode === -1 ? -1 : 1;
      let bestFallback = -1;
      for (let i = start; i >= 0 && i < len; i += step) {
        const cand = getL(i);
        if (rx && cand.kind === "string" && rx.test(cand.value)) {return getR(i);}
        if (cand.kind === needle.kind) {
          const cmp = compareScalars(cand, needle);
          if (cmp === 0) {return getR(i);}
          if (typeof cmp === "number") {
            if (mMode === -1 && cmp < 0) {
              const prevCmp = bestFallback === -1 ? 1 : compareScalars(cand, getL(bestFallback));
              if (bestFallback === -1 || (typeof prevCmp === "number" && prevCmp > 0)) {
                bestFallback = i;
              }
            } else if (mMode === 1 && cmp > 0) {
              const prevCmp = bestFallback === -1 ? -1 : compareScalars(cand, getL(bestFallback));
              if (bestFallback === -1 || (typeof prevCmp === "number" && prevCmp < 0)) {
                bestFallback = i;
              }
            }
          }
        }
      }
      if (bestFallback >= 0) {return getR(bestFallback);}
      return args[3] ? ctx.evalExpr(args[3]) : errVal("#N/A");
    }
    case "OFFSET": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const baseRef0 = ctx.resolveRef(args[0]!);
      if (!baseRef0) {return errVal("#VALUE!");}
      if ("kind" in baseRef0) {return baseRef0;}
      const dRow = evalNumArg(ctx, args[1]);
      if (typeof dRow !== "number") {return dRow;}
      const dCol = evalNumArg(ctx, args[2]);
      if (typeof dCol !== "number") {return dCol;}
      const h = evalNumArg(ctx, args[3], baseRef0.r1 - baseRef0.r0 + 1);
      if (typeof h !== "number") {return h;}
      const w = evalNumArg(ctx, args[4], baseRef0.c1 - baseRef0.c0 + 1);
      if (typeof w !== "number") {return w;}
      const r0 = baseRef0.r0 + Math.trunc(dRow);
      const c0 = baseRef0.c0 + Math.trunc(dCol);
      const hh = Math.trunc(h);
      const ww = Math.trunc(w);
      if (r0 < 0 || c0 < 0 || hh <= 0 || ww <= 0) {return errVal("#REF!");}
      if (hh * ww > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      if (hh === 1 && ww === 1) {
        return ctx.getCellScalar(baseRef0.sheetStart, r0, c0);
      }
      const items: Array<FormulaScalar> = [];
      for (let rr = 0; rr < hh; rr++) {
        for (let cc = 0; cc < ww; cc++) {
          items.push(ctx.getCellScalar(baseRef0.sheetStart, r0 + rr, c0 + cc));
        }
      }
      return arrVal(hh, ww, items);
    }
    case "INDIRECT": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      let sheetIdx = ctx.currentSheet;
      let refText = s.trim();
      const bang = refText.lastIndexOf("!");
      if (bang !== -1) {
        let sName = refText.slice(0, bang).trim();
        if (sName.startsWith("'") && sName.endsWith("'") && sName.length >= 2) {
          sName = sName.slice(1, -1).replaceAll("''", "'");
        }
        const found = ctx.getSheetIndex(sName);
        if (found < 0) {return errVal("#REF!");}
        sheetIdx = found;
        refText = refText.slice(bang + 1).trim();
      }
      const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(refText);
      if (!m) {return errVal("#REF!");}
      let col = 0;
      const letters = m[1]!.toUpperCase();
      for (let i = 0; i < letters.length; i++) {
        col = col * 26 + (letters.charCodeAt(i) - 64);
      }
      const row = Number(m[2]) - 1;
      if (row < 0 || col - 1 < 0) {return errVal("#REF!");}
      return ctx.getCellScalar(sheetIdx, row, col - 1);
    }
    case "TRANSPOSE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const m = getMatrix(ctx, args[0]!);
      if ("kind" in m) {return m;}
      if (m.rows * m.cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(m.rows * m.cols);
      for (let r = 0; r < m.rows; r++) {
        for (let c = 0; c < m.cols; c++) {
          items[c * m.rows + r] = m.get(r, c);
        }
      }
      return arrVal(m.cols, m.rows, items);
    }

    // ================= TEXT =================
    case "CONCAT": {
      if (args.length === 0) {return errVal("#VALUE!");}
      let out = "";
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v) => {
          if (v.kind === "empty") {return;}
          const s = coerceToString(v);
          if (typeof s !== "string") {return s;}
          if (out.length + s.length > MAX_EXCEL_STR_LEN) {return errVal("#VALUE!");}
          out += s;
        });
        if (err) {return err;}
      }
      return strVal(out);
    }
    case "CONCATENATE": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const mats: Array<ArrayVal> = [];
      let maxRows = 1;
      let maxCols = 1;
      let hasArray = false;
      for (const a of args) {
        const av = toArrayValue(ctx, a);
        if (av.kind === "error") {return av;}
        if (av.rows > 1 || av.cols > 1) {hasArray = true;}
        if (av.rows > maxRows) {maxRows = av.rows;}
        if (av.cols > maxCols) {maxCols = av.cols;}
        mats.push(av);
      }
      if (!hasArray) {
        let out = "";
        for (const m of mats) {
          const s = coerceToString(m.items[0] ?? EMPTY_VAL);
          if (typeof s !== "string") {return s;}
          if (out.length + s.length > MAX_EXCEL_STR_LEN) {return errVal("#VALUE!");}
          out += s;
        }
        return strVal(out);
      }
      for (const m of mats) {
        if ((m.rows !== 1 && m.rows !== maxRows) || (m.cols !== 1 && m.cols !== maxCols)) {
          return errVal("#VALUE!");
        }
      }
      if (maxRows * maxCols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(maxRows * maxCols);
      for (let r = 0; r < maxRows; r++) {
        for (let c = 0; c < maxCols; c++) {
          let cellOut = "";
          let cellErr: ErrorVal | null = null;
          for (const m of mats) {
            const mr = m.rows === 1 ? 0 : r;
            const mc = m.cols === 1 ? 0 : c;
            const s = coerceToString(m.items[mr * m.cols + mc] ?? EMPTY_VAL);
            if (typeof s !== "string") {
              cellErr = s;
              break;
            }
            if (cellOut.length + s.length > MAX_EXCEL_STR_LEN) {
              cellErr = errVal("#VALUE!");
              break;
            }
            cellOut += s;
          }
          items[r * maxCols + c] = cellErr ?? strVal(cellOut);
        }
      }
      return arrVal(maxRows, maxCols, items);
    }
    case "TEXTJOIN": {
      if (args.length < 3) {return errVal("#VALUE!");}
      const delim = evalStrArg(ctx, args[0]);
      if (typeof delim !== "string") {return delim;}
      const ignoreEmpty = coerceToBool(asScalar(ctx.evalExpr(args[1]!)));
      if (typeof ignoreEmpty !== "boolean") {return ignoreEmpty;}
      const parts: Array<string> = [];
      let totalLen = 0;
      for (let i = 2; i < args.length; i++) {
        const err = forEachArgScalar(
          ctx,
          args[i]!,
          (v) => {
            if (v.kind === "empty") {
              if (!ignoreEmpty) {
                totalLen += parts.length > 0 ? delim.length : 0;
                if (totalLen > MAX_EXCEL_STR_LEN) {return errVal("#VALUE!");}
                parts.push("");
              }
              return;
            }
            const s = coerceToString(v);
            if (typeof s !== "string") {return s;}
            if (ignoreEmpty && s.length === 0) {return;}
            totalLen += (parts.length > 0 ? delim.length : 0) + s.length;
            if (totalLen > MAX_EXCEL_STR_LEN) {return errVal("#VALUE!");}
            parts.push(s);
          },
          !ignoreEmpty,
        );
        if (err) {return err;}
      }
      return strVal(parts.join(delim));
    }
    case "LEFT":
    case "RIGHT": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const n = evalNumArg(ctx, args[1], 1);
      if (typeof n !== "number") {return n;}
      const count = Math.trunc(n);
      if (count < 0) {return errVal("#VALUE!");}
      return strVal(fnName === "LEFT" ? s.slice(0, count) : count === 0 ? "" : s.slice(-count));
    }
    case "MID": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const start = evalNumArg(ctx, args[1]);
      if (typeof start !== "number") {return start;}
      const count = evalNumArg(ctx, args[2]);
      if (typeof count !== "number") {return count;}
      const sIdx = Math.trunc(start);
      const len = Math.trunc(count);
      if (sIdx < 1 || len < 0) {return errVal("#VALUE!");}
      return strVal(s.slice(sIdx - 1, sIdx - 1 + len));
    }
    case "LEN": {
      const s = evalStrArg(ctx, args[0]);
      return typeof s === "string" ? numVal(s.length) : s;
    }
    case "TRIM": {
      const s = evalStrArg(ctx, args[0]);
      return typeof s === "string" ? strVal(s.trim().replaceAll(/ +/g, " ")) : s;
    }
    case "CLEAN": {
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      let out = "";
      for (let i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) >= 32) {out += s[i]!;}
      }
      return strVal(out);
    }
    case "UPPER": {
      const s = evalStrArg(ctx, args[0]);
      return typeof s === "string" ? strVal(s.toUpperCase()) : s;
    }
    case "LOWER": {
      const s = evalStrArg(ctx, args[0]);
      return typeof s === "string" ? strVal(s.toLowerCase()) : s;
    }
    case "PROPER": {
      const s = evalStrArg(ctx, args[0]);
      return typeof s === "string" ? strVal(toProperCase(s)) : s;
    }
    case "FIND":
    case "SEARCH": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const needle = evalStrArg(ctx, args[0]);
      if (typeof needle !== "string") {return needle;}
      const hay = evalStrArg(ctx, args[1]);
      if (typeof hay !== "string") {return hay;}
      const start = evalNumArg(ctx, args[2], 1);
      if (typeof start !== "number") {return start;}
      const sIdx = Math.trunc(start);
      if (sIdx < 1 || sIdx > hay.length + 1) {return errVal("#VALUE!");}
      if (fnName === "FIND") {
        const pos = hay.indexOf(needle, sIdx - 1);
        return pos >= 0 ? numVal(pos + 1) : errVal("#VALUE!");
      }
      if (hasWildcard(needle)) {
        const sub = hay.slice(sIdx - 1);
        const rx = new RegExp(wildcardToRegExp(needle).source.slice(1, -1), "i");
        const m = rx.exec(sub);
        return m ? numVal(sIdx + m.index) : errVal("#VALUE!");
      }
      const pos = hay.toLowerCase().indexOf(needle.toLowerCase(), sIdx - 1);
      return pos >= 0 ? numVal(pos + 1) : errVal("#VALUE!");
    }
    case "SUBSTITUTE": {
      if (args.length < 3 || args.length > 4) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const oldS = evalStrArg(ctx, args[1]);
      if (typeof oldS !== "string") {return oldS;}
      const newS = evalStrArg(ctx, args[2]);
      if (typeof newS !== "string") {return newS;}
      if (oldS.length === 0) {return strVal(text);}
      if (args.length === 3) {
        return strVal(text.replaceAll(oldS, newS));
      }
      const inst = evalNumArg(ctx, args[3]);
      if (typeof inst !== "number") {return inst;}
      const k = Math.trunc(inst);
      if (k < 1) {return errVal("#VALUE!");}
      let pos = 0;
      let count = 0;
      while (pos <= text.length) {
        const found = text.indexOf(oldS, pos);
        if (found === -1) {break;}
        count++;
        if (count === k) {
          return strVal(text.slice(0, found) + newS + text.slice(found + oldS.length));
        }
        pos = found + oldS.length;
      }
      return strVal(text);
    }
    case "REPLACE": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const oldText = evalStrArg(ctx, args[0]);
      if (typeof oldText !== "string") {return oldText;}
      const start = evalNumArg(ctx, args[1]);
      if (typeof start !== "number") {return start;}
      const nChars = evalNumArg(ctx, args[2]);
      if (typeof nChars !== "number") {return nChars;}
      const newText = evalStrArg(ctx, args[3]);
      if (typeof newText !== "string") {return newText;}
      const sIdx = Math.trunc(start);
      const cnt = Math.trunc(nChars);
      if (sIdx < 1 || cnt < 0) {return errVal("#VALUE!");}
      return strVal(oldText.slice(0, sIdx - 1) + newText + oldText.slice(sIdx - 1 + cnt));
    }
    case "EXACT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const a = evalStrArg(ctx, args[0]);
      if (typeof a !== "string") {return a;}
      const b = evalStrArg(ctx, args[1]);
      if (typeof b !== "string") {return b;}
      return boolVal(a === b);
    }
    case "REPT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const n = evalNumArg(ctx, args[1]);
      if (typeof n !== "number") {return n;}
      const k = Math.trunc(n);
      if (k < 0 || s.length * k > MAX_EXCEL_STR_LEN) {return errVal("#VALUE!");}
      return strVal(s.repeat(k));
    }
    case "CHAR": {
      const n = evalNumArg(ctx, args[0]);
      if (typeof n !== "number") {return n;}
      const c = Math.trunc(n);
      if (c < 1 || c > 255) {return errVal("#VALUE!");}
      return strVal(String.fromCharCode(c));
    }
    case "CODE": {
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      if (s.length === 0) {return errVal("#VALUE!");}
      return numVal(s.charCodeAt(0));
    }
    case "VALUE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const v = asScalar(ctx.evalExpr(args[0]!));
      if (v.kind === "number") {return v;}
      if (v.kind === "string") {
        const s = v.value.trim();
        if (s.length === 0) {return errVal("#VALUE!");}
        let cleaned = s.replaceAll(",", "").trim();
        if (cleaned.startsWith("$")) {
          cleaned = cleaned.slice(1).trim();
        } else if (cleaned.startsWith("-$") || cleaned.startsWith("$-")) {
          cleaned = `-${cleaned.slice(2).trim()}`;
        } else if (cleaned.startsWith("+$") || cleaned.startsWith("$+")) {
          cleaned = cleaned.slice(2).trim();
        }
        if (cleaned.length === 0) {return errVal("#VALUE!");}
        const n = Number(cleaned);
        if (Number.isFinite(n)) {return numVal(n);}
        if (cleaned.endsWith("%")) {
          const pctStr = cleaned.slice(0, -1).trim();
          if (pctStr.length === 0) {return errVal("#VALUE!");}
          const p = Number(pctStr);
          if (Number.isFinite(p)) {return numVal(p / 100);}
        }
        return errVal("#VALUE!");
      }
      const cn = coerceToNumber(v);
      return typeof cn === "number" ? numVal(cn) : cn;
    }
    case "TEXT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const val = asScalar(ctx.evalExpr(args[0]!));
      if (val.kind === "error") {return val;}
      const fmt = evalStrArg(ctx, args[1]);
      if (typeof fmt !== "string") {return fmt;}
      if (val.kind === "string") {return val;}
      const n = coerceToNumber(val);
      if (typeof n !== "number") {return n;}
      const fl = fmt.toLowerCase();
      if (fl.includes("y") || fl.includes("d") || fl.includes("h")) {
        const p = serialToYMD(n, ctx.date1904);
        if (fl === "yyyy-mm-dd") {
          return strVal(`${p.year}-${pad2Digits(p.month)}-${pad2Digits(p.day)}`);
        }
      }
      if (fmt.endsWith("%")) {
        const decMatch = /\.([0#]+)/.exec(fmt);
        const dec = decMatch ? decMatch[1]!.length : 0;
        return strVal(`${(n * 100).toFixed(dec)}%`);
      }
      const decMatch = /\.([0#]+)/.exec(fmt);
      const dec = decMatch ? decMatch[1]!.length : 0;
      const body = fmt.includes(",")
        ? n.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })
        : n.toFixed(dec);
      return strVal(fmt.startsWith("$") ? `$${body}` : body);
    }
    case "T": {
      const v = asScalar(ctx.evalExpr(args[0]!));
      if (v.kind === "error") {return v;}
      return v.kind === "string" ? v : strVal("");
    }
    case "N": {
      const v = asScalar(ctx.evalExpr(args[0]!));
      if (v.kind === "error") {return v;}
      if (v.kind === "number") {return v;}
      if (v.kind === "bool") {return numVal(v.value ? 1 : 0);}
      return numVal(0);
    }

    // ================= DATE & TIME =================
    case "DATE": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const y = evalNumArg(ctx, args[0]);
      if (typeof y !== "number") {return y;}
      const m = evalNumArg(ctx, args[1]);
      if (typeof m !== "number") {return m;}
      const d = evalNumArg(ctx, args[2]);
      if (typeof d !== "number") {return d;}
      const s = ymdToSerial(Math.trunc(y), Math.trunc(m), Math.trunc(d), ctx.date1904);
      return typeof s === "number" ? numVal(s) : s;
    }
    case "DATEVALUE": {
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const d = parseDateText(s, ctx.date1904);
      return typeof d === "number" ? numVal(Math.floor(d)) : d;
    }
    case "TIME": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const h = evalNumArg(ctx, args[0]);
      if (typeof h !== "number") {return h;}
      const m = evalNumArg(ctx, args[1]);
      if (typeof m !== "number") {return m;}
      const s = evalNumArg(ctx, args[2]);
      if (typeof s !== "number") {return s;}
      const total = Math.trunc(h) * 3600 + Math.trunc(m) * 60 + Math.trunc(s);
      if (total < 0) {return errVal("#NUM!");}
      return numVal((total % 86_400) / 86_400);
    }
    case "YEAR":
    case "MONTH":
    case "DAY":
    case "HOUR":
    case "MINUTE":
    case "SECOND": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const ser = evalNumArg(ctx, args[0]);
      if (typeof ser !== "number") {return ser;}
      if (ser < 0) {return errVal("#NUM!");}
      const p = serialToYMD(ser, ctx.date1904);
      if (fnName === "YEAR") {return numVal(p.year);}
      if (fnName === "MONTH") {return numVal(p.month);}
      if (fnName === "DAY") {return numVal(p.day);}
      if (fnName === "HOUR") {return numVal(p.hour);}
      if (fnName === "MINUTE") {return numVal(p.minute);}
      return numVal(p.second);
    }
    case "WEEKDAY": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const ser = evalNumArg(ctx, args[0]);
      if (typeof ser !== "number") {return ser;}
      if (ser < 0) {return errVal("#NUM!");}
      const retType = evalNumArg(ctx, args[1], 1);
      if (typeof retType !== "number") {return retType;}
      const dow = serialToYMD(ser, ctx.date1904).dow; // 0=Sun..6=Sat
      const rt = Math.trunc(retType);
      if (rt === 1) {return numVal(dow + 1);} // 1=Sun..7=Sat
      if (rt === 2) {return numVal(((dow + 6) % 7) + 1);} // 1=Mon..7=Sun
      if (rt === 3) {return numVal((dow + 6) % 7);} // 0=Mon..6=Sun
      return errVal("#NUM!");
    }
    case "EDATE":
    case "EOMONTH": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const ser = evalNumArg(ctx, args[0]);
      if (typeof ser !== "number") {return ser;}
      const months = evalNumArg(ctx, args[1]);
      if (typeof months !== "number") {return months;}
      const p = serialToYMD(ser, ctx.date1904);
      const totalMonths = p.year * 12 + (p.month - 1) + Math.trunc(months);
      const ny = Math.floor(totalMonths / 12);
      const nm = (totalMonths % 12) + 1;
      const maxD = daysInMonth(ny, nm);
      const nd = fnName === "EOMONTH" ? maxD : Math.min(p.day, maxD);
      const out = ymdToSerial(ny, nm, nd, ctx.date1904);
      return typeof out === "number" ? numVal(out) : out;
    }
    case "DAYS": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const endD = evalNumArg(ctx, args[0]);
      if (typeof endD !== "number") {return endD;}
      const startD = evalNumArg(ctx, args[1]);
      if (typeof startD !== "number") {return startD;}
      return numVal(Math.trunc(endD) - Math.trunc(startD));
    }
    case "DATEDIF": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const sD = evalNumArg(ctx, args[0]);
      if (typeof sD !== "number") {return sD;}
      const eD = evalNumArg(ctx, args[1]);
      if (typeof eD !== "number") {return eD;}
      const unit = evalStrArg(ctx, args[2]);
      if (typeof unit !== "string") {return unit;}
      if (Math.floor(sD) > Math.floor(eD)) {return errVal("#NUM!");}
      const u = unit.toUpperCase();
      if (u === "D") {return numVal(Math.floor(eD) - Math.floor(sD));}
      const a = serialToYMD(sD, ctx.date1904);
      const b = serialToYMD(eD, ctx.date1904);
      let years = b.year - a.year;
      let months = b.month - a.month;
      let days = b.day - a.day;
      if (days < 0) {
        months -= 1;
        const prevMonth = b.month === 1 ? 12 : b.month - 1;
        const prevYear = b.month === 1 ? b.year - 1 : b.year;
        days += daysInMonth(prevYear, prevMonth);
      }
      if (months < 0) {
        years -= 1;
        months += 12;
      }
      if (u === "Y") {return numVal(years);}
      if (u === "M") {return numVal(years * 12 + months);}
      if (u === "YM") {return numVal(months);}
      if (u === "MD") {return numVal(days);}
      return errVal("#NUM!");
    }
    case "NETWORKDAYS": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const sD = evalNumArg(ctx, args[0]);
      if (typeof sD !== "number") {return sD;}
      const eD = evalNumArg(ctx, args[1]);
      if (typeof eD !== "number") {return eD;}
      const hols = collectHolidaySet(ctx, args[2]);
      if ("kind" in hols) {return hols;}
      const start = Math.floor(sD);
      const end = Math.floor(eD);
      const step = start <= end ? 1 : -1;
      let work = 0;
      for (let d = start; step > 0 ? d <= end : d >= end; d += step) {
        if (!isWeekend(d, ctx.date1904) && !hols.has(d)) {
          work += step;
        }
      }
      return numVal(work);
    }
    case "WORKDAY": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const sD = evalNumArg(ctx, args[0]);
      if (typeof sD !== "number") {return sD;}
      const days = evalNumArg(ctx, args[1]);
      if (typeof days !== "number") {return days;}
      const hols = collectHolidaySet(ctx, args[2]);
      if ("kind" in hols) {return hols;}
      let cur = Math.floor(sD);
      let rem = Math.trunc(days);
      const step = rem >= 0 ? 1 : -1;
      rem = Math.abs(rem);
      while (rem > 0) {
        cur += step;
        if (!isWeekend(cur, ctx.date1904) && !hols.has(cur)) {rem--;}
      }
      return numVal(cur);
    }

    // ================= INFO =================
    case "ISBLANK":
      return boolVal(asScalar(ctx.evalExpr(args[0]!)).kind === "empty");
    case "ISERROR":
      return boolVal(ctx.evalExpr(args[0]!).kind === "error");
    case "ISERR": {
      const v = ctx.evalExpr(args[0]!);
      return boolVal(v.kind === "error" && v.code !== "#N/A");
    }
    case "ISNA": {
      const v = ctx.evalExpr(args[0]!);
      return boolVal(v.kind === "error" && v.code === "#N/A");
    }
    case "ISLOGICAL":
      return boolVal(asScalar(ctx.evalExpr(args[0]!)).kind === "bool");
    case "ISNUMBER":
      return boolVal(asScalar(ctx.evalExpr(args[0]!)).kind === "number");
    case "ISTEXT":
      return boolVal(asScalar(ctx.evalExpr(args[0]!)).kind === "string");
    case "ISNONTEXT":
      return boolVal(asScalar(ctx.evalExpr(args[0]!)).kind !== "string");
    case "TYPE": {
      const v = ctx.evalExpr(args[0]!);
      if (v.kind === "array") {return numVal(64);}
      if (v.kind === "number" || v.kind === "empty") {return numVal(1);}
      if (v.kind === "string") {return numVal(2);}
      if (v.kind === "bool") {return numVal(4);}
      return numVal(16);
    }
    case "ERROR.TYPE": {
      const v = ctx.evalExpr(args[0]!);
      if (v.kind !== "error") {return errVal("#N/A");}
      const map: Record<FormulaErrorCode, number> = {
        "#NULL!": 1,
        "#DIV/0!": 2,
        "#VALUE!": 3,
        "#REF!": 4,
        "#NAME?": 5,
        "#NUM!": 6,
        "#N/A": 7,
        "#SPILL!": 9,
        "#CALC!": 14,
      };
      return numVal(map[v.code] ?? 3);
    }

    // ================= FINANCIAL =================
    case "PMT": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      const nper = evalNumArg(ctx, args[1]);
      if (typeof nper !== "number") {return nper;}
      const pv = evalNumArg(ctx, args[2]);
      if (typeof pv !== "number") {return pv;}
      const fv = evalNumArg(ctx, args[3], 0);
      if (typeof fv !== "number") {return fv;}
      const tp = evalNumArg(ctx, args[4], 0);
      if (typeof tp !== "number") {return tp;}
      const type = tp === 0 ? 0 : 1;
      if (nper === 0) {return errVal("#NUM!");}
      if (rate === 0) {return numVal(-(pv + fv) / nper);}
      const pvif = (1 + rate) ** nper;
      const pmt = (rate / (pvif - 1)) * -(pv * pvif + fv);
      return numVal(type === 1 ? pmt / (1 + rate) : pmt);
    }
    case "PV": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      const nper = evalNumArg(ctx, args[1]);
      if (typeof nper !== "number") {return nper;}
      const pmt = evalNumArg(ctx, args[2]);
      if (typeof pmt !== "number") {return pmt;}
      const fv = evalNumArg(ctx, args[3], 0);
      if (typeof fv !== "number") {return fv;}
      const tp = evalNumArg(ctx, args[4], 0);
      if (typeof tp !== "number") {return tp;}
      const type = tp === 0 ? 0 : 1;
      if (rate === 0) {return numVal(-fv - pmt * nper);}
      const pvif = (1 + rate) ** nper;
      return numVal((-fv - pmt * (1 + rate * type) * ((pvif - 1) / rate)) / pvif);
    }
    case "FV": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      const nper = evalNumArg(ctx, args[1]);
      if (typeof nper !== "number") {return nper;}
      const pmt = evalNumArg(ctx, args[2]);
      if (typeof pmt !== "number") {return pmt;}
      const pv = evalNumArg(ctx, args[3], 0);
      if (typeof pv !== "number") {return pv;}
      const tp = evalNumArg(ctx, args[4], 0);
      if (typeof tp !== "number") {return tp;}
      const type = tp === 0 ? 0 : 1;
      if (rate === 0) {return numVal(-pv - pmt * nper);}
      const pvif = (1 + rate) ** nper;
      return numVal(-pv * pvif - pmt * (1 + rate * type) * ((pvif - 1) / rate));
    }
    case "NPV": {
      if (args.length < 2) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      if (rate === -1) {return errVal("#DIV/0!");}
      let sum = 0;
      let t = 1;
      for (let i = 1; i < args.length; i++) {
        const err = forEachArgScalar(ctx, args[i]!, (v, fromRange) => {
          if (v.kind === "empty" || (fromRange && (v.kind === "string" || v.kind === "bool"))) {
            return;
          }
          const cf = coerceToNumber(v);
          if (typeof cf !== "number") {return cf;}
          sum += cf / (1 + rate) ** t;
          t++;
        });
        if (err) {return err;}
      }
      return numVal(sum);
    }
    case "IRR": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const cfs: Array<number> = [];
      const err = forEachArgScalar(ctx, args[0]!, (v, fromRange) => {
        if (v.kind === "empty" || (fromRange && (v.kind === "string" || v.kind === "bool"))) {
          return;
        }
        const n = coerceToNumber(v);
        if (typeof n !== "number") {return n;}
        cfs.push(n);
      });
      if (err) {return err;}
      if (cfs.length === 0) {return errVal("#NUM!");}
      const guessVal = evalNumArg(ctx, args[1], 0.1);
      if (typeof guessVal !== "number") {return guessVal;}
      let rate: number = guessVal;
      for (let iter = 0; iter < 100; iter++) {
        let f = 0;
        let df = 0;
        for (let t = 0; t < cfs.length; t++) {
          const denom = (1 + rate) ** t;
          f += cfs[t]! / denom;
          if (t > 0) {df -= (t * cfs[t]!) / ((1 + rate) * denom);}
        }
        if (Math.abs(f) < 1e-12) {return numVal(rate);}
        if (Math.abs(df) < 1e-18) {break;}
        const next = rate - f / df;
        if (!Number.isFinite(next)) {return errVal("#NUM!");}
        if (Math.abs(next - rate) < 1e-12) {return numVal(next);}
        rate = next;
      }
      return errVal("#NUM!");
    }
    case "RATE": {
      if (args.length < 3 || args.length > 6) {return errVal("#VALUE!");}
      const nper = evalNumArg(ctx, args[0]);
      if (typeof nper !== "number") {return nper;}
      const pmt = evalNumArg(ctx, args[1]);
      if (typeof pmt !== "number") {return pmt;}
      const pv = evalNumArg(ctx, args[2]);
      if (typeof pv !== "number") {return pv;}
      const fv = evalNumArg(ctx, args[3], 0);
      if (typeof fv !== "number") {return fv;}
      const tp = evalNumArg(ctx, args[4], 0);
      if (typeof tp !== "number") {return tp;}
      const type = tp === 0 ? 0 : 1;
      const guessRate = evalNumArg(ctx, args[5], 0.1);
      if (typeof guessRate !== "number") {return guessRate;}
      let rate: number = guessRate;
      if (nper <= 0) {return errVal("#NUM!");}
      for (let iter = 0; iter < 100; iter++) {
        let y: number;
        let dy: number;
        if (Math.abs(rate) < 1e-9) {
          y = pv * (1 + nper * rate) + pmt * (1 + rate * type) * nper + fv;
          dy = pv * nper + pmt * nper * (nper - 1 + 2 * type) / 2;
        } else {
          const f = (1 + rate) ** nper;
          const df = nper * (1 + rate) ** (nper - 1);
          const ann = (f - 1) / rate;
          const dAnn = (df * rate - (f - 1)) / (rate * rate);
          y = pv * f + pmt * (1 + rate * type) * ann + fv;
          dy = pv * df + pmt * (type * ann + (1 + rate * type) * dAnn);
        }
        if (Math.abs(y) < 1e-12) {return numVal(rate);}
        if (Math.abs(dy) < 1e-18) {break;}
        const next = rate - y / dy;
        if (!Number.isFinite(next)) {return errVal("#NUM!");}
        if (Math.abs(next - rate) < 1e-12) {return numVal(next);}
        rate = next;
      }
      return errVal("#NUM!");
    }
    case "NPER": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      const pmt = evalNumArg(ctx, args[1]);
      if (typeof pmt !== "number") {return pmt;}
      const pv = evalNumArg(ctx, args[2]);
      if (typeof pv !== "number") {return pv;}
      const fv = evalNumArg(ctx, args[3], 0);
      if (typeof fv !== "number") {return fv;}
      const tp = evalNumArg(ctx, args[4], 0);
      if (typeof tp !== "number") {return tp;}
      const type = tp === 0 ? 0 : 1;
      if (rate === 0) {
        return pmt === 0 ? errVal("#DIV/0!") : numVal(-(pv + fv) / pmt);
      }
      if (1 + rate <= 0) {return errVal("#NUM!");}
      const z = (pmt * (1 + rate * type)) / rate;
      const num = z - fv;
      const den = pv + z;
      if (den === 0) {return errVal("#NUM!");}
      const ratio = num / den;
      if (ratio <= 0) {return errVal("#NUM!");}
      return numVal(Math.log(ratio) / Math.log(1 + rate));
    }

    // ================= EXCEL 365 DYNAMIC ARRAYS & LAMBDA =================
    case "LET": {
      if (args.length < 3 || args.length % 2 === 0) {return errVal("#VALUE!");}
      const scope = new Map<string, FormulaValue>();
      ctx.pushScope(scope);
      try {
        for (let i = 0; i < args.length - 1; i += 2) {
          const nameAst = args[i]!;
          if (nameAst.type !== "name") {return errVal("#VALUE!");}
          const val = ctx.evalExpr(args[i + 1]!);
          scope.set(nameAst.name.toUpperCase(), val);
        }
        return ctx.evalExpr(args.at(-1)!);
      } finally {
        ctx.popScope();
      }
    }
    case "LAMBDA": {
      if (args.length < 1) {return errVal("#VALUE!");}
      const params: Array<string> = [];
      for (let i = 0; i < args.length - 1; i++) {
        const pAst = args[i]!;
        if (pAst.type !== "name") {return errVal("#VALUE!");}
        params.push(pAst.name.toUpperCase());
      }
      return {
        kind: "lambda",
        params,
        body: args.at(-1)!,
        closure: ctx.captureScope(),
        sheet: ctx.currentSheet,
      };
    }
    case "ISOMITTED": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      return boolVal(ctx.isOmittedArg(args[0]!));
    }
    case "MAP": {
      if (args.length < 2) {return errVal("#VALUE!");}
      const fnVal = resolveCallableArg(ctx, args.at(-1)!);
      if (fnVal.kind === "error") {return fnVal;}
      const mats: Array<ArrayVal> = [];
      let maxRows = 1;
      let maxCols = 1;
      for (let i = 0; i < args.length - 1; i++) {
        const av = toArrayValue(ctx, args[i]!, true);
        if (av.kind === "error") {return av;}
        mats.push(av);
        if (av.rows > maxRows) {maxRows = av.rows;}
        if (av.cols > maxCols) {maxCols = av.cols;}
      }
      for (const m of mats) {
        if ((m.rows !== 1 && m.rows !== maxRows) || (m.cols !== 1 && m.cols !== maxCols)) {
          return errVal("#VALUE!");
        }
      }
      if (maxRows * maxCols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(maxRows * maxCols);
      const callArgs: Array<FormulaValue> = new Array<FormulaValue>(mats.length);
      for (let r = 0; r < maxRows; r++) {
        for (let c = 0; c < maxCols; c++) {
          for (let k = 0; k < mats.length; k++) {
            const m = mats[k]!;
            const mr = m.rows === 1 ? 0 : r;
            const mc = m.cols === 1 ? 0 : c;
            callArgs[k] = m.items[mr * m.cols + mc] ?? EMPTY_VAL;
          }
          out[r * maxCols + c] = asScalar(invokeCallable(ctx, fnVal, callArgs));
          if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
        }
      }
      return arrVal(maxRows, maxCols, out);
    }
    case "REDUCE": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const hasInit = args.length === 3;
      const fnVal = resolveCallableArg(ctx, args.at(-1)!);
      if (fnVal.kind === "error") {return fnVal;}
      const arrAst = hasInit ? args[1]! : args[0]!;
      const arr = toArrayValue(ctx, arrAst, true);
      if (arr.kind === "error") {return arr;}
      if (!hasInit) {
        if (arr.items.length === 0) {return errVal("#CALC!");}
        let acc: FormulaValue = arr.items[0]!;
        for (let i = 1; i < arr.items.length; i++) {
          acc = invokeCallable(ctx, fnVal, [acc, arr.items[i]!]);
          if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
        }
        return acc;
      }
      let acc: FormulaValue = ctx.evalExpr(args[0]!);
      for (const item of arr.items) {
        acc = invokeCallable(ctx, fnVal, [acc, item]);
        if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
      }
      return acc;
    }
    case "SCAN": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const hasInit = args.length === 3;
      const fnVal = resolveCallableArg(ctx, args.at(-1)!);
      if (fnVal.kind === "error") {return fnVal;}
      const arrAst = hasInit ? args[1]! : args[0]!;
      const arr = toArrayValue(ctx, arrAst, true);
      if (arr.kind === "error") {return arr;}
      let acc: FormulaValue = hasInit ? ctx.evalExpr(args[0]!) : EMPTY_VAL;
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(arr.items.length);
      for (let i = 0; i < arr.items.length; i++) {
        acc = invokeCallable(ctx, fnVal, [acc, arr.items[i]!]);
        if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
        out[i] = asScalar(acc);
      }
      return arrVal(arr.rows, arr.cols, out);
    }
    case "BYROW": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const arr = toArrayValue(ctx, args[0]!, true);
      if (arr.kind === "error") {return arr;}
      const fnVal = resolveCallableArg(ctx, args[1]!);
      if (fnVal.kind === "error") {return fnVal;}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(arr.rows);
      for (let r = 0; r < arr.rows; r++) {
        const rowSlice = arr.items.slice(r * arr.cols, (r + 1) * arr.cols);
        const res = invokeCallable(ctx, fnVal, [arrVal(1, arr.cols, rowSlice)]);
        if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
        if (res.kind === "array" && res.items.length > 1) {return errVal("#CALC!");}
        out[r] = asScalar(res);
      }
      return arrVal(arr.rows, 1, out);
    }
    case "BYCOL": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const arr = toArrayValue(ctx, args[0]!, true);
      if (arr.kind === "error") {return arr;}
      const fnVal = resolveCallableArg(ctx, args[1]!);
      if (fnVal.kind === "error") {return fnVal;}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(arr.cols);
      for (let c = 0; c < arr.cols; c++) {
        const colSlice: Array<FormulaScalar> = new Array<FormulaScalar>(arr.rows);
        for (let r = 0; r < arr.rows; r++) {
          colSlice[r] = arr.items[r * arr.cols + c] ?? EMPTY_VAL;
        }
        const res = invokeCallable(ctx, fnVal, [arrVal(arr.rows, 1, colSlice)]);
        if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
        if (res.kind === "array" && res.items.length > 1) {return errVal("#CALC!");}
        out[c] = asScalar(res);
      }
      return arrVal(1, arr.cols, out);
    }
    case "MAKEARRAY": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const rArg = evalNumArg(ctx, args[0]);
      if (typeof rArg !== "number") {return rArg;}
      const cArg = evalNumArg(ctx, args[1]);
      if (typeof cArg !== "number") {return cArg;}
      const rows = Math.trunc(rArg);
      const cols = Math.trunc(cArg);
      if (rows < 1 || cols < 1 || rows > EXCEL_MAX_ROWS || cols > EXCEL_MAX_COLS) {
        return errVal("#VALUE!");
      }
      if (rows * cols > MAX_ARRAY_CELLS) {
        return errVal("#NUM!");
      }
      const fnVal = resolveCallableArg(ctx, args[2]!);
      if (fnVal.kind === "error") {return fnVal;}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          out[r * cols + c] = asScalar(invokeCallable(ctx, fnVal, [numVal(r + 1), numVal(c + 1)]));
          if (ctx.isEvalTimedOut?.()) {return errVal("#CALC!");}
        }
      }
      return arrVal(rows, cols, out);
    }
    case "SEQUENCE": {
      if (args.length < 1 || args.length > 4) {return errVal("#VALUE!");}
      const rArg = evalNumArg(ctx, args[0]);
      if (typeof rArg !== "number") {return rArg;}
      const cArg = evalNumArg(ctx, args[1], 1);
      if (typeof cArg !== "number") {return cArg;}
      const startArg = evalNumArg(ctx, args[2], 1);
      if (typeof startArg !== "number") {return startArg;}
      const stepArg = evalNumArg(ctx, args[3], 1);
      if (typeof stepArg !== "number") {return stepArg;}
      const rows = Math.trunc(rArg);
      const cols = Math.trunc(cArg);
      if (rows < 1 || cols < 1) {return errVal("#CALC!");}
      if (rows > EXCEL_MAX_ROWS || cols > EXCEL_MAX_COLS || rows * cols > MAX_ARRAY_CELLS) {
        return errVal("#NUM!");
      }
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
      for (let i = 0; i < items.length; i++) {
        items[i] = numVal(startArg + i * stepArg);
      }
      return arrVal(rows, cols, items);
    }
    case "FILTER": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const inc = toArrayValue(ctx, args[1]!);
      if (inc.kind === "error") {return inc;}
      if (inc.cols === 1 && inc.rows === data.rows) {
        const out: Array<FormulaScalar> = [];
        let matchedRows = 0;
        for (let r = 0; r < data.rows; r++) {
          const cond = inc.items[r] ?? EMPTY_VAL;
          if (cond.kind === "error") {return cond;}
          const b = coerceToBool(cond);
          if (typeof b !== "boolean") {return b;}
          if (b) {
            matchedRows++;
            for (let c = 0; c < data.cols; c++) {
              out.push(data.items[r * data.cols + c] ?? EMPTY_VAL);
            }
          }
        }
        if (matchedRows === 0) {
          return args[2] ? ctx.evalExpr(args[2]) : errVal("#CALC!");
        }
        return arrVal(matchedRows, data.cols, out);
      }
      if (inc.rows === 1 && inc.cols === data.cols) {
        const keepCols: Array<number> = [];
        for (let c = 0; c < data.cols; c++) {
          const cond = inc.items[c] ?? EMPTY_VAL;
          if (cond.kind === "error") {return cond;}
          const b = coerceToBool(cond);
          if (typeof b !== "boolean") {return b;}
          if (b) {keepCols.push(c);}
        }
        if (keepCols.length === 0) {
          return args[2] ? ctx.evalExpr(args[2]) : errVal("#CALC!");
        }
        const out: Array<FormulaScalar> = [];
        for (let r = 0; r < data.rows; r++) {
          for (const c of keepCols) {
            out.push(data.items[r * data.cols + c] ?? EMPTY_VAL);
          }
        }
        return arrVal(data.rows, keepCols.length, out);
      }
      return errVal("#VALUE!");
    }
    case "SORT": {
      if (args.length < 1 || args.length > 4) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const sortIdx = evalNumArg(ctx, args[1], 1);
      if (typeof sortIdx !== "number") {return sortIdx;}
      const sortOrder = evalNumArg(ctx, args[2], 1);
      if (typeof sortOrder !== "number") {return sortOrder;}
      const byColRaw = args[3] ? coerceToBool(asScalar(ctx.evalExpr(args[3]))) : false;
      if (typeof byColRaw !== "boolean") {return byColRaw;}
      const kIdx = Math.trunc(sortIdx) - 1;
      const order = Math.trunc(sortOrder);
      if (order !== 1 && order !== -1) {return errVal("#VALUE!");}

      if (!byColRaw) {
        if (kIdx < 0 || kIdx >= data.cols) {return errVal("#VALUE!");}
        const rowIndices = Array.from({ length: data.rows }, (_, i) => i);
        rowIndices.sort((a, b) =>
          compareScalarsForSort(
            data.items[a * data.cols + kIdx] ?? EMPTY_VAL,
            data.items[b * data.cols + kIdx] ?? EMPTY_VAL,
            order,
          ),
        );
        const out: Array<FormulaScalar> = new Array<FormulaScalar>(data.rows * data.cols);
        for (let r = 0; r < data.rows; r++) {
          const srcR = rowIndices[r]!;
          for (let c = 0; c < data.cols; c++) {
            out[r * data.cols + c] = data.items[srcR * data.cols + c] ?? EMPTY_VAL;
          }
        }
        return arrVal(data.rows, data.cols, out);
      }

      if (kIdx < 0 || kIdx >= data.rows) {return errVal("#VALUE!");}
      const colIndices = Array.from({ length: data.cols }, (_, i) => i);
      colIndices.sort((a, b) =>
        compareScalarsForSort(
          data.items[kIdx * data.cols + a] ?? EMPTY_VAL,
          data.items[kIdx * data.cols + b] ?? EMPTY_VAL,
          order,
        ),
      );
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(data.rows * data.cols);
      for (let r = 0; r < data.rows; r++) {
        for (let c = 0; c < data.cols; c++) {
          out[r * data.cols + c] = data.items[r * data.cols + colIndices[c]!] ?? EMPTY_VAL;
        }
      }
      return arrVal(data.rows, data.cols, out);
    }
    case "SORTBY": {
      if (args.length < 2) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const specs: Array<{ arr: ArrayVal; order: number }> = [];
      let i = 1;
      while (i < args.length) {
        const byArr = toArrayValue(ctx, args[i]!);
        if (byArr.kind === "error") {return byArr;}
        let order = 1;
        if (i + 1 < args.length) {
          const ordN = evalNumArg(ctx, args[i + 1]);
          if (typeof ordN !== "number") {return ordN;}
          order = Math.trunc(ordN);
          if (order !== 1 && order !== -1) {return errVal("#VALUE!");}
          i += 2;
        } else {
          i += 1;
        }
        specs.push({ arr: byArr, order });
      }
      const firstBy = specs[0]!.arr;
      const byRows = firstBy.rows === data.rows && (firstBy.cols === 1 || data.rows === 1);
      if (byRows || (firstBy.rows === data.rows && data.rows > 1)) {
        for (const s of specs) {
          if (s.arr.rows !== data.rows) {return errVal("#VALUE!");}
        }
        const indices = Array.from({ length: data.rows }, (_, idx) => idx);
        indices.sort((a, b) => {
          for (const s of specs) {
            const cmp = compareScalarsForSort(
              s.arr.items[a * s.arr.cols] ?? EMPTY_VAL,
              s.arr.items[b * s.arr.cols] ?? EMPTY_VAL,
              s.order,
            );
            if (cmp !== 0) {return cmp;}
          }
          return 0;
        });
        const out: Array<FormulaScalar> = new Array<FormulaScalar>(data.rows * data.cols);
        for (let r = 0; r < data.rows; r++) {
          const srcR = indices[r]!;
          for (let c = 0; c < data.cols; c++) {
            out[r * data.cols + c] = data.items[srcR * data.cols + c] ?? EMPTY_VAL;
          }
        }
        return arrVal(data.rows, data.cols, out);
      }
      for (const s of specs) {
        if (s.arr.cols !== data.cols) {return errVal("#VALUE!");}
      }
      const indices = Array.from({ length: data.cols }, (_, idx) => idx);
      indices.sort((a, b) => {
        for (const s of specs) {
          const cmp = compareScalarsForSort(
            s.arr.items[a] ?? EMPTY_VAL,
            s.arr.items[b] ?? EMPTY_VAL,
            s.order,
          );
          if (cmp !== 0) {return cmp;}
        }
        return 0;
      });
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(data.rows * data.cols);
      for (let r = 0; r < data.rows; r++) {
        for (let c = 0; c < data.cols; c++) {
          out[r * data.cols + c] = data.items[r * data.cols + indices[c]!] ?? EMPTY_VAL;
        }
      }
      return arrVal(data.rows, data.cols, out);
    }
    case "UNIQUE": {
      if (args.length < 1 || args.length > 3) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const byColRaw = args[1] ? coerceToBool(asScalar(ctx.evalExpr(args[1]))) : false;
      if (typeof byColRaw !== "boolean") {return byColRaw;}
      const exactlyOnceRaw = args[2] ? coerceToBool(asScalar(ctx.evalExpr(args[2]))) : false;
      if (typeof exactlyOnceRaw !== "boolean") {return exactlyOnceRaw;}

      const counts = new Map<string, number>();
      const orderKeys: Array<{ key: string; idx: number }> = [];
      const outerLen = byColRaw ? data.cols : data.rows;
      const innerLen = byColRaw ? data.rows : data.cols;

      for (let o = 0; o < outerLen; o++) {
        let key = "";
        for (let i = 0; i < innerLen; i++) {
          const sc = byColRaw
            ? (data.items[i * data.cols + o] ?? EMPTY_VAL)
            : (data.items[o * data.cols + i] ?? EMPTY_VAL);
          key += scalarUniqueKey(sc);
          if (i + 1 < innerLen) {key += "\u0001";}
        }
        const prev = counts.get(key) ?? 0;
        if (prev === 0) {
          orderKeys.push({ key, idx: o });
        }
        counts.set(key, prev + 1);
      }

      const kept: Array<number> = [];
      for (const e of orderKeys) {
        if (!exactlyOnceRaw || counts.get(e.key) === 1) {
          kept.push(e.idx);
        }
      }
      if (kept.length === 0) {return errVal("#CALC!");}

      if (!byColRaw) {
        const out: Array<FormulaScalar> = new Array<FormulaScalar>(kept.length * data.cols);
        for (let r = 0; r < kept.length; r++) {
          const srcR = kept[r]!;
          for (let c = 0; c < data.cols; c++) {
            out[r * data.cols + c] = data.items[srcR * data.cols + c] ?? EMPTY_VAL;
          }
        }
        return arrVal(kept.length, data.cols, out);
      }
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(data.rows * kept.length);
      for (let r = 0; r < data.rows; r++) {
        for (let c = 0; c < kept.length; c++) {
          out[r * kept.length + c] = data.items[r * data.cols + kept[c]!] ?? EMPTY_VAL;
        }
      }
      return arrVal(data.rows, kept.length, out);
    }
    case "TAKE":
    case "DROP": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const rArg = args[1] && !isOmittedEmpty(args[1]) ? evalNumArg(ctx, args[1]) : undefined;
      if (typeof rArg === "object") {return rArg;}
      const cArg = args[2] && !isOmittedEmpty(args[2]) ? evalNumArg(ctx, args[2]) : undefined;
      if (typeof cArg === "object") {return cArg;}

      const [rStart, rEnd] = sliceBounds(data.rows, rArg, fnName === "TAKE");
      const [cStart, cEnd] = sliceBounds(data.cols, cArg, fnName === "TAKE");
      const outRows = rEnd - rStart;
      const outCols = cEnd - cStart;
      if (outRows <= 0 || outCols <= 0) {return errVal("#CALC!");}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(outRows * outCols);
      for (let r = 0; r < outRows; r++) {
        for (let c = 0; c < outCols; c++) {
          out[r * outCols + c] = data.items[(rStart + r) * data.cols + (cStart + c)] ?? EMPTY_VAL;
        }
      }
      return arrVal(outRows, outCols, out);
    }
    case "HSTACK":
    case "VSTACK": {
      if (args.length < 1) {return errVal("#VALUE!");}
      const parts: Array<ArrayVal> = [];
      for (const a of args) {
        const av = toArrayValue(ctx, a);
        if (av.kind === "error") {return av;}
        parts.push(av);
      }
      const naScalar = errVal("#N/A");
      if (fnName === "HSTACK") {
        let maxRows = 0;
        let totalCols = 0;
        for (const p of parts) {
          if (p.rows > maxRows) {maxRows = p.rows;}
          totalCols += p.cols;
        }
        if (maxRows * totalCols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        const out: Array<FormulaScalar> = new Array<FormulaScalar>(maxRows * totalCols);
        for (let r = 0; r < maxRows; r++) {
          let cOffset = 0;
          for (const p of parts) {
            for (let c = 0; c < p.cols; c++) {
              out[r * totalCols + cOffset + c] =
                r < p.rows ? (p.items[r * p.cols + c] ?? EMPTY_VAL) : naScalar;
            }
            cOffset += p.cols;
          }
        }
        return arrVal(maxRows, totalCols, out);
      }
      let totalRows = 0;
      let maxCols = 0;
      for (const p of parts) {
        totalRows += p.rows;
        if (p.cols > maxCols) {maxCols = p.cols;}
      }
      if (totalRows * maxCols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(totalRows * maxCols);
      let rOffset = 0;
      for (const p of parts) {
        for (let r = 0; r < p.rows; r++) {
          for (let c = 0; c < maxCols; c++) {
            out[(rOffset + r) * maxCols + c] =
              c < p.cols ? (p.items[r * p.cols + c] ?? EMPTY_VAL) : naScalar;
          }
        }
        rOffset += p.rows;
      }
      return arrVal(totalRows, maxCols, out);
    }
    case "CHOOSECOLS":
    case "CHOOSEROWS": {
      if (args.length < 2) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const indices: Array<number> = [];
      const limit = fnName === "CHOOSECOLS" ? data.cols : data.rows;
      for (let i = 1; i < args.length; i++) {
        const n = evalNumArg(ctx, args[i]);
        if (typeof n !== "number") {return n;}
        const k = Math.trunc(n);
        if (k === 0 || Math.abs(k) > limit) {return errVal("#VALUE!");}
        indices.push(k > 0 ? k - 1 : limit + k);
      }
      if (fnName === "CHOOSECOLS") {
        if (data.rows * indices.length > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        const out: Array<FormulaScalar> = new Array<FormulaScalar>(data.rows * indices.length);
        for (let r = 0; r < data.rows; r++) {
          for (let c = 0; c < indices.length; c++) {
            out[r * indices.length + c] = data.items[r * data.cols + indices[c]!] ?? EMPTY_VAL;
          }
        }
        return arrVal(data.rows, indices.length, out);
      }
      if (indices.length * data.cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const out: Array<FormulaScalar> = new Array<FormulaScalar>(indices.length * data.cols);
      for (let r = 0; r < indices.length; r++) {
        const srcR = indices[r]!;
        for (let c = 0; c < data.cols; c++) {
          out[r * data.cols + c] = data.items[srcR * data.cols + c] ?? EMPTY_VAL;
        }
      }
      return arrVal(indices.length, data.cols, out);
    }
    case "TOCOL":
    case "TOROW": {
      if (args.length < 1 || args.length > 3) {return errVal("#VALUE!");}
      const data = toArrayValue(ctx, args[0]!);
      if (data.kind === "error") {return data;}
      const ignoreArg = evalNumArg(ctx, args[1], 0);
      if (typeof ignoreArg !== "number") {return ignoreArg;}
      const ignore = Math.trunc(ignoreArg);
      if (ignore < 0 || ignore > 3) {return errVal("#VALUE!");}
      const byCol = args[2] ? coerceToBool(asScalar(ctx.evalExpr(args[2]))) : false;
      if (typeof byCol !== "boolean") {return byCol;}
      const out: Array<FormulaScalar> = [];
      if (byCol) {
        for (let c = 0; c < data.cols; c++) {
          for (let r = 0; r < data.rows; r++) {
            const sc = data.items[r * data.cols + c] ?? EMPTY_VAL;
            if ((ignore === 1 || ignore === 3) && sc.kind === "empty") {continue;}
            if ((ignore === 2 || ignore === 3) && sc.kind === "error") {continue;}
            out.push(sc);
          }
        }
      } else {
        for (const sc of data.items) {
          if ((ignore === 1 || ignore === 3) && sc.kind === "empty") {continue;}
          if ((ignore === 2 || ignore === 3) && sc.kind === "error") {continue;}
          out.push(sc);
        }
      }
      if (out.length === 0) {return errVal("#CALC!");}
      return fnName === "TOCOL" ? arrVal(out.length, 1, out) : arrVal(1, out.length, out);
    }
    case "TEXTSPLIT": {
      if (args.length < 2 || args.length > 6) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const colDelims = extractDelimiterList(ctx, args[1]);
      if ("kind" in colDelims) {return colDelims;}
      const rowDelims = extractDelimiterList(ctx, args[2]);
      if ("kind" in rowDelims) {return rowDelims;}
      if (colDelims.length === 0 && rowDelims.length === 0) {return errVal("#VALUE!");}
      const ignoreEmpty = args[3] ? coerceToBool(asScalar(ctx.evalExpr(args[3]))) : false;
      if (typeof ignoreEmpty !== "boolean") {return ignoreEmpty;}
      const matchMode = evalNumArg(ctx, args[4], 0);
      if (typeof matchMode !== "number") {return matchMode;}
      const caseInsensitive = Math.trunc(matchMode) === 1;
      const padWith = args[5] && !isOmittedEmpty(args[5])
        ? asScalar(ctx.evalExpr(args[5]))
        : errVal("#N/A");

      let rowParts =
        rowDelims.length > 0 ? splitByDelims(text, rowDelims, caseInsensitive) : [text];
      if (ignoreEmpty) {
        rowParts = rowParts.filter((s) => s.length > 0);
      }
      const gridRows: Array<Array<string>> = [];
      let maxCols = 0;
      for (const rp of rowParts) {
        let cols = colDelims.length > 0 ? splitByDelims(rp, colDelims, caseInsensitive) : [rp];
        if (ignoreEmpty) {
          cols = cols.filter((s) => s.length > 0);
        }
        if (cols.length > maxCols) {maxCols = cols.length;}
        gridRows.push(cols);
      }
      if (gridRows.length === 0 || maxCols === 0) {return errVal("#CALC!");}
      if (gridRows.length * maxCols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(gridRows.length * maxCols);
      for (let r = 0; r < gridRows.length; r++) {
        const row = gridRows[r]!;
        for (let c = 0; c < maxCols; c++) {
          items[r * maxCols + c] = c < row.length ? strVal(row[c]!) : padWith;
        }
      }
      return arrVal(gridRows.length, maxCols, items);
    }
    case "TEXTBEFORE":
    case "TEXTAFTER": {
      if (args.length < 2 || args.length > 6) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const delim = evalStrArg(ctx, args[1]);
      if (typeof delim !== "string") {return delim;}
      const instNum = evalNumArg(ctx, args[2], 1);
      if (typeof instNum !== "number") {return instNum;}
      const inst = Math.trunc(instNum);
      if (inst === 0) {return errVal("#VALUE!");}
      const matchMode = evalNumArg(ctx, args[3], 0);
      if (typeof matchMode !== "number") {return matchMode;}
      const caseInsensitive = Math.trunc(matchMode) === 1;
      const matchEnd = evalNumArg(ctx, args[4], 0);
      if (typeof matchEnd !== "number") {return matchEnd;}
      const allowEnd = Math.trunc(matchEnd) === 1;
      const notFoundVal = () =>
        args[5] && !isOmittedEmpty(args[5]) ? ctx.evalExpr(args[5]) : errVal("#N/A");

      if (delim.length === 0) {
        return fnName === "TEXTBEFORE"
          ? strVal(inst > 0 ? "" : text)
          : strVal(inst > 0 ? text : "");
      }
      const hay = caseInsensitive ? text.toLowerCase() : text;
      const ndl = caseInsensitive ? delim.toLowerCase() : delim;
      const positions: Array<number> = [];
      let pos = 0;
      while (pos <= hay.length) {
        const found = hay.indexOf(ndl, pos);
        if (found === -1) {break;}
        positions.push(found);
        pos = found + ndl.length;
      }
      const targetIdx = inst > 0 ? inst - 1 : positions.length + inst;
      if (targetIdx < 0 || targetIdx >= positions.length) {
        if (allowEnd) {
          if (inst > 0) {
            return strVal(fnName === "TEXTBEFORE" ? text : "");
          }
          return strVal(fnName === "TEXTBEFORE" ? "" : text);
        }
        return notFoundVal();
      }
      const splitAt = positions[targetIdx]!;
      return fnName === "TEXTBEFORE"
        ? strVal(text.slice(0, splitAt))
        : strVal(text.slice(splitAt + delim.length));
    }

    default: {
      const handler = getExternalFnDispatch().get(fnName);
      if (handler === undefined) {return errVal("#NAME?");}
      return handler(ctx, fnName, args) ?? errVal("#NAME?");
    }
  }
}

export function toArrayValue(
  ctx: EvalContext,
  ast: FormulaAST,
  allowScalarError = false,
): ArrayVal | ErrorVal {
  const ref = ctx.resolveRef(ast);
  if (ref) {
    if ("kind" in ref) {return ref;}
    const cr = clampRange(ctx, ref);
    const rows = Math.max(0, cr.r1 - cr.r0 + 1);
    const cols = Math.max(0, cr.c1 - cr.c0 + 1);
    if (rows * cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
    const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
    let idx = 0;
    for (let r = cr.r0; r <= cr.r1; r++) {
      for (let c = cr.c0; c <= cr.c1; c++) {
        items[idx++] = ctx.getCellScalar(cr.sheetStart, r, c);
      }
    }
    return arrVal(rows, cols, items);
  }
  const ev = ctx.evalExpr(ast);
  if (ev.kind === "error") {return allowScalarError ? arrVal(1, 1, [ev]) : ev;}
  if (ev.kind === "lambda") {return errVal("#VALUE!");}
  if (ev.kind === "array") {return ev;}
  return arrVal(1, 1, [ev]);
}

function compareScalarsForSort(a: FormulaScalar, b: FormulaScalar, order: number): number {
  const aEmpty = a.kind === "empty";
  const bEmpty = b.kind === "empty";
  if (aEmpty && bEmpty) {return 0;}
  if (aEmpty) {return 1;}
  if (bEmpty) {return -1;}
  const cmp = compareScalars(a, b);
  if (typeof cmp !== "number") {
    return a.kind === "error" ? (b.kind === "error" ? 0 : 1) : -1;
  }
  return order >= 0 ? cmp : -cmp;
}

function scalarUniqueKey(s: FormulaScalar): string {
  switch (s.kind) {
    case "empty":
      return "E:";
    case "number":
      return `N:${s.value}`;
    case "bool":
      return `B:${s.value ? 1 : 0}`;
    case "string":
      return `S:${s.value.toLowerCase()}`;
    case "error":
      return `X:${s.code}`;
  }
}

export function isOmittedEmpty(ast: FormulaAST): boolean {
  return ast.type === "lit" && ast.val.kind === "empty";
}

function sliceBounds(dimLen: number, countArg: number | undefined, isTake: boolean): [number, number] {
  if (countArg === undefined) {return [0, dimLen];}
  const k = Math.trunc(countArg);
  if (isTake) {
    if (k === 0) {return [0, 0];}
    if (k > 0) {return [0, Math.min(k, dimLen)];}
    return [Math.max(0, dimLen + k), dimLen];
  }
  if (k === 0) {return [0, dimLen];}
  if (k > 0) {return [Math.min(k, dimLen), dimLen];}
  return [0, Math.max(0, dimLen + k)];
}

function extractDelimiterList(ctx: EvalContext, ast: FormulaAST | undefined): Array<string> | ErrorVal {
  if (!ast || isOmittedEmpty(ast)) {return [];}
  const av = toArrayValue(ctx, ast);
  if (av.kind === "error") {return av;}
  const out: Array<string> = [];
  for (const item of av.items) {
    if (item.kind === "empty") {continue;}
    const s = coerceToString(item);
    if (typeof s !== "string") {return s;}
    if (s.length > 0) {out.push(s);}
  }
  return out;
}

function splitByDelims(text: string, delims: ReadonlyArray<string>, caseInsensitive: boolean): Array<string> {
  if (delims.length === 0) {return [text];}
  const hay = caseInsensitive ? text.toLowerCase() : text;
  const ndls = caseInsensitive ? delims.map((d) => d.toLowerCase()) : delims;
  const out: Array<string> = [];
  let start = 0;
  let pos = 0;
  while (pos <= hay.length) {
    let bestIdx = -1;
    let bestLen = 0;
    for (const d of ndls) {
      if (hay.startsWith(d, pos) && d.length > bestLen) {
        bestIdx = pos;
        bestLen = d.length;
      }
    }
    if (bestIdx !== -1) {
      out.push(text.slice(start, bestIdx));
      pos = bestIdx + bestLen;
      start = pos;
    } else {
      pos++;
    }
  }
  out.push(text.slice(start));
  return out;
}
