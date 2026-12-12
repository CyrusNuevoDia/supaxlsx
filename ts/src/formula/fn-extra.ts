import { colIndexToLetters } from "../ooxml/cell-ref";
import {
  asScalar,
  coerceToBool,
  coerceToString,
  compareScalars,
  evalNumArg,
  evalStrArg,
  getMatrix,
  isOmittedEmpty,
  wildcardToRegExp,
} from "./functions";
import type { EvalContext } from "./functions";
import {
  EMPTY_VAL,
  MAX_ARRAY_CELLS,
  arrVal,
  errVal,
  numVal,
  strVal,
} from "./types";
import type {
  ErrorVal,
  FormulaAST,
  FormulaScalar,
  FormulaValue,
  LambdaVal,
} from "./types";

export const EXTRA_FN_NAMES: ReadonlyArray<string> = [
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

// ===========================================================================
// Shared helpers
// ===========================================================================

function hasWildcardChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 42 || ch === 63 || ch === 126) {
      return true;
    }
  }
  return false;
}

function isAsciiString(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) {return false;}
  }
  return true;
}

function equalsIgnoreCaseAscii(s: string, lowerTarget: string): boolean {
  const len = lowerTarget.length;
  if (s.length !== len) {return false;}
  for (let i = 0; i < len; i++) {
    let ch = s.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {ch += 32;}
    if (ch !== lowerTarget.charCodeAt(i)) {return false;}
  }
  return true;
}

function startsWithIgnoreCaseAscii(s: string, lowerPrefix: string): boolean {
  const len = lowerPrefix.length;
  if (s.length < len) {return false;}
  for (let i = 0; i < len; i++) {
    let ch = s.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {ch += 32;}
    if (ch !== lowerPrefix.charCodeAt(i)) {return false;}
  }
  return true;
}

const STR_KEY_CACHE_MAX = 4096;

function scalarGroupKeyCached(s: FormulaScalar, strCache: Map<string, string>): string {
  switch (s.kind) {
    case "empty":
      return "E:";
    case "number":
      return `N:${Object.is(s.value, -0) ? 0 : s.value}`;
    case "bool":
      return s.value ? "B:1" : "B:0";
    case "string": {
      const hit = strCache.get(s.value);
      if (hit !== undefined) {return hit;}
      const key = `S:${s.value.toLowerCase()}`;
      if (strCache.size < STR_KEY_CACHE_MAX) {
        strCache.set(s.value, key);
      }
      return key;
    }
    case "error":
      return `X:${s.code}`;
  }
}

function compareScalarsSort(a: FormulaScalar, b: FormulaScalar, asc: boolean): number {
  const aEmpty = a.kind === "empty";
  const bEmpty = b.kind === "empty";
  if (aEmpty && bEmpty) {
    return 0;
  }
  if (aEmpty) {
    return 1;
  }
  if (bEmpty) {
    return -1;
  }
  const cmp = compareScalars(a, b);
  if (typeof cmp !== "number") {
    return a.kind === "error" ? (b.kind === "error" ? 0 : 1) : -1;
  }
  return asc ? cmp : -cmp;
}

// ===========================================================================
// 1. Database Functions (DAVERAGE..DVARP)
// ===========================================================================

function buildDbCriterionPredicate(crit: FormulaScalar): (cell: FormulaScalar) => boolean {
  if (crit.kind === "empty") {
    return () => true;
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
  if (s.length === 0) {
    return () => true;
  }

  let op: string | null = null;
  let rest = s;
  if (s.startsWith(">=") || s.startsWith("<=") || s.startsWith("<>")) {
    op = s.slice(0, 2);
    rest = s.slice(2);
  } else if (s.startsWith(">") || s.startsWith("<") || s.startsWith("=")) {
    op = s.slice(0, 1);
    rest = s.slice(1);
  }

  if (op === "=" || op === "<>") {
    const wantEq = op === "=";
    if (rest.length === 0) {
      return wantEq ? (c) => c.kind === "empty" : (c) => c.kind !== "empty";
    }
    if (hasWildcardChars(rest)) {
      const rx = wildcardToRegExp(rest);
      return wantEq
        ? (c) => c.kind === "string" && rx.test(c.value)
        : (c) => !(c.kind === "string" && rx.test(c.value));
    }
    const trimmed = rest.trim();
    const parsedNum = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
    const isNum = Number.isFinite(parsedNum);
    const upper = trimmed.toUpperCase();
    const isBool = upper === "TRUE" || upper === "FALSE";
    const lower = rest.toLowerCase();
    const ascii = isAsciiString(lower);
    const matchStr = ascii
      ? (v: string): boolean => equalsIgnoreCaseAscii(v, lower)
      : (v: string): boolean => v.toLowerCase() === lower;

    if (isNum) {
      return wantEq
        ? (c) =>
            (c.kind === "number" && c.value === parsedNum) ||
            (c.kind === "string" && matchStr(c.value))
        : (c) =>
            !(
              (c.kind === "number" && c.value === parsedNum) ||
              (c.kind === "string" && matchStr(c.value))
            );
    }
    if (isBool) {
      const targetBool = upper === "TRUE";
      return wantEq
        ? (c) =>
            (c.kind === "bool" && c.value === targetBool) ||
            (c.kind === "string" && matchStr(c.value))
        : (c) =>
            !(
              (c.kind === "bool" && c.value === targetBool) ||
              (c.kind === "string" && matchStr(c.value))
            );
    }
    return wantEq
      ? (c) => c.kind === "string" && matchStr(c.value)
      : (c) => !(c.kind === "string" && matchStr(c.value));
  }

  if (op === ">" || op === ">=" || op === "<" || op === "<=") {
    const trimmed = rest.trim();
    const parsedNum = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
    if (Number.isFinite(parsedNum)) {
      if (op === ">") {return (c) => c.kind === "number" && c.value > parsedNum;}
      if (op === ">=") {return (c) => c.kind === "number" && c.value >= parsedNum;}
      if (op === "<") {return (c) => c.kind === "number" && c.value < parsedNum;}
      return (c) => c.kind === "number" && c.value <= parsedNum;
    }
    const lower = rest.toLowerCase();
    if (op === ">") {return (c) => c.kind === "string" && c.value.toLowerCase() > lower;}
    if (op === ">=") {return (c) => c.kind === "string" && c.value.toLowerCase() >= lower;}
    if (op === "<") {return (c) => c.kind === "string" && c.value.toLowerCase() < lower;}
    return (c) => c.kind === "string" && c.value.toLowerCase() <= lower;
  }

  // Plain string without operator: wildcard match or Excel case-insensitive prefix match
  if (hasWildcardChars(s)) {
    const rx = wildcardToRegExp(s);
    return (cell) => cell.kind === "string" && rx.test(cell.value);
  }
  const trimmed = s.trim();
  const parsedNum = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
  const lower = s.toLowerCase();
  const matchPrefix = isAsciiString(lower)
    ? (v: string): boolean => startsWithIgnoreCaseAscii(v, lower)
    : (v: string): boolean => v.toLowerCase().startsWith(lower);
  if (Number.isFinite(parsedNum)) {
    return (cell) =>
      (cell.kind === "number" && cell.value === parsedNum) ||
      (cell.kind === "string" && matchPrefix(cell.value));
  }
  return (cell) => cell.kind === "string" && matchPrefix(cell.value);
}

function evalDatabaseFn(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue {
  if (args.length !== 3) {
    return errVal("#VALUE!");
  }
  const db = getMatrix(ctx, args[0]!);
  if ("kind" in db) {
    return db;
  }
  if (db.rows < 2 || db.cols < 1) {
    return errVal("#VALUE!");
  }

  // Build header name -> column index map (first match wins, case-insensitive)
  const headerMap = new Map<string, number>();
  for (let c = 0; c < db.cols; c++) {
    const hs = coerceToString(db.get(0, c));
    if (typeof hs === "string") {
      const key = hs.trim().toLowerCase();
      if (key.length > 0 && !headerMap.has(key)) {
        headerMap.set(key, c);
      }
    }
  }

  // Resolve field column index (-1 allowed for DCOUNT / DCOUNTA when omitted)
  let fieldCol = -1;
  const fieldAst = args[1]!;
  if (isOmittedEmpty(fieldAst)) {
    if (fnName !== "DCOUNT" && fnName !== "DCOUNTA") {
      return errVal("#VALUE!");
    }
  } else {
    const fieldVal = asScalar(ctx.evalExpr(fieldAst));
    if (fieldVal.kind === "error") {
      return fieldVal;
    }
    if (fieldVal.kind === "empty") {
      if (fnName !== "DCOUNT" && fnName !== "DCOUNTA") {
        return errVal("#VALUE!");
      }
    } else if (fieldVal.kind === "number") {
      const idx = Math.trunc(fieldVal.value) - 1;
      if (idx < 0 || idx >= db.cols) {
        return errVal("#VALUE!");
      }
      fieldCol = idx;
    } else if (fieldVal.kind === "string") {
      const idx = headerMap.get(fieldVal.value.trim().toLowerCase());
      if (idx === undefined) {
        return errVal("#VALUE!");
      }
      fieldCol = idx;
    } else {
      return errVal("#VALUE!");
    }
  }

  const crit = getMatrix(ctx, args[2]!);
  if ("kind" in crit) {
    return crit;
  }
  if (crit.rows < 2 || crit.cols < 1) {
    return errVal("#VALUE!");
  }

  // Map each criteria column to its database column index (-1 if unmatched)
  const critDbCols: Array<number> = new Array<number>(crit.cols);
  for (let cc = 0; cc < crit.cols; cc++) {
    const hs = coerceToString(crit.get(0, cc));
    if (typeof hs === "string") {
      const key = hs.trim().toLowerCase();
      critDbCols[cc] = key.length > 0 ? (headerMap.get(key) ?? -1) : -1;
    } else {
      critDbCols[cc] = -1;
    }
  }

  // Precompile criteria rows (OR across rows, AND within row)
  interface CritClause {
    dbCol: number;
    pred: (cell: FormulaScalar) => boolean;
    computedBool?: boolean;
  }
  const critRows: Array<Array<CritClause>> = [];
  let matchAll = false;
  for (let cr = 1; cr < crit.rows; cr++) {
    const clauses: Array<CritClause> = [];
    let rowAlwaysFalse = false;
    for (let cc = 0; cc < crit.cols; cc++) {
      const cv = crit.get(cr, cc);
      if (cv.kind === "empty" || (cv.kind === "string" && cv.value.length === 0)) {
        continue;
      }
      const dbCol = critDbCols[cc]!;
      if (dbCol === -1) {
        // Computed criterion cell: truthy boolean matches, otherwise false
        const b = coerceToBool(cv);
        const boolVal = typeof b === "boolean" ? b : false;
        if (!boolVal) {
          rowAlwaysFalse = true;
          break;
        }
        // Always-true computed clause doesn't need to be checked per row
      } else {
        clauses.push({ dbCol, pred: buildDbCriterionPredicate(cv) });
      }
    }
    if (rowAlwaysFalse) {
      continue;
    }
    if (clauses.length === 0) {
      matchAll = true;
      break;
    }
    critRows.push(clauses);
  }

  const numCritRows = critRows.length;
  const rowMatches = (r: number): boolean => {
    if (matchAll) {return true;}
    for (let ci = 0; ci < numCritRows; ci++) {
      const clauses = critRows[ci]!;
      const cLen = clauses.length;
      let allTrue = true;
      for (let j = 0; j < cLen; j++) {
        const cl = clauses[j]!;
        if (!cl.pred(db.get(r, cl.dbCol))) {
          allTrue = false;
          break;
        }
      }
      if (allTrue) {return true;}
    }
    return false;
  };

  if (fnName === "DGET") {
    let foundRow = -1;
    for (let r = 1; r < db.rows; r++) {
      if (rowMatches(r)) {
        if (foundRow !== -1) {return errVal("#NUM!");}
        foundRow = r;
      }
    }
    if (foundRow === -1) {return errVal("#VALUE!");}
    return db.get(foundRow, fieldCol);
  }

  if (fnName === "DCOUNT") {
    let count = 0;
    if (fieldCol === -1) {
      for (let r = 1; r < db.rows; r++) {
        if (rowMatches(r)) {count++;}
      }
    } else {
      for (let r = 1; r < db.rows; r++) {
        if (rowMatches(r) && db.get(r, fieldCol).kind === "number") {count++;}
      }
    }
    return numVal(count);
  }

  if (fnName === "DCOUNTA") {
    let count = 0;
    if (fieldCol === -1) {
      for (let r = 1; r < db.rows; r++) {
        if (rowMatches(r)) {count++;}
      }
    } else {
      for (let r = 1; r < db.rows; r++) {
        if (rowMatches(r) && db.get(r, fieldCol).kind !== "empty") {count++;}
      }
    }
    return numVal(count);
  }

  if (fnName === "DSUM" || fnName === "DAVERAGE") {
    let sum = 0;
    let count = 0;
    for (let r = 1; r < db.rows; r++) {
      if (!rowMatches(r)) {continue;}
      const v = db.get(r, fieldCol);
      if (v.kind === "error") {return v;}
      if (v.kind === "number") {
        sum += v.value;
        count++;
      }
    }
    if (fnName === "DSUM") {return numVal(sum);}
    return count === 0 ? errVal("#DIV/0!") : numVal(sum / count);
  }

  if (fnName === "DMAX") {
    let best = Number.NEGATIVE_INFINITY;
    let count = 0;
    for (let r = 1; r < db.rows; r++) {
      if (!rowMatches(r)) {continue;}
      const v = db.get(r, fieldCol);
      if (v.kind === "error") {return v;}
      if (v.kind === "number") {
        if (v.value > best) {best = v.value;}
        count++;
      }
    }
    return numVal(count === 0 ? 0 : best);
  }

  if (fnName === "DMIN") {
    let best = Number.POSITIVE_INFINITY;
    let count = 0;
    for (let r = 1; r < db.rows; r++) {
      if (!rowMatches(r)) {continue;}
      const v = db.get(r, fieldCol);
      if (v.kind === "error") {return v;}
      if (v.kind === "number") {
        if (v.value < best) {best = v.value;}
        count++;
      }
    }
    return numVal(count === 0 ? 0 : best);
  }

  if (fnName === "DPRODUCT") {
    let prod = 1;
    let count = 0;
    for (let r = 1; r < db.rows; r++) {
      if (!rowMatches(r)) {continue;}
      const v = db.get(r, fieldCol);
      if (v.kind === "error") {return v;}
      if (v.kind === "number") {
        prod *= v.value;
        count++;
      }
    }
    return numVal(count === 0 ? 0 : prod);
  }

  // Variance / Stdev database functions (two-pass for numerical accuracy)
  const nums: Array<number> = [];
  let sum = 0;
  for (let r = 1; r < db.rows; r++) {
    if (!rowMatches(r)) {continue;}
    const v = db.get(r, fieldCol);
    if (v.kind === "error") {return v;}
    if (v.kind === "number") {
      nums.push(v.value);
      sum += v.value;
    }
  }

  switch (fnName) {
    case "DVAR":
    case "DSTDEV": {
      if (nums.length < 2) {
        return errVal("#DIV/0!");
      }
      const mean = sum / nums.length;
      let ss = 0;
      for (let i = 0; i < nums.length; i++) {
        const d = nums[i]! - mean;
        ss += d * d;
      }
      const v = ss / (nums.length - 1);
      return numVal(fnName === "DSTDEV" ? Math.sqrt(v) : v);
    }
    case "DVARP":
    case "DSTDEVP": {
      if (nums.length < 1) {
        return errVal("#DIV/0!");
      }
      const mean = sum / nums.length;
      let ss = 0;
      for (let i = 0; i < nums.length; i++) {
        const d = nums[i]! - mean;
        ss += d * d;
      }
      const v = ss / nums.length;
      return numVal(fnName === "DSTDEVP" ? Math.sqrt(v) : v);
    }
    default:
      return errVal("#NAME?");
  }
}

// ===========================================================================
// 3. Byte-oriented & East-Asian / Locale Text
// ===========================================================================

function utf8CodePointBytes(cp: number): number {
  // Excel DBCS byte width: ASCII and halfwidth Katakana are 1 byte; all other chars are 2 bytes.
  return cp <= 0x7f || (cp >= 0xff_61 && cp <= 0xff_9f) ? 1 : 2;
}

function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    bytes += utf8CodePointBytes(cp);
    i += cp > 0xff_ff ? 2 : 1;
  }
  return bytes;
}

function sliceLeftBytes(s: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  let bytes = 0;
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i)!;
    const w = utf8CodePointBytes(cp);
    if (bytes + w > maxBytes) {
      break;
    }
    bytes += w;
    i += cp > 0xff_ff ? 2 : 1;
  }
  return s.slice(0, i);
}

function sliceRightBytes(s: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  const starts: Array<number> = [];
  const widths: Array<number> = [];
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    starts.push(i);
    widths.push(utf8CodePointBytes(cp));
    i += cp > 0xff_ff ? 2 : 1;
  }
  let bytes = 0;
  let startIdx = s.length;
  for (let k = starts.length - 1; k >= 0; k--) {
    const w = widths[k]!;
    if (bytes + w > maxBytes) {
      break;
    }
    bytes += w;
    startIdx = starts[k]!;
  }
  return s.slice(startIdx);
}

function byteOffsetToCharIndex(s: string, targetByte: number): number {
  let bytes = 0;
  let i = 0;
  while (i < s.length && bytes < targetByte) {
    const cp = s.codePointAt(i)!;
    bytes += utf8CodePointBytes(cp);
    i += cp > 0xff_ff ? 2 : 1;
  }
  return i;
}

function wildcardToSearchRegExp(pattern: string): RegExp {
  let rx = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "~" && i + 1 < pattern.length) {
      const next = pattern[++i]!;
      rx += next.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    } else if (ch === "*") {
      rx += String.raw`[\s\S]*?`;
    } else if (ch === "?") {
      rx += String.raw`[\s\S]`;
    } else {
      rx += ch.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
    }
  }
  return new RegExp(rx, "i");
}

const FW_TO_HW_KANA: ReadonlyMap<string, string> = new Map([
  ["。", "｡"], ["「", "｢"], ["」", "｣"], ["、", "､"], ["・", "･"], ["ー", "ｰ"],
  ["ヲ", "ｦ"], ["ァ", "ｧ"], ["ィ", "ｨ"], ["ゥ", "ｩ"], ["ェ", "ｪ"], ["ォ", "ｫ"],
  ["ャ", "ｬ"], ["ュ", "ｭ"], ["ョ", "ｮ"], ["ッ", "ｯ"],
  ["ア", "ｱ"], ["イ", "ｲ"], ["ウ", "ｳ"], ["エ", "ｴ"], ["オ", "ｵ"],
  ["カ", "ｶ"], ["キ", "ｷ"], ["ク", "ｸ"], ["ケ", "ｹ"], ["コ", "ｺ"],
  ["サ", "ｻ"], ["シ", "ｼ"], ["ス", "ｽ"], ["セ", "ｾ"], ["ソ", "ｿ"],
  ["タ", "ﾀ"], ["チ", "ﾁ"], ["ツ", "ﾂ"], ["テ", "ﾃ"], ["ト", "ﾄ"],
  ["ナ", "ﾅ"], ["ニ", "ﾆ"], ["ヌ", "ﾇ"], ["ネ", "ﾈ"], ["ノ", "ﾉ"],
  ["ハ", "ﾊ"], ["ヒ", "ﾋ"], ["フ", "ﾌ"], ["ヘ", "ﾍ"], ["ホ", "ﾎ"],
  ["マ", "ﾏ"], ["ミ", "ﾐ"], ["ム", "ﾑ"], ["メ", "ﾒ"], ["モ", "ﾓ"],
  ["ヤ", "ﾔ"], ["ユ", "ﾕ"], ["ヨ", "ﾖ"],
  ["ラ", "ﾗ"], ["リ", "ﾘ"], ["ル", "ﾙ"], ["レ", "ﾚ"], ["ロ", "ﾛ"],
  ["ワ", "ﾜ"], ["ン", "ﾝ"], ["゛", "ﾞ"], ["゜", "ﾟ"],
  ["ガ", "ｶﾞ"], ["ギ", "ｷﾞ"], ["グ", "ｸﾞ"], ["ゲ", "ｹﾞ"], ["ゴ", "ｺﾞ"],
  ["ザ", "ｻﾞ"], ["ジ", "ｼﾞ"], ["ズ", "ｽﾞ"], ["ゼ", "ｾﾞ"], ["ゾ", "ｿﾞ"],
  ["ダ", "ﾀﾞ"], ["ヂ", "ﾁﾞ"], ["ヅ", "ﾂﾞ"], ["デ", "ﾃﾞ"], ["ド", "ﾄﾞ"],
  ["バ", "ﾊﾞ"], ["ビ", "ﾋﾞ"], ["ブ", "ﾌﾞ"], ["ベ", "ﾍﾞ"], ["ボ", "ﾎﾞ"],
  ["パ", "ﾊﾟ"], ["ピ", "ﾋﾟ"], ["プ", "ﾌﾟ"], ["ペ", "ﾍﾟ"], ["ポ", "ﾎﾟ"],
  ["ヴ", "ｳﾞ"],
]);

const HW_TO_FW_KANA: ReadonlyMap<string, string> = (() => {
  const m = new Map<string, string>();
  for (const [fw, hw] of FW_TO_HW_KANA) {
    m.set(hw, fw);
  }
  return m;
})();

function toHalfwidthAsc(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const code = ch.charCodeAt(0);
    if (code >= 0xff_01 && code <= 0xff_5e) {
      out += String.fromCharCode(code - 0xfe_e0);
    } else if (code === 0x30_00) {
      out += " ";
    } else {
      out += FW_TO_HW_KANA.get(ch) ?? ch;
    }
  }
  return out;
}

function toFullwidthDbcs(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const code = ch.charCodeAt(0);
    if (code >= 0x21 && code <= 0x7e) {
      out += String.fromCharCode(code + 0xfe_e0);
    } else if (code === 0x20) {
      out += "\u3000";
    } else {
      if (i + 1 < s.length) {
        const pair = ch + s[i + 1]!;
        const voiced = HW_TO_FW_KANA.get(pair);
        if (voiced !== undefined) {
          out += voiced;
          i++;
          continue;
        }
      }
      out += HW_TO_FW_KANA.get(ch) ?? ch;
    }
  }
  return out;
}

const THAI_DIGITS: ReadonlyArray<string> = [
  "ศูนย์",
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
const THAI_PLACES: ReadonlyArray<string> = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

function thaiIntegerToText(n: number): string {
  if (n === 0) {
    return THAI_DIGITS[0]!;
  }
  const digits = Math.floor(n).toString();
  const len = digits.length;
  // Split into 6-digit chunks from right (millions groups)
  const chunks: Array<string> = [];
  for (let end = len; end > 0; end -= 6) {
    chunks.push(digits.slice(Math.max(0, end - 6), end));
  }
  chunks.reverse();

  let result = "";
  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci]!;
    const chunkNum = Number(chunk);
    const isLowestGroup = ci === chunks.length - 1;
    const hasHigherDigitInNumber = ci > 0;
    if (chunkNum > 0) {
      let part = "";
      const cLen = chunk.length;
      for (let i = 0; i < cLen; i++) {
        const d = chunk.charCodeAt(i) - 48;
        if (d === 0) {
          continue;
        }
        const pos = cLen - 1 - i;
        if (pos === 1) {
          if (d === 1) {
            part += "สิบ";
          } else if (d === 2) {
            part += "ยี่สิบ";
          } else {
            part += `${THAI_DIGITS[d]!}สิบ`;
          }
        } else if (pos === 0) {
          const useEt = d === 1 && (chunkNum > 1 || (isLowestGroup && hasHigherDigitInNumber));
          part += useEt ? "เอ็ด" : THAI_DIGITS[d]!;
        } else {
          part += `${THAI_DIGITS[d]!}${THAI_PLACES[pos]!}`;
        }
      }
      result += part;
    }
    if (!isLowestGroup && result.length > 0) {
      result += "ล้าน";
    }
  }
  return result;
}

function formatBahtText(num: number): string | ErrorVal {
  if (!Number.isFinite(num)) {
    return errVal("#NUM!");
  }
  const isNeg = num < 0;
  const totalSatang = Math.round(Math.abs(num) * 100);
  if (totalSatang === 0) {
    return "ศูนย์บาทถ้วน";
  }
  const baht = Math.floor(totalSatang / 100);
  const satang = totalSatang % 100;
  const prefix = isNeg ? "ลบ" : "";
  if (baht === 0) {
    return `${prefix}${thaiIntegerToText(satang)}สตางค์`;
  }
  if (satang === 0) {
    return `${prefix}${thaiIntegerToText(baht)}บาทถ้วน`;
  }
  return `${prefix}${thaiIntegerToText(baht)}บาท${thaiIntegerToText(satang)}สตางค์`;
}

// ===========================================================================
// 4. Info & XML (CELL, INFO, FILTERXML)
// ===========================================================================

interface XmlElementNode {
  readonly kind: "element";
  readonly name: string;
  readonly attrs: Map<string, string>;
  readonly children: Array<XmlNode>;
  readonly parent: XmlElementNode | null;
}

interface XmlTextNode {
  readonly kind: "text";
  readonly text: string;
}

type XmlNode = XmlElementNode | XmlTextNode;

function decodeXmlEntities(s: string): string {
  if (!s.includes("&")) {
    return s;
  }
  return s.replaceAll(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (m, hex, dec, named) => {
    if (typeof hex === "string") {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    if (typeof dec === "string") {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    switch (named) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default:
        return m;
    }
  });
}

function parseXmlDocument(xml: string): XmlElementNode | null {
  const len = xml.length;
  let pos = 0;

  const skipWs = (): void => {
    while (pos < len) {
      const ch = xml.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        pos++;
      } else {
        break;
      }
    }
  };

  const skipPrologMisc = (): boolean => {
    while (pos < len) {
      skipWs();
      if (xml.startsWith("<!--", pos)) {
        const end = xml.indexOf("-->", pos + 4);
        if (end === -1) {
          return false;
        }
        pos = end + 3;
      } else if (xml.startsWith("<?", pos)) {
        const end = xml.indexOf("?>", pos + 2);
        if (end === -1) {
          return false;
        }
        pos = end + 2;
      } else if (xml.startsWith("<!DOCTYPE", pos)) {
        const end = xml.indexOf(">", pos + 9);
        if (end === -1) {
          return false;
        }
        pos = end + 1;
      } else {
        break;
      }
    }
    return true;
  };

  if (!skipPrologMisc()) {
    return null;
  }

  let root: XmlElementNode | null = null;
  const stack: Array<XmlElementNode> = [];

  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) {
      const trailing = xml.slice(pos).trim();
      if (trailing.length > 0) {
        return null;
      }
      break;
    }
    if (lt > pos) {
      const rawText = xml.slice(pos, lt);
      if (stack.length > 0) {
        stack.at(-1)!.children.push({
          kind: "text",
          text: decodeXmlEntities(rawText),
        });
      } else if (rawText.trim().length > 0) {
        return null;
      }
    }
    pos = lt;

    if (xml.startsWith("<!--", pos)) {
      const end = xml.indexOf("-->", pos + 4);
      if (end === -1) {
        return null;
      }
      pos = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", pos)) {
      const end = xml.indexOf("]]>", pos + 9);
      if (end === -1 || stack.length === 0) {
        return null;
      }
      stack.at(-1)!.children.push({
        kind: "text",
        text: xml.slice(pos + 9, end),
      });
      pos = end + 3;
      continue;
    }
    if (xml.startsWith("<?", pos)) {
      const end = xml.indexOf("?>", pos + 2);
      if (end === -1) {
        return null;
      }
      pos = end + 2;
      continue;
    }

    // Closing tag
    if (xml.startsWith("</", pos)) {
      pos += 2;
      const nameStart = pos;
      while (pos < len && !/[\s>]/.test(xml[pos]!)) {
        pos++;
      }
      const closeName = xml.slice(nameStart, pos);
      skipWs();
      if (pos >= len || xml[pos] !== ">") {
        return null;
      }
      pos++;
      const top = stack.pop();
      if (!top || top.name !== closeName) {
        return null;
      }
      continue;
    }

    // Opening tag
    pos++; // skip '<'
    const nameStart = pos;
    while (pos < len && !/[\s/>]/.test(xml[pos]!)) {
      pos++;
    }
    const tagName = xml.slice(nameStart, pos);
    if (tagName.length === 0) {
      return null;
    }

    const attrs = new Map<string, string>();
    let selfClosing = false;
    while (pos < len) {
      skipWs();
      if (pos >= len) {
        return null;
      }
      if (xml.startsWith("/>", pos)) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (xml[pos] === ">") {
        pos++;
        break;
      }
      const attrStart = pos;
      while (pos < len && !/[\s=/>]/.test(xml[pos]!)) {
        pos++;
      }
      const attrName = xml.slice(attrStart, pos);
      if (attrName.length === 0) {
        return null;
      }
      skipWs();
      if (xml[pos] !== "=") {
        return null;
      }
      pos++;
      skipWs();
      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") {
        return null;
      }
      pos++;
      const valStart = pos;
      const valEnd = xml.indexOf(quote, pos);
      if (valEnd === -1) {
        return null;
      }
      attrs.set(attrName, decodeXmlEntities(xml.slice(valStart, valEnd)));
      pos = valEnd + 1;
    }

    const parent = stack.at(-1) ?? null;
    const node: XmlElementNode = {
      kind: "element",
      name: tagName,
      attrs,
      children: [],
      parent,
    };
    if (parent) {
      parent.children.push(node);
    } else {
      if (root !== null) {
        return null;
      }
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length !== 0 || root === null) {
    return null;
  }
  return root;
}

function xmlElementText(node: XmlElementNode): string {
  let out = "";
  for (const child of node.children) {
    if (child.kind === "text") {
      out += child.text;
    } else {
      out += xmlElementText(child);
    }
  }
  return out;
}

function collectDescendants(node: XmlElementNode, out: Array<XmlElementNode>): void {
  out.push(node);
  for (const child of node.children) {
    if (child.kind === "element") {
      collectDescendants(child, out);
    }
  }
}

interface XPathStep {
  readonly descendant: boolean;
  readonly rawTest: string;
  readonly predicates: Array<string>;
}

function parseXPathSteps(xpath: string): Array<XPathStep> | null {
  const s = xpath.trim();
  if (s.length === 0) {
    return null;
  }
  const steps: Array<XPathStep> = [];
  let pos = 0;
  const len = s.length;

  while (pos < len) {
    let descendant = false;
    if (s.startsWith("//", pos)) {
      descendant = true;
      pos += 2;
    } else if (s[pos] === "/") {
      pos += 1;
    }
    if (pos >= len) {
      return null;
    }

    const testStart = pos;
    let inBracket = 0;
    let quote: string | null = null;
    while (pos < len) {
      const ch = s[pos]!;
      if (quote !== null) {
        if (ch === quote) {
          quote = null;
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === "[") {
        inBracket++;
      } else if (ch === "]") {
        inBracket--;
      } else if (ch === "/" && inBracket === 0) {
        break;
      }
      pos++;
    }
    if (inBracket !== 0 || quote !== null) {
      return null;
    }

    const segment = s.slice(testStart, pos);
    const firstBracket = segment.indexOf("[");
    const rawTest = (firstBracket === -1 ? segment : segment.slice(0, firstBracket)).trim();
    const predicates: Array<string> = [];
    if (firstBracket !== -1) {
      let p = firstBracket;
      while (p < segment.length) {
        if (segment[p] !== "[") {
          return null;
        }
        let depth = 0;
        let q: string | null = null;
        const start = p + 1;
        while (p < segment.length) {
          const ch = segment[p]!;
          if (q !== null) {
            if (ch === q) {
              q = null;
            }
          } else if (ch === "'" || ch === '"') {
            q = ch;
          } else if (ch === "[") {
            depth++;
          } else if (ch === "]") {
            depth--;
            if (depth === 0) {
              break;
            }
          }
          p++;
        }
        if (depth !== 0) {
          return null;
        }
        predicates.push(segment.slice(start, p).trim());
        p++;
      }
    }
    steps.push({ descendant, rawTest, predicates });
  }
  return steps;
}

function applyXPathPredicate(
  nodes: Array<XmlElementNode>,
  pred: string,
): Array<XmlElementNode> | null {
  if (pred === "last()") {
    return nodes.length > 0 ? [nodes.at(-1)!] : [];
  }
  if (/^\d+$/.test(pred)) {
    const idx = Number.parseInt(pred, 10) - 1;
    return idx >= 0 && idx < nodes.length ? [nodes[idx]!] : [];
  }
  // Attribute equality: @attr='val' or @attr="val"
  const attrEq = /^@([^\s=]+)\s*=\s*(?:'([^']*)'|"([^"]*)")$/.exec(pred);
  if (attrEq) {
    const attrName = attrEq[1]!;
    const expected = attrEq[2] ?? attrEq[3] ?? "";
    return nodes.filter((n) => n.attrs.get(attrName) === expected);
  }
  // Attribute existence: @attr
  const attrOnly = /^@([^\s=]+)$/.exec(pred);
  if (attrOnly) {
    const attrName = attrOnly[1]!;
    return nodes.filter((n) => n.attrs.has(attrName));
  }
  // Child text equality: child='val' or child="val"
  const childEq = /^([^\s=@]+)\s*=\s*(?:'([^']*)'|"([^"]*)")$/.exec(pred);
  if (childEq) {
    const childName = childEq[1]!;
    const expected = childEq[2] ?? childEq[3] ?? "";
    return nodes.filter((n) =>
      n.children.some((c) => c.kind === "element" && c.name === childName && xmlElementText(c) === expected),
    );
  }
  return null;
}

function xmlTextToScalar(raw: string): FormulaScalar {
  const trimmed = raw.trim();
  if (trimmed.length > 0) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) {
      return numVal(n);
    }
  }
  return strVal(raw);
}

function evalFilterXml(xmlStr: string, xpathStr: string): FormulaValue {
  const root = parseXmlDocument(xmlStr);
  if (!root) {
    return errVal("#VALUE!");
  }
  const steps = parseXPathSteps(xpathStr);
  if (!steps || steps.length === 0) {
    return errVal("#VALUE!");
  }

  let currentElements: Array<XmlElementNode> = [];
  let stringResults: Array<string> | null = null;

  for (let si = 0; si < steps.length; si++) {
    const step = steps[si]!;
    if (stringResults !== null) {
      return errVal("#VALUE!");
    }

    if (step.rawTest.startsWith("@")) {
      const attrName = step.rawTest.slice(1);
      const pool: Array<XmlElementNode> = [];
      if (si === 0) {
        if (step.descendant) {
          collectDescendants(root, pool);
        } else {
          pool.push(root);
        }
      } else if (step.descendant) {
        for (const el of currentElements) {
          collectDescendants(el, pool);
        }
      } else {
        pool.push(...currentElements);
      }

      const vals: Array<string> = [];
      for (const el of pool) {
        if (attrName === "*") {
          for (const v of el.attrs.values()) {
            vals.push(v);
          }
        } else {
          const v = el.attrs.get(attrName);
          if (v !== undefined) {
            vals.push(v);
          }
        }
      }
      stringResults = vals;
      continue;
    }

    if (step.rawTest === "text()") {
      const vals: Array<string> = [];
      const pool = si === 0 ? [root] : currentElements;
      for (const el of pool) {
        for (const ch of el.children) {
          if (ch.kind === "text") {
            vals.push(ch.text);
          }
        }
      }
      stringResults = vals;
      continue;
    }

    let candidates: Array<XmlElementNode> = [];
    if (si === 0) {
      if (step.descendant) {
        const all: Array<XmlElementNode> = [];
        collectDescendants(root, all);
        candidates = all.filter((el) => step.rawTest === "*" || el.name === step.rawTest);
      } else if (step.rawTest === "." || step.rawTest === "*" || root.name === step.rawTest) {
        candidates = [root];
      }
    } else if (step.rawTest === ".") {
      candidates = [...currentElements];
    } else if (step.rawTest === "..") {
      const seen = new Set<XmlElementNode>();
      for (const el of currentElements) {
        if (el.parent && !seen.has(el.parent)) {
          seen.add(el.parent);
          candidates.push(el.parent);
        }
      }
    } else if (step.descendant) {
      const seen = new Set<XmlElementNode>();
      for (const el of currentElements) {
        const desc: Array<XmlElementNode> = [];
        collectDescendants(el, desc);
        for (const d of desc) {
          if (!seen.has(d) && (step.rawTest === "*" || d.name === step.rawTest)) {
            seen.add(d);
            candidates.push(d);
          }
        }
      }
    } else {
      for (const el of currentElements) {
        for (const ch of el.children) {
          if (ch.kind === "element" && (step.rawTest === "*" || ch.name === step.rawTest)) {
            candidates.push(ch);
          }
        }
      }
    }

    for (const pred of step.predicates) {
      const filtered = applyXPathPredicate(candidates, pred);
      if (filtered === null) {
        return errVal("#VALUE!");
      }
      candidates = filtered;
    }
    currentElements = candidates;
  }

  const finalStrings = stringResults ?? currentElements.map(xmlElementText);
  if (finalStrings.length === 0) {
    return errVal("#VALUE!");
  }

  if (finalStrings.length === 1) {
    return xmlTextToScalar(finalStrings[0]!);
  }
  return arrVal(finalStrings.length, 1, finalStrings.map(xmlTextToScalar));
}

// ===========================================================================
// 5. Excel 365 Analytics: trimMatrix, TRIMRANGE, GROUPBY, PIVOTBY
// ===========================================================================

export function trimMatrix(
  matrix: Array<Array<FormulaScalar>>,
  trimRows: number,
  trimCols: number,
): Array<Array<FormulaScalar>> {
  const numRows = matrix.length;
  if (numRows === 0) {
    return [];
  }
  const numCols = matrix[0]?.length ?? 0;
  if (numCols === 0) {
    return [];
  }

  let rStart = 0;
  let rEnd = numRows - 1;
  let cStart = 0;
  let cEnd = numCols - 1;

  const isRowBlank = (r: number): boolean => {
    const row = matrix[r]!;
    for (let c = cStart; c <= cEnd; c++) {
      if (row[c]!.kind !== "empty") {
        return false;
      }
    }
    return true;
  };

  if (trimRows === 1 || trimRows === 3) {
    while (rStart <= rEnd && isRowBlank(rStart)) {
      rStart++;
    }
  }
  if (trimRows === 2 || trimRows === 3) {
    while (rEnd >= rStart && isRowBlank(rEnd)) {
      rEnd--;
    }
  }
  if (rStart > rEnd) {
    return [];
  }

  const isColBlank = (c: number): boolean => {
    for (let r = rStart; r <= rEnd; r++) {
      if (matrix[r]![c]!.kind !== "empty") {
        return false;
      }
    }
    return true;
  };

  if (trimCols === 1 || trimCols === 3) {
    while (cStart <= cEnd && isColBlank(cStart)) {
      cStart++;
    }
  }
  if (trimCols === 2 || trimCols === 3) {
    while (cEnd >= cStart && isColBlank(cEnd)) {
      cEnd--;
    }
  }
  if (cStart > cEnd) {
    return [];
  }

  const out: Array<Array<FormulaScalar>> = [];
  for (let r = rStart; r <= rEnd; r++) {
    out.push(matrix[r]!.slice(cStart, cEnd + 1));
  }
  return out;
}

type AggregatorFn =
  | { readonly kind: "builtin"; readonly name: string }
  | { readonly kind: "lambda"; readonly fn: LambdaVal };

const ETA_AGG_NAMES = new Set<string>([
  "SUM",
  "AVERAGE",
  "COUNT",
  "COUNTA",
  "MAX",
  "MIN",
  "MEDIAN",
  "PRODUCT",
  "STDEV",
  "STDEV.S",
  "STDEVP",
  "STDEV.P",
  "VAR",
  "VAR.S",
  "VARP",
  "VAR.P",
  "PERCENTOF",
  "ARRAYTOTEXT",
  "CONCAT",
]);

function resolveAggregator(ctx: EvalContext, ast: FormulaAST): AggregatorFn | ErrorVal {
  if (ast.type === "name" && !ast.sheet) {
    const up = ast.name.toUpperCase();
    if (ETA_AGG_NAMES.has(up)) {
      return { kind: "builtin", name: up };
    }
  }
  const ev = ctx.evalExpr(ast);
  if (ev.kind === "error") {
    return ev;
  }
  if (ev.kind === "lambda") {
    return { kind: "lambda", fn: ev };
  }
  return errVal("#VALUE!");
}

function applyAggregator(
  ctx: EvalContext,
  agg: AggregatorFn,
  groupVals: ReadonlyArray<FormulaScalar>,
  allVals: ReadonlyArray<FormulaScalar>,
): FormulaScalar {
  if (agg.kind === "lambda") {
    const gArr = arrVal(groupVals.length, 1, [...groupVals]);
    const args: Array<FormulaValue> =
      agg.fn.params.length >= 2 ? [gArr, arrVal(allVals.length, 1, [...allVals])] : [gArr];
    return asScalar(ctx.invokeLambda(agg.fn, args));
  }

  const name = agg.name;
  if (name === "COUNTA") {
    let n = 0;
    for (const v of groupVals) {
      if (v.kind !== "empty") {
        n++;
      }
    }
    return numVal(n);
  }
  if (name === "COUNT") {
    let n = 0;
    for (const v of groupVals) {
      if (v.kind === "number") {
        n++;
      }
    }
    return numVal(n);
  }
  if (name === "CONCAT") {
    let s = "";
    for (const v of groupVals) {
      const cs = coerceToString(v);
      if (typeof cs !== "string") {
        return cs;
      }
      s += cs;
    }
    return strVal(s);
  }
  if (name === "ARRAYTOTEXT") {
    const parts: Array<string> = [];
    for (const v of groupVals) {
      if (v.kind === "empty") {
        parts.push("");
      } else if (v.kind === "error") {
        parts.push(v.code);
      } else if (v.kind === "bool") {
        parts.push(v.value ? "TRUE" : "FALSE");
      } else if (v.kind === "number") {
        parts.push(Object.is(v.value, -0) ? "0" : String(v.value));
      } else {
        parts.push(v.value);
      }
    }
    return strVal(parts.join(", "));
  }

  const nums: Array<number> = [];
  for (const v of groupVals) {
    if (v.kind === "error") {
      return v;
    }
    if (v.kind === "number") {
      nums.push(v.value);
    }
  }

  switch (name) {
    case "SUM": {
      let s = 0;
      for (const x of nums) {
        s += x;
      }
      return numVal(s);
    }
    case "AVERAGE": {
      if (nums.length === 0) {
        return errVal("#DIV/0!");
      }
      let s = 0;
      for (const x of nums) {
        s += x;
      }
      return numVal(s / nums.length);
    }
    case "MAX": {
      if (nums.length === 0) {
        return numVal(0);
      }
      let m = nums[0]!;
      for (let i = 1; i < nums.length; i++) {
        if (nums[i]! > m) {
          m = nums[i]!;
        }
      }
      return numVal(m);
    }
    case "MIN": {
      if (nums.length === 0) {
        return numVal(0);
      }
      let m = nums[0]!;
      for (let i = 1; i < nums.length; i++) {
        if (nums[i]! < m) {
          m = nums[i]!;
        }
      }
      return numVal(m);
    }
    case "MEDIAN": {
      if (nums.length === 0) {
        return errVal("#NUM!");
      }
      const sorted = [...nums].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return numVal(
        sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
      );
    }
    case "PRODUCT": {
      if (nums.length === 0) {
        return numVal(0);
      }
      let p = 1;
      for (const x of nums) {
        p *= x;
      }
      return numVal(p);
    }
    case "STDEV":
    case "STDEV.S":
    case "VAR":
    case "VAR.S": {
      if (nums.length < 2) {
        return errVal("#DIV/0!");
      }
      let mean = 0;
      for (const x of nums) {
        mean += x;
      }
      mean /= nums.length;
      let ss = 0;
      for (const x of nums) {
        const d = x - mean;
        ss += d * d;
      }
      const v = ss / (nums.length - 1);
      return numVal(name.startsWith("STDEV") ? Math.sqrt(v) : v);
    }
    case "STDEVP":
    case "STDEV.P":
    case "VARP":
    case "VAR.P": {
      if (nums.length < 1) {
        return errVal("#DIV/0!");
      }
      let mean = 0;
      for (const x of nums) {
        mean += x;
      }
      mean /= nums.length;
      let ss = 0;
      for (const x of nums) {
        const d = x - mean;
        ss += d * d;
      }
      const v = ss / nums.length;
      return numVal(name.startsWith("STDEV") ? Math.sqrt(v) : v);
    }
    case "PERCENTOF": {
      let partSum = 0;
      for (const x of nums) {
        partSum += x;
      }
      let totalSum = 0;
      for (const v of allVals) {
        if (v.kind === "error") {
          return v;
        }
        if (v.kind === "number") {
          totalSum += v.value;
        }
      }
      if (totalSum === 0) {
        return errVal("#DIV/0!");
      }
      return numVal(partSum / totalSum);
    }
    default:
      return errVal("#VALUE!");
  }
}

function resolveHeaderMode(
  ctx: EvalContext,
  ast: FormulaAST | undefined,
  rows: number,
  row0Val: FormulaScalar,
  row1Val: FormulaScalar | null,
): { hasHeaders: boolean; showHeaders: boolean } | ErrorVal {
  if (!ast || isOmittedEmpty(ast)) {
    const autoHeader =
      rows >= 2 && row0Val.kind === "string" && row1Val !== null && row1Val.kind === "number";
    return { hasHeaders: autoHeader, showHeaders: autoHeader };
  }
  const mode = evalNumArg(ctx, ast);
  if (typeof mode !== "number") {
    return mode;
  }
  switch (Math.trunc(mode)) {
    case 0:
      return { hasHeaders: false, showHeaders: false };
    case 1:
      return { hasHeaders: true, showHeaders: false };
    case 2:
      return { hasHeaders: false, showHeaders: true };
    case 3:
      return { hasHeaders: true, showHeaders: true };
    default:
      return errVal("#VALUE!");
  }
}

function evalFilterMask(
  ctx: EvalContext,
  ast: FormulaAST | undefined,
  totalRows: number,
  dataStart: number,
): Array<boolean> | null | ErrorVal {
  if (!ast || isOmittedEmpty(ast)) {
    return null;
  }
  const fm = getMatrix(ctx, ast);
  if ("kind" in fm) {
    return fm;
  }
  const dataCount = totalRows - dataStart;
  if (fm.rows !== totalRows && fm.rows !== dataCount) {
    return errVal("#VALUE!");
  }
  const offset = fm.rows === totalRows ? dataStart : 0;
  const mask: Array<boolean> = new Array<boolean>(dataCount);
  for (let i = 0; i < dataCount; i++) {
    const b = coerceToBool(fm.get(offset + i, 0));
    if (typeof b !== "boolean") {
      return b;
    }
    mask[i] = b;
  }
  return mask;
}

const STREAM_AGG_KIND = new Map<string, number>([
  ["SUM", 1],
  ["AVERAGE", 2],
  ["COUNT", 3],
  ["COUNTA", 4],
  ["MAX", 5],
  ["MIN", 6],
  ["PRODUCT", 7],
  ["PERCENTOF", 8],
]);

interface StreamAcc {
  sum: number;
  count: number;
  extra: number;
  err: ErrorVal | null;
}

function makeStreamAcc(kind: number): StreamAcc {
  return {
    sum: 0,
    count: 0,
    extra: kind === 5 ? Number.NEGATIVE_INFINITY : kind === 6 ? Number.POSITIVE_INFINITY : 1,
    err: null,
  };
}

function pushStreamAcc(kind: number, acc: StreamAcc, v: FormulaScalar): void {
  if (kind === 4) {
    if (v.kind !== "empty") {acc.count++;}
    return;
  }
  if (kind === 3) {
    if (v.kind === "number") {acc.count++;}
    return;
  }
  if (v.kind === "error") {
    if (acc.err === null) {acc.err = v;}
    return;
  }
  if (v.kind !== "number") {return;}
  acc.count++;
  const x = v.value;
  if (kind === 1 || kind === 2 || kind === 8) {
    acc.sum += x;
  } else if (kind === 5) {
    if (x > acc.extra) {acc.extra = x;}
  } else if (kind === 6) {
    if (x < acc.extra) {acc.extra = x;}
  } else if (kind === 7) {
    acc.extra *= x;
  }
}

function finalizeStreamAcc(kind: number, acc: StreamAcc, grandAcc: StreamAcc): FormulaScalar {
  if (kind === 3 || kind === 4) {return numVal(acc.count);}
  if (acc.err !== null) {return acc.err;}
  switch (kind) {
    case 1:
      return numVal(acc.sum);
    case 2:
      return acc.count === 0 ? errVal("#DIV/0!") : numVal(acc.sum / acc.count);
    case 5:
    case 6:
    case 7:
      return numVal(acc.count === 0 ? 0 : acc.extra);
    case 8: {
      if (grandAcc.err !== null) {return grandAcc.err;}
      if (grandAcc.sum === 0) {return errVal("#DIV/0!");}
      return numVal(acc.sum / grandAcc.sum);
    }
    default:
      return errVal("#VALUE!");
  }
}

interface MatrixLike {
  readonly rows: number;
  readonly cols: number;
  get: (r: number, c: number) => FormulaScalar;
}

function buildRowKeyStr(
  mat: MatrixLike,
  r: number,
  cols: number,
  strCache: Map<string, string>,
): string {
  if (cols === 1) {return scalarGroupKeyCached(mat.get(r, 0), strCache);}
  if (cols === 2) {
    return `${scalarGroupKeyCached(mat.get(r, 0), strCache)}\u001f${scalarGroupKeyCached(mat.get(r, 1), strCache)}`;
  }
  let s = scalarGroupKeyCached(mat.get(r, 0), strCache);
  for (let c = 1; c < cols; c++) {
    s += `\u001f${scalarGroupKeyCached(mat.get(r, c), strCache)}`;
  }
  return s;
}

function readRowKeys(mat: MatrixLike, r: number, cols: number): Array<FormulaScalar> {
  const keys: Array<FormulaScalar> = new Array<FormulaScalar>(cols);
  for (let c = 0; c < cols; c++) {
    keys[c] = mat.get(r, c);
  }
  return keys;
}

function evalGroupBy(ctx: EvalContext, args: ReadonlyArray<FormulaAST>): FormulaValue {
  if (args.length < 3 || args.length > 8) {
    return errVal("#VALUE!");
  }
  const rowMat = getMatrix(ctx, args[0]!);
  if ("kind" in rowMat) {
    return rowMat;
  }
  const valMat = getMatrix(ctx, args[1]!);
  if ("kind" in valMat) {
    return valMat;
  }
  if (rowMat.rows === 0 || rowMat.rows !== valMat.rows) {
    return errVal("#VALUE!");
  }

  const agg = resolveAggregator(ctx, args[2]!);
  if ("kind" in agg && agg.kind === "error") {
    return agg;
  }

  const hdr = resolveHeaderMode(
    ctx,
    args[3],
    rowMat.rows,
    valMat.get(0, 0),
    rowMat.rows >= 2 ? valMat.get(1, 0) : null,
  );
  if ("kind" in hdr) {
    return hdr;
  }

  let totalDepth = 1;
  if (args[4] && !isOmittedEmpty(args[4])) {
    const td = evalNumArg(ctx, args[4]);
    if (typeof td !== "number") {
      return td;
    }
    totalDepth = Math.trunc(td);
    if (totalDepth < -2 || totalDepth > 2) {
      return errVal("#VALUE!");
    }
  }

  let sortOrder: number | null = null;
  if (args[5] && !isOmittedEmpty(args[5])) {
    const so = evalNumArg(ctx, args[5]);
    if (typeof so !== "number") {
      return so;
    }
    sortOrder = Math.trunc(so);
    if (sortOrder === 0 || Math.abs(sortOrder) > rowMat.cols + valMat.cols) {
      return errVal("#VALUE!");
    }
  }

  const dataStart = hdr.hasHeaders ? 1 : 0;
  const mask = evalFilterMask(ctx, args[6], rowMat.rows, dataStart);
  if (mask && "kind" in mask) {
    return mask;
  }

  const streamKind = agg.kind === "builtin" ? (STREAM_AGG_KIND.get(agg.name) ?? 0) : 0;
  const rCols = rowMat.cols;
  const vCols = valMat.cols;
  const strCache = new Map<string, string>();
  const dataRows: Array<Array<FormulaScalar>> = [];
  let grandTotalValues: Array<FormulaScalar>;

  if (streamKind !== 0) {
    interface StreamGroupEntry {
      readonly keys: Array<FormulaScalar>;
      readonly accs: Array<StreamAcc>;
    }
    const groups = new Map<string, StreamGroupEntry>();
    const allAccs: Array<StreamAcc> = new Array<StreamAcc>(vCols);
    for (let vc = 0; vc < vCols; vc++) {
      allAccs[vc] = makeStreamAcc(streamKind);
    }

    for (let r = dataStart; r < rowMat.rows; r++) {
      if (mask && !mask[r - dataStart]) {continue;}
      const gKey = buildRowKeyStr(rowMat, r, rCols, strCache);
      let entry = groups.get(gKey);
      if (!entry) {
        const accs: Array<StreamAcc> = new Array<StreamAcc>(vCols);
        for (let vc = 0; vc < vCols; vc++) {
          accs[vc] = makeStreamAcc(streamKind);
        }
        entry = { keys: readRowKeys(rowMat, r, rCols), accs };
        groups.set(gKey, entry);
      }
      for (let vc = 0; vc < vCols; vc++) {
        const v = valMat.get(r, vc);
        pushStreamAcc(streamKind, entry.accs[vc]!, v);
        pushStreamAcc(streamKind, allAccs[vc]!, v);
      }
    }

    for (const entry of groups.values()) {
      const row: Array<FormulaScalar> = new Array<FormulaScalar>(rCols + vCols);
      for (let rc = 0; rc < rCols; rc++) {row[rc] = entry.keys[rc]!;}
      for (let vc = 0; vc < vCols; vc++) {
        row[rCols + vc] = finalizeStreamAcc(streamKind, entry.accs[vc]!, allAccs[vc]!);
      }
      dataRows.push(row);
    }

    grandTotalValues = new Array<FormulaScalar>(vCols);
    for (let vc = 0; vc < vCols; vc++) {
      grandTotalValues[vc] = finalizeStreamAcc(streamKind, allAccs[vc]!, allAccs[vc]!);
    }
  } else {
    interface GroupEntry {
      readonly keys: Array<FormulaScalar>;
      readonly colVals: Array<Array<FormulaScalar>>;
    }
    const groups = new Map<string, GroupEntry>();
    const allColVals: Array<Array<FormulaScalar>> = new Array<Array<FormulaScalar>>(vCols);
    for (let vc = 0; vc < vCols; vc++) {
      allColVals[vc] = [];
    }

    for (let r = dataStart; r < rowMat.rows; r++) {
      if (mask && !mask[r - dataStart]) {continue;}
      const gKey = buildRowKeyStr(rowMat, r, rCols, strCache);
      let entry = groups.get(gKey);
      if (!entry) {
        const colVals: Array<Array<FormulaScalar>> = new Array<Array<FormulaScalar>>(vCols);
        for (let vc = 0; vc < vCols; vc++) {
          colVals[vc] = [];
        }
        entry = { keys: readRowKeys(rowMat, r, rCols), colVals };
        groups.set(gKey, entry);
      }
      for (let vc = 0; vc < vCols; vc++) {
        const v = valMat.get(r, vc);
        entry.colVals[vc]!.push(v);
        allColVals[vc]!.push(v);
      }
    }

    for (const entry of groups.values()) {
      const row: Array<FormulaScalar> = [...entry.keys];
      for (let vc = 0; vc < vCols; vc++) {
        row.push(applyAggregator(ctx, agg, entry.colVals[vc]!, allColVals[vc]!));
      }
      dataRows.push(row);
    }

    grandTotalValues = new Array<FormulaScalar>(vCols);
    for (let vc = 0; vc < vCols; vc++) {
      grandTotalValues[vc] = applyAggregator(ctx, agg, allColVals[vc]!, allColVals[vc]!);
    }
  }

  // Sort data rows: default ascending by row field columns, or by sortOrder
  if (sortOrder !== null) {
    const colIdx = Math.abs(sortOrder) - 1;
    const asc = sortOrder > 0;
    dataRows.sort((a, b) => compareScalarsSort(a[colIdx]!, b[colIdx]!, asc));
  } else {
    dataRows.sort((a, b) => {
      for (let rc = 0; rc < rCols; rc++) {
        const cmp = compareScalarsSort(a[rc]!, b[rc]!, true);
        if (cmp !== 0) {
          return cmp;
        }
      }
      return 0;
    });
  }

  const totalCols = rCols + vCols;
  const outRows: Array<Array<FormulaScalar>> = [];

  if (hdr.showHeaders) {
    const headerRow: Array<FormulaScalar> = [];
    if (hdr.hasHeaders) {
      for (let rc = 0; rc < rCols; rc++) {
        headerRow.push(rowMat.get(0, rc));
      }
      for (let vc = 0; vc < vCols; vc++) {
        headerRow.push(valMat.get(0, vc));
      }
    } else {
      for (let rc = 0; rc < rCols; rc++) {
        headerRow.push(strVal(`Row Field ${rc + 1}`));
      }
      for (let vc = 0; vc < vCols; vc++) {
        headerRow.push(strVal(`Value ${vc + 1}`));
      }
    }
    outRows.push(headerRow);
  }

  const makeGrandTotalRow = (): Array<FormulaScalar> => {
    const row: Array<FormulaScalar> = [strVal("Total")];
    for (let rc = 1; rc < rCols; rc++) {
      row.push(EMPTY_VAL);
    }
    for (let vc = 0; vc < vCols; vc++) {
      row.push(grandTotalValues[vc]!);
    }
    return row;
  };

  if (totalDepth < 0) {
    outRows.push(makeGrandTotalRow());
  }
  for (const row of dataRows) {
    outRows.push(row);
  }
  if (totalDepth > 0) {
    outRows.push(makeGrandTotalRow());
  }

  if (outRows.length === 0) {
    return errVal("#CALC!");
  }
  if (outRows.length * totalCols > MAX_ARRAY_CELLS) {
    return errVal("#NUM!");
  }
  const flat: Array<FormulaScalar> = new Array<FormulaScalar>(outRows.length * totalCols);
  let fi = 0;
  for (let r = 0; r < outRows.length; r++) {
    const row = outRows[r]!;
    for (let c = 0; c < totalCols; c++) {
      flat[fi++] = row[c]!;
    }
  }
  return arrVal(outRows.length, totalCols, flat);
}

function evalPivotBy(ctx: EvalContext, args: ReadonlyArray<FormulaAST>): FormulaValue {
  if (args.length < 4 || args.length > 11) {
    return errVal("#VALUE!");
  }
  const rowMat = getMatrix(ctx, args[0]!);
  if ("kind" in rowMat) {
    return rowMat;
  }
  const colMat = getMatrix(ctx, args[1]!);
  if ("kind" in colMat) {
    return colMat;
  }
  const valMat = getMatrix(ctx, args[2]!);
  if ("kind" in valMat) {
    return valMat;
  }
  if (rowMat.rows === 0 || rowMat.rows !== colMat.rows || rowMat.rows !== valMat.rows) {
    return errVal("#VALUE!");
  }

  const agg = resolveAggregator(ctx, args[3]!);
  if ("kind" in agg && agg.kind === "error") {
    return agg;
  }

  const hdr = resolveHeaderMode(
    ctx,
    args[4],
    rowMat.rows,
    valMat.get(0, 0),
    rowMat.rows >= 2 ? valMat.get(1, 0) : null,
  );
  if ("kind" in hdr) {
    return hdr;
  }

  let rowTotalDepth = 1;
  if (args[5] && !isOmittedEmpty(args[5])) {
    const td = evalNumArg(ctx, args[5]);
    if (typeof td !== "number") {
      return td;
    }
    rowTotalDepth = Math.trunc(td);
    if (rowTotalDepth < -2 || rowTotalDepth > 2) {
      return errVal("#VALUE!");
    }
  }

  let rowSortOrder: number | null = null;
  if (args[6] && !isOmittedEmpty(args[6])) {
    const so = evalNumArg(ctx, args[6]);
    if (typeof so !== "number") {
      return so;
    }
    rowSortOrder = Math.trunc(so);
    if (rowSortOrder === 0) {
      return errVal("#VALUE!");
    }
  }

  let colTotalDepth = 1;
  if (args[7] && !isOmittedEmpty(args[7])) {
    const td = evalNumArg(ctx, args[7]);
    if (typeof td !== "number") {
      return td;
    }
    colTotalDepth = Math.trunc(td);
    if (colTotalDepth < -2 || colTotalDepth > 2) {
      return errVal("#VALUE!");
    }
  }

  let colSortOrder: number | null = null;
  if (args[8] && !isOmittedEmpty(args[8])) {
    const so = evalNumArg(ctx, args[8]);
    if (typeof so !== "number") {
      return so;
    }
    colSortOrder = Math.trunc(so);
    if (colSortOrder === 0) {
      return errVal("#VALUE!");
    }
  }

  const dataStart = hdr.hasHeaders ? 1 : 0;
  const mask = evalFilterMask(ctx, args[9], rowMat.rows, dataStart);
  if (mask && "kind" in mask) {
    return mask;
  }

  const streamKind = agg.kind === "builtin" ? (STREAM_AGG_KIND.get(agg.name) ?? 0) : 0;
  const rCols = rowMat.cols;
  const cCols = colMat.cols;

  interface PivotRowGroup {
    readonly id: number;
    readonly keys: Array<FormulaScalar>;
    readonly streamCells: Map<number, StreamAcc> | null;
    readonly streamTotal: StreamAcc | null;
    readonly listCells: Map<number, Array<FormulaScalar>> | null;
    readonly listTotal: Array<FormulaScalar> | null;
    sortVal?: FormulaScalar;
  }
  interface PivotColGroup {
    readonly id: number;
    readonly keys: Array<FormulaScalar>;
    readonly streamTotal: StreamAcc | null;
    readonly listTotal: Array<FormulaScalar> | null;
  }

  const rowGroupByKey = new Map<string, PivotRowGroup>();
  const colGroupByKey = new Map<string, PivotColGroup>();
  const strCache = new Map<string, string>();
  const rowGroups: Array<PivotRowGroup> = [];
  const colGroups: Array<PivotColGroup> = [];
  const grandStream = streamKind !== 0 ? makeStreamAcc(streamKind) : null;
  const allVals: Array<FormulaScalar> = [];

  for (let r = dataStart; r < rowMat.rows; r++) {
    if (mask && !mask[r - dataStart]) {continue;}

    const rKeyStr = buildRowKeyStr(rowMat, r, rCols, strCache);
    let rg = rowGroupByKey.get(rKeyStr);
    if (!rg) {
      rg = {
        id: rowGroups.length,
        keys: readRowKeys(rowMat, r, rCols),
        streamCells: streamKind !== 0 ? new Map<number, StreamAcc>() : null,
        streamTotal: streamKind !== 0 ? makeStreamAcc(streamKind) : null,
        listCells: streamKind === 0 ? new Map<number, Array<FormulaScalar>>() : null,
        listTotal: streamKind === 0 ? [] : null,
      };
      rowGroupByKey.set(rKeyStr, rg);
      rowGroups.push(rg);
    }

    const cKeyStr = buildRowKeyStr(colMat, r, cCols, strCache);
    let cg = colGroupByKey.get(cKeyStr);
    if (!cg) {
      cg = {
        id: colGroups.length,
        keys: readRowKeys(colMat, r, cCols),
        streamTotal: streamKind !== 0 ? makeStreamAcc(streamKind) : null,
        listTotal: streamKind === 0 ? [] : null,
      };
      colGroupByKey.set(cKeyStr, cg);
      colGroups.push(cg);
    }

    const v = valMat.get(r, 0);
    if (streamKind !== 0) {
      pushStreamAcc(streamKind, grandStream!, v);
      pushStreamAcc(streamKind, rg.streamTotal!, v);
      pushStreamAcc(streamKind, cg.streamTotal!, v);
      let cellAcc = rg.streamCells!.get(cg.id);
      if (!cellAcc) {
        cellAcc = makeStreamAcc(streamKind);
        rg.streamCells!.set(cg.id, cellAcc);
      }
      pushStreamAcc(streamKind, cellAcc, v);
    } else {
      allVals.push(v);
      rg.listTotal!.push(v);
      cg.listTotal!.push(v);
      let cellList = rg.listCells!.get(cg.id);
      if (!cellList) {
        cellList = [];
        rg.listCells!.set(cg.id, cellList);
      }
      cellList.push(v);
    }
  }

  // Sort column groups
  const colAsc = colSortOrder === null ? true : colSortOrder > 0;
  const colPrimaryIdx =
    colSortOrder === null ? 0 : Math.min(Math.abs(colSortOrder) - 1, cCols - 1);
  colGroups.sort((a, b) => {
    const primary = compareScalarsSort(a.keys[colPrimaryIdx]!, b.keys[colPrimaryIdx]!, colAsc);
    if (primary !== 0) {return primary;}
    for (let cc = 0; cc < cCols; cc++) {
      const cmp = compareScalarsSort(a.keys[cc]!, b.keys[cc]!, colAsc);
      if (cmp !== 0) {return cmp;}
    }
    return 0;
  });

  // Sort row groups (precompute value column once when sorting by value)
  const rowAsc = rowSortOrder === null ? true : rowSortOrder > 0;
  const sortByValCol = rowSortOrder !== null && Math.abs(rowSortOrder) > rCols;
  const sortColGroup = sortByValCol ? colGroups[Math.abs(rowSortOrder!) - rCols - 1] : undefined;
  if (sortColGroup) {
    const targetColId = sortColGroup.id;
    for (const rg of rowGroups) {
      if (streamKind !== 0) {
        const cellAcc = rg.streamCells!.get(targetColId);
        rg.sortVal = cellAcc ? finalizeStreamAcc(streamKind, cellAcc, grandStream!) : EMPTY_VAL;
      } else {
        const cellList = rg.listCells!.get(targetColId);
        rg.sortVal =
          cellList && cellList.length > 0 ? applyAggregator(ctx, agg, cellList, allVals) : EMPTY_VAL;
      }
    }
    rowGroups.sort((a, b) => compareScalarsSort(a.sortVal!, b.sortVal!, rowAsc));
  } else {
    const rowPrimaryIdx =
      rowSortOrder === null ? 0 : Math.min(Math.abs(rowSortOrder) - 1, rCols - 1);
    rowGroups.sort((a, b) => {
      const primary = compareScalarsSort(a.keys[rowPrimaryIdx]!, b.keys[rowPrimaryIdx]!, rowAsc);
      if (primary !== 0) {return primary;}
      for (let rc = 0; rc < rCols; rc++) {
        const cmp = compareScalarsSort(a.keys[rc]!, b.keys[rc]!, rowAsc);
        if (cmp !== 0) {return cmp;}
      }
      return 0;
    });
  }

  const hasColTotalLeft = colTotalDepth < 0;
  const hasColTotalRight = colTotalDepth > 0;
  const totalOutCols = rCols + colGroups.length + (hasColTotalLeft || hasColTotalRight ? 1 : 0);
  const outRows: Array<Array<FormulaScalar>> = [];

  // Column header rows (one row per col_fields column)
  for (let cc = 0; cc < cCols; cc++) {
    const headerRow: Array<FormulaScalar> = [];
    const isLastColHeaderRow = cc === cCols - 1;
    for (let rc = 0; rc < rCols; rc++) {
      if (isLastColHeaderRow && hdr.showHeaders) {
        headerRow.push(hdr.hasHeaders ? rowMat.get(0, rc) : strVal(`Row Field ${rc + 1}`));
      } else {
        headerRow.push(EMPTY_VAL);
      }
    }
    if (hasColTotalLeft) {
      headerRow.push(isLastColHeaderRow ? strVal("Total") : EMPTY_VAL);
    }
    for (const cg of colGroups) {
      headerRow.push(cg.keys[cc]!);
    }
    if (hasColTotalRight) {
      headerRow.push(isLastColHeaderRow ? strVal("Total") : EMPTY_VAL);
    }
    outRows.push(headerRow);
  }

  const makeRowTotalRow = (): Array<FormulaScalar> => {
    const row: Array<FormulaScalar> = [strVal("Total")];
    for (let rc = 1; rc < rCols; rc++) {
      row.push(EMPTY_VAL);
    }
    const grandVal =
      streamKind !== 0
        ? finalizeStreamAcc(streamKind, grandStream!, grandStream!)
        : applyAggregator(ctx, agg, allVals, allVals);
    if (hasColTotalLeft) {
      row.push(grandVal);
    }
    for (const cg of colGroups) {
      if (streamKind !== 0) {
        row.push(
          cg.streamTotal!.count > 0 || cg.streamTotal!.err !== null
            ? finalizeStreamAcc(streamKind, cg.streamTotal!, grandStream!)
            : EMPTY_VAL,
        );
      } else {
        row.push(
          cg.listTotal!.length > 0 ? applyAggregator(ctx, agg, cg.listTotal!, allVals) : EMPTY_VAL,
        );
      }
    }
    if (hasColTotalRight) {
      row.push(grandVal);
    }
    return row;
  };

  if (rowTotalDepth < 0) {
    outRows.push(makeRowTotalRow());
  }

  for (const rg of rowGroups) {
    const row: Array<FormulaScalar> = [...rg.keys];
    const rowTotalVal =
      streamKind !== 0
        ? rg.streamTotal!.count > 0 || rg.streamTotal!.err !== null
          ? finalizeStreamAcc(streamKind, rg.streamTotal!, grandStream!)
          : EMPTY_VAL
        : rg.listTotal!.length > 0
          ? applyAggregator(ctx, agg, rg.listTotal!, allVals)
          : EMPTY_VAL;
    if (hasColTotalLeft) {
      row.push(rowTotalVal);
    }
    for (const cg of colGroups) {
      if (streamKind !== 0) {
        const cellAcc = rg.streamCells!.get(cg.id);
        row.push(cellAcc ? finalizeStreamAcc(streamKind, cellAcc, grandStream!) : EMPTY_VAL);
      } else {
        const cellList = rg.listCells!.get(cg.id);
        row.push(
          cellList && cellList.length > 0
            ? applyAggregator(ctx, agg, cellList, allVals)
            : EMPTY_VAL,
        );
      }
    }
    if (hasColTotalRight) {
      row.push(rowTotalVal);
    }
    outRows.push(row);
  }

  if (rowTotalDepth > 0) {
    outRows.push(makeRowTotalRow());
  }

  if (outRows.length === 0) {
    return errVal("#CALC!");
  }
  if (outRows.length * totalOutCols > MAX_ARRAY_CELLS) {
    return errVal("#NUM!");
  }
  const flat: Array<FormulaScalar> = new Array<FormulaScalar>(outRows.length * totalOutCols);
  let fi = 0;
  for (let r = 0; r < outRows.length; r++) {
    const row = outRows[r]!;
    for (let c = 0; c < totalOutCols; c++) {
      flat[fi++] = row[c]!;
    }
  }
  return arrVal(outRows.length, totalOutCols, flat);
}

// ===========================================================================
// Main Dispatcher
// ===========================================================================

export function evalExtraFn(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | undefined {
  switch (fnName) {
    // 1. Database functions (12)
    case "DAVERAGE":
    case "DCOUNT":
    case "DCOUNTA":
    case "DGET":
    case "DMAX":
    case "DMIN":
    case "DPRODUCT":
    case "DSTDEV":
    case "DSTDEVP":
    case "DSUM":
    case "DVAR":
    case "DVARP":
      return evalDatabaseFn(ctx, fnName, args);

    // 2. Remaining Trig / Math / Rounding (8)
    case "ACOT": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      return numVal(x >= 0 ? Math.atan(1 / x) : Math.PI + Math.atan(1 / x));
    }
    case "ACOTH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      if (Math.abs(x) <= 1) {
        return errVal("#NUM!");
      }
      return numVal(0.5 * Math.log((x + 1) / (x - 1)));
    }
    case "COTH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      if (x === 0) {
        return errVal("#DIV/0!");
      }
      return numVal(1 / Math.tanh(x));
    }
    case "CSCH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      if (x === 0) {
        return errVal("#DIV/0!");
      }
      return numVal(1 / Math.sinh(x));
    }
    case "SECH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      return numVal(1 / Math.cosh(x));
    }
    case "MUNIT": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const rawDim = evalNumArg(ctx, args[0]);
      if (typeof rawDim !== "number") {
        return rawDim;
      }
      const d = Math.trunc(rawDim);
      if (d <= 0) {
        return errVal("#VALUE!");
      }
      if (d * d > MAX_ARRAY_CELLS) {
        return errVal("#NUM!");
      }
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(d * d);
      for (let r = 0; r < d; r++) {
        for (let c = 0; c < d; c++) {
          items[r * d + c] = numVal(r === c ? 1 : 0);
        }
      }
      return arrVal(d, d, items);
    }
    case "RANDARRAY": {
      if (args.length > 5) {
        return errVal("#VALUE!");
      }
      const rawRows = evalNumArg(ctx, args[0], 1);
      if (typeof rawRows !== "number") {
        return rawRows;
      }
      const rawCols = evalNumArg(ctx, args[1], 1);
      if (typeof rawCols !== "number") {
        return rawCols;
      }
      const minVal = evalNumArg(ctx, args[2], 0);
      if (typeof minVal !== "number") {
        return minVal;
      }
      const maxVal = evalNumArg(ctx, args[3], 1);
      if (typeof maxVal !== "number") {
        return maxVal;
      }
      let whole = false;
      if (args[4] && !isOmittedEmpty(args[4])) {
        const b = coerceToBool(asScalar(ctx.evalExpr(args[4])));
        if (typeof b !== "boolean") {
          return b;
        }
        whole = b;
      }
      const rows = Math.trunc(rawRows);
      const cols = Math.trunc(rawCols);
      if (rows < 1 || cols < 1 || minVal > maxVal) {
        return errVal("#VALUE!");
      }
      if (whole && (!Number.isInteger(minVal) || !Number.isInteger(maxVal))) {
        return errVal("#VALUE!");
      }
      if (rows * cols > MAX_ARRAY_CELLS) {
        return errVal("#NUM!");
      }
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
      for (let i = 0; i < items.length; i++) {
        if (whole) {
          const span = maxVal - minVal + 1;
          items[i] = numVal(Math.min(maxVal, minVal + Math.floor(Math.random() * span)));
        } else {
          items[i] = numVal(minVal + Math.random() * (maxVal - minVal));
        }
      }
      return rows === 1 && cols === 1 ? items[0]! : arrVal(rows, cols, items);
    }
    case "ECMA.CEILING": {
      if (args.length < 1 || args.length > 2) {
        return errVal("#VALUE!");
      }
      const num = evalNumArg(ctx, args[0]);
      if (typeof num !== "number") {
        return num;
      }
      const sig = evalNumArg(ctx, args[1], 1);
      if (typeof sig !== "number") {
        return sig;
      }
      if (num === 0 || sig === 0) {
        return numVal(0);
      }
      const step = Math.abs(sig);
      const q = num / step;
      const rounded = Math.abs(q - Math.round(q)) < 1e-12 ? Math.round(q) : Math.ceil(q);
      return numVal(rounded * step);
    }

    // 3. Byte-oriented & East-Asian / Locale Text (11)
    case "LENB": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {
        return s;
      }
      return numVal(utf8ByteLength(s));
    }
    case "LEFTB": {
      if (args.length < 1 || args.length > 2) {
        return errVal("#VALUE!");
      }
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {
        return s;
      }
      const n = evalNumArg(ctx, args[1], 1);
      if (typeof n !== "number") {
        return n;
      }
      const count = Math.trunc(n);
      if (count < 0) {
        return errVal("#VALUE!");
      }
      return strVal(sliceLeftBytes(s, count));
    }
    case "RIGHTB": {
      if (args.length < 1 || args.length > 2) {
        return errVal("#VALUE!");
      }
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {
        return s;
      }
      const n = evalNumArg(ctx, args[1], 1);
      if (typeof n !== "number") {
        return n;
      }
      const count = Math.trunc(n);
      if (count < 0) {
        return errVal("#VALUE!");
      }
      return strVal(sliceRightBytes(s, count));
    }
    case "MIDB": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {
        return s;
      }
      const rawStart = evalNumArg(ctx, args[1]);
      if (typeof rawStart !== "number") {
        return rawStart;
      }
      const rawCount = evalNumArg(ctx, args[2]);
      if (typeof rawCount !== "number") {
        return rawCount;
      }
      const start = Math.trunc(rawStart);
      const count = Math.trunc(rawCount);
      if (start < 1 || count < 0) {
        return errVal("#VALUE!");
      }
      const charStart = byteOffsetToCharIndex(s, start - 1);
      return strVal(sliceLeftBytes(s.slice(charStart), count));
    }
    case "FINDB": {
      if (args.length < 2 || args.length > 3) {
        return errVal("#VALUE!");
      }
      const findText = evalStrArg(ctx, args[0]);
      if (typeof findText !== "string") {
        return findText;
      }
      const withinText = evalStrArg(ctx, args[1]);
      if (typeof withinText !== "string") {
        return withinText;
      }
      const rawStart = evalNumArg(ctx, args[2], 1);
      if (typeof rawStart !== "number") {
        return rawStart;
      }
      const start = Math.trunc(rawStart);
      const totalBytes = utf8ByteLength(withinText);
      if (start < 1 || start > totalBytes + 1) {
        return errVal("#VALUE!");
      }
      const charStart = byteOffsetToCharIndex(withinText, start - 1);
      const found = withinText.indexOf(findText, charStart);
      if (found === -1) {
        return errVal("#VALUE!");
      }
      return numVal(utf8ByteLength(withinText.slice(0, found)) + 1);
    }
    case "SEARCHB": {
      if (args.length < 2 || args.length > 3) {
        return errVal("#VALUE!");
      }
      const findText = evalStrArg(ctx, args[0]);
      if (typeof findText !== "string") {
        return findText;
      }
      const withinText = evalStrArg(ctx, args[1]);
      if (typeof withinText !== "string") {
        return withinText;
      }
      const rawStart = evalNumArg(ctx, args[2], 1);
      if (typeof rawStart !== "number") {
        return rawStart;
      }
      const start = Math.trunc(rawStart);
      const totalBytes = utf8ByteLength(withinText);
      if (start < 1 || start > totalBytes + 1) {
        return errVal("#VALUE!");
      }
      const charStart = byteOffsetToCharIndex(withinText, start - 1);
      const sub = withinText.slice(charStart);
      let relIdx: number;
      if (hasWildcardChars(findText)) {
        const rx = wildcardToSearchRegExp(findText);
        const m = rx.exec(sub);
        relIdx = m ? m.index : -1;
      } else {
        relIdx = sub.toLowerCase().indexOf(findText.toLowerCase());
      }
      if (relIdx === -1) {
        return errVal("#VALUE!");
      }
      return numVal(utf8ByteLength(withinText.slice(0, charStart + relIdx)) + 1);
    }
    case "REPLACEB": {
      if (args.length !== 4) {
        return errVal("#VALUE!");
      }
      const oldText = evalStrArg(ctx, args[0]);
      if (typeof oldText !== "string") {
        return oldText;
      }
      const rawStart = evalNumArg(ctx, args[1]);
      if (typeof rawStart !== "number") {
        return rawStart;
      }
      const rawCount = evalNumArg(ctx, args[2]);
      if (typeof rawCount !== "number") {
        return rawCount;
      }
      const newText = evalStrArg(ctx, args[3]);
      if (typeof newText !== "string") {
        return newText;
      }
      const start = Math.trunc(rawStart);
      const count = Math.trunc(rawCount);
      if (start < 1 || count < 0) {
        return errVal("#VALUE!");
      }
      const startChar = byteOffsetToCharIndex(oldText, start - 1);
      const endChar = byteOffsetToCharIndex(oldText, start - 1 + count);
      return strVal(oldText.slice(0, startChar) + newText + oldText.slice(endChar));
    }
    case "ASC": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {
        return s;
      }
      return strVal(toHalfwidthAsc(s));
    }
    case "DBCS":
    case "JIS": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {
        return s;
      }
      return strVal(toFullwidthDbcs(s));
    }
    case "BAHTTEXT": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const n = evalNumArg(ctx, args[0]);
      if (typeof n !== "number") {
        return n;
      }
      const txt = formatBahtText(n);
      if (typeof txt !== "string") {
        return txt;
      }
      return strVal(txt);
    }

    // 4. Info & XML (3)
    case "CELL": {
      if (args.length < 1 || args.length > 2) {
        return errVal("#VALUE!");
      }
      const rawType = evalStrArg(ctx, args[0]);
      if (typeof rawType !== "string") {
        return rawType;
      }
      const infoType = rawType.trim().toLowerCase();
      let sheet = ctx.currentSheet;
      let row = ctx.currentRow;
      let col = ctx.currentCol;
      if (args.length >= 2 && !isOmittedEmpty(args[1]!)) {
        const ref = ctx.resolveRef(args[1]!);
        if (!ref) {
          return errVal("#VALUE!");
        }
        if ("kind" in ref) {
          return ref;
        }
        sheet = ref.sheetStart;
        row = ref.r0;
        col = ref.c0;
      }
      switch (infoType) {
        case "address": {
          const base = `$${colIndexToLetters(col)}$${row + 1}`;
          if (sheet !== ctx.currentSheet) {
            const sName = ctx.getSheetName(sheet);
            const quoted = /[^A-Za-z0-9_.]/.test(sName)
              ? `'${sName.replaceAll("'", "''")}'`
              : sName;
            return strVal(`${quoted}!${base}`);
          }
          return strVal(base);
        }
        case "col":
          return numVal(col + 1);
        case "row":
          return numVal(row + 1);
        case "contents": {
          const v = ctx.getCellScalar(sheet, row, col);
          return v.kind === "empty" ? numVal(0) : v;
        }
        case "type": {
          const v = ctx.getCellScalar(sheet, row, col);
          if (v.kind === "empty") {
            return strVal("b");
          }
          if (v.kind === "string") {
            return strVal("l");
          }
          return strVal("v");
        }
        case "format":
          return strVal("G");
        case "filename":
          return strVal("");
        case "prefix": {
          const v = ctx.getCellScalar(sheet, row, col);
          return strVal(v.kind === "string" ? "'" : "");
        }
        case "protect":
          return numVal(1);
        case "width":
          return numVal(8);
        case "color":
          return numVal(0);
        case "parentheses":
          return numVal(0);
        default:
          return errVal("#VALUE!");
      }
    }
    case "INFO": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const rawType = evalStrArg(ctx, args[0]);
      if (typeof rawType !== "string") {
        return rawType;
      }
      switch (rawType.trim().toLowerCase()) {
        case "numfile":
          return numVal(1);
        case "origin":
          return strVal("$A$1");
        case "osversion":
          return strVal("macOS");
        case "recalc":
          return strVal("Automatic");
        case "release":
          return strVal("16.0");
        case "system":
          return strVal("mac");
        case "directory":
          return strVal("");
        default:
          return errVal("#VALUE!");
      }
    }
    case "FILTERXML": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const xmlStr = evalStrArg(ctx, args[0]);
      if (typeof xmlStr !== "string") {
        return xmlStr;
      }
      const xpathStr = evalStrArg(ctx, args[1]);
      if (typeof xpathStr !== "string") {
        return xpathStr;
      }
      return evalFilterXml(xmlStr, xpathStr);
    }

    // 5. Excel 365 Analytics (3)
    case "TRIMRANGE": {
      if (args.length < 1 || args.length > 3) {
        return errVal("#VALUE!");
      }
      const rawTrimRows = evalNumArg(ctx, args[1], 3);
      if (typeof rawTrimRows !== "number") {
        return rawTrimRows;
      }
      const rawTrimCols = evalNumArg(ctx, args[2], 3);
      if (typeof rawTrimCols !== "number") {
        return rawTrimCols;
      }
      const trimRows = Math.trunc(rawTrimRows);
      const trimCols = Math.trunc(rawTrimCols);
      if (trimRows < 0 || trimRows > 3 || trimCols < 0 || trimCols > 3) {
        return errVal("#VALUE!");
      }

      // Fast path for sheet range references: trim directly using paged sheet bounds
      const ref = ctx.resolveRef(args[0]!);
      if (ref) {
        if ("kind" in ref) {
          return ref;
        }
        if (ref.sheetStart === ref.sheetEnd) {
          const trimmed = ctx.trimRangeBounds(ref, trimRows, trimCols);
          if ("kind" in trimmed) {
            return trimmed;
          }
          const outRows = trimmed.r1 - trimmed.r0 + 1;
          const outCols = trimmed.c1 - trimmed.c0 + 1;
          if (outRows * outCols > MAX_ARRAY_CELLS) {
            return errVal("#NUM!");
          }
          if (outRows === 1 && outCols === 1) {
            return ctx.getCellScalar(trimmed.sheetStart, trimmed.r0, trimmed.c0);
          }
          const items: Array<FormulaScalar> = new Array<FormulaScalar>(outRows * outCols);
          let idx = 0;
          for (let r = trimmed.r0; r <= trimmed.r1; r++) {
            for (let c = trimmed.c0; c <= trimmed.c1; c++) {
              items[idx++] = ctx.getCellScalar(trimmed.sheetStart, r, c);
            }
          }
          return arrVal(outRows, outCols, items);
        }
      }

      // General path for array expressions: find bounds directly without intermediate 2D copy
      const mat = getMatrix(ctx, args[0]!);
      if ("kind" in mat) {
        return mat;
      }
      if (mat.rows === 0 || mat.cols === 0) {
        return errVal("#CALC!");
      }
      let rStart = 0;
      let rEnd = mat.rows - 1;
      let cStart = 0;
      let cEnd = mat.cols - 1;

      const isRowBlank = (r: number): boolean => {
        for (let c = cStart; c <= cEnd; c++) {
          if (mat.get(r, c).kind !== "empty") {
            return false;
          }
        }
        return true;
      };
      if (trimRows === 1 || trimRows === 3) {
        while (rStart <= rEnd && isRowBlank(rStart)) {rStart++;}
      }
      if (trimRows === 2 || trimRows === 3) {
        while (rEnd >= rStart && isRowBlank(rEnd)) {rEnd--;}
      }
      if (rStart > rEnd) {
        return errVal("#CALC!");
      }

      const isColBlank = (c: number): boolean => {
        for (let r = rStart; r <= rEnd; r++) {
          if (mat.get(r, c).kind !== "empty") {
            return false;
          }
        }
        return true;
      };
      if (trimCols === 1 || trimCols === 3) {
        while (cStart <= cEnd && isColBlank(cStart)) {cStart++;}
      }
      if (trimCols === 2 || trimCols === 3) {
        while (cEnd >= cStart && isColBlank(cEnd)) {cEnd--;}
      }
      if (cStart > cEnd) {
        return errVal("#CALC!");
      }

      const outRows = rEnd - rStart + 1;
      const outCols = cEnd - cStart + 1;
      if (outRows * outCols > MAX_ARRAY_CELLS) {
        return errVal("#NUM!");
      }
      if (outRows === 1 && outCols === 1) {
        return mat.get(rStart, cStart);
      }
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(outRows * outCols);
      let idx = 0;
      for (let r = rStart; r <= rEnd; r++) {
        for (let c = cStart; c <= cEnd; c++) {
          items[idx++] = mat.get(r, c);
        }
      }
      return arrVal(outRows, outCols, items);
    }
    case "GROUPBY":
      return evalGroupBy(ctx, args);
    case "PIVOTBY":
      return evalPivotBy(ctx, args);

    default:
      return undefined;
  }
}
