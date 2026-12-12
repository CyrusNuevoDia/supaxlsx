import {
  asScalar,
  clampRange,
  coerceToBool,
  coerceToNumber,
  evalNumArg,
  evalStrArg,
  forEachArgScalar,
  getMatrix,
  isOmittedEmpty,
} from "./functions";
import type { EvalContext } from "./functions";
import {
  calcModeSingle,
  calcPercentileExcUnsorted,
  calcPercentileIncUnsorted,
  quickselect,
} from "./fn-stats";
import { MAX_ARRAY_CELLS, arrVal, errVal, numVal, strVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaScalar, FormulaValue } from "./types";

const MAX_BIT_VAL = 281_474_976_710_656; // 2^48
const NESTED_AGG_RE = /\b(?:SUBTOTAL|AGGREGATE)\s*\(/i;

function gcdTwo(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcmTwo(a: number, b: number): number {
  if (a === 0 || b === 0) {return 0;}
  return Math.abs(Math.trunc(a) / gcdTwo(a, b)) * Math.abs(Math.trunc(b));
}

function extractNumericMatrix(
  ctx: EvalContext,
  ast: FormulaAST,
): { rows: number; cols: number; data: Float64Array } | ErrorVal {
  const mat = getMatrix(ctx, ast);
  if ("kind" in mat) {return mat;}
  if (mat.rows === 0 || mat.cols === 0) {return errVal("#VALUE!");}
  if (mat.rows * mat.cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
  const data = new Float64Array(mat.rows * mat.cols);
  for (let r = 0; r < mat.rows; r++) {
    for (let c = 0; c < mat.cols; c++) {
      const sc = mat.get(r, c);
      if (sc.kind === "error") {return sc;}
      if (sc.kind !== "number") {return errVal("#VALUE!");}
      data[r * mat.cols + c] = sc.value;
    }
  }
  return { rows: mat.rows, cols: mat.cols, data };
}

function matrixDet(n: number, src: Float64Array): number {
  const a = new Float64Array(src);
  let det = 1;
  for (let i = 0; i < n; i++) {
    let pivotRow = i;
    let maxAbs = Math.abs(a[i * n + i]!);
    for (let r = i + 1; r < n; r++) {
      const v = Math.abs(a[r * n + i]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) {return 0;}
    if (pivotRow !== i) {
      for (let c = i; c < n; c++) {
        const tmp = a[i * n + c]!;
        a[i * n + c] = a[pivotRow * n + c]!;
        a[pivotRow * n + c] = tmp;
      }
      det = -det;
    }
    const pivot = a[i * n + i]!;
    det *= pivot;
    for (let r = i + 1; r < n; r++) {
      const factor = a[r * n + i]! / pivot;
      for (let c = i + 1; c < n; c++) {
        a[r * n + c] = a[r * n + c]! - factor * a[i * n + c]!;
      }
    }
  }
  return det;
}

function matrixInverse(n: number, src: Float64Array): Float64Array | null {
  const aug = new Float64Array(n * n * 2);
  const stride = n * 2;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      aug[r * stride + c] = src[r * n + c]!;
    }
    aug[r * stride + n + r] = 1;
  }

  for (let i = 0; i < n; i++) {
    let pivotRow = i;
    let maxAbs = Math.abs(aug[i * stride + i]!);
    for (let r = i + 1; r < n; r++) {
      const v = Math.abs(aug[r * stride + i]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) {return null;}
    if (pivotRow !== i) {
      for (let c = 0; c < stride; c++) {
        const tmp = aug[i * stride + c]!;
        aug[i * stride + c] = aug[pivotRow * stride + c]!;
        aug[pivotRow * stride + c] = tmp;
      }
    }
    const pivot = aug[i * stride + i]!;
    for (let c = 0; c < stride; c++) {
      aug[i * stride + c] = aug[i * stride + c]! / pivot;
    }
    for (let r = 0; r < n; r++) {
      if (r === i) {continue;}
      const factor = aug[r * stride + i]!;
      if (factor === 0) {continue;}
      for (let c = 0; c < stride; c++) {
        aug[r * stride + c] = aug[r * stride + c]! - factor * aug[i * stride + c]!;
      }
    }
  }

  const out = new Float64Array(n * n);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      out[r * n + c] = aug[r * stride + n + c]!;
    }
  }
  return out;
}

function evalSumX(
  ctx: EvalContext,
  astX: FormulaAST,
  astY: FormulaAST,
  mode: 0 | 1 | 2,
): FormulaValue {
  const mx = getMatrix(ctx, astX);
  if ("kind" in mx) {return mx;}
  const my = getMatrix(ctx, astY);
  if ("kind" in my) {return my;}
  const totalX = mx.rows * mx.cols;
  const totalY = my.rows * my.cols;
  if (totalX !== totalY) {return errVal("#N/A");}
  let sum = 0;
  if (mx.rows === my.rows && mx.cols === my.cols) {
    for (let r = 0; r < mx.rows; r++) {
      for (let c = 0; c < mx.cols; c++) {
        const sx = mx.get(r, c);
        if (sx.kind === "error") {return sx;}
        const sy = my.get(r, c);
        if (sy.kind === "error") {return sy;}
        if (sx.kind === "number" && sy.kind === "number") {
          const x = sx.value;
          const y = sy.value;
          if (mode === 0) {sum += x * x - y * y;}
          else if (mode === 1) {sum += x * x + y * y;}
          else {const d = x - y; sum += d * d;}
        }
      }
    }
  } else {
    for (let i = 0; i < totalX; i++) {
      const sx = mx.get(Math.floor(i / mx.cols), i % mx.cols);
      if (sx.kind === "error") {return sx;}
      const sy = my.get(Math.floor(i / my.cols), i % my.cols);
      if (sy.kind === "error") {return sy;}
      if (sx.kind === "number" && sy.kind === "number") {
        const x = sx.value;
        const y = sy.value;
        if (mode === 0) {sum += x * x - y * y;}
        else if (mode === 1) {sum += x * x + y * y;}
        else {const d = x - y; sum += d * d;}
      }
    }
  }
  return numVal(sum);
}

function toRoman(num: number, form: number): string {
  // Excel ROMAN supports forms 0 (classic) through 4 (most concise)
  const tables: Array<Array<[number, string]>> = [
    // Form 0 (classic)
    [
      [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"],
      [100, "C"], [90, "XC"], [50, "L"], [40, "XL"],
      [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
    ],
    // Form 1
    [
      [1000, "M"], [950, "LM"], [900, "CM"], [500, "D"], [450, "LD"], [400, "CD"],
      [100, "C"], [95, "VC"], [90, "XC"], [50, "L"], [45, "VL"], [40, "XL"],
      [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
    ],
    // Form 2
    [
      [1000, "M"], [990, "XM"], [950, "LM"], [900, "CM"], [500, "D"], [490, "XD"], [450, "LD"], [400, "CD"],
      [100, "C"], [99, "IC"], [95, "VC"], [90, "XC"], [50, "L"], [49, "IL"], [45, "VL"], [40, "XL"],
      [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
    ],
    // Form 3
    [
      [1000, "M"], [995, "VM"], [990, "XM"], [950, "LM"], [900, "CM"],
      [500, "D"], [495, "VD"], [490, "XD"], [450, "LD"], [400, "CD"],
      [100, "C"], [99, "IC"], [95, "VC"], [90, "XC"], [50, "L"], [49, "IL"], [45, "VL"], [40, "XL"],
      [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
    ],
    // Form 4 (simplified)
    [
      [1000, "M"], [999, "IM"], [995, "VM"], [990, "XM"], [950, "LM"], [900, "CM"],
      [500, "D"], [499, "ID"], [495, "VD"], [490, "XD"], [450, "LD"], [400, "CD"],
      [100, "C"], [99, "IC"], [95, "VC"], [90, "XC"], [50, "L"], [49, "IL"], [45, "VL"], [40, "XL"],
      [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
    ],
  ];
  const pairs = tables[Math.min(4, Math.max(0, form))]!;
  let rem = num;
  let out = "";
  for (const [val, sym] of pairs) {
    while (rem >= val) {
      out += sym;
      rem -= val;
    }
  }
  return out;
}

const ROMAN_VALS = new Map<string, number>([
  ["I", 1],
  ["V", 5],
  ["X", 10],
  ["L", 50],
  ["C", 100],
  ["D", 500],
  ["M", 1000],
]);

function fromRoman(raw: string): number | ErrorVal {
  let s = raw.trim().toUpperCase();
  if (s.length === 0) {return 0;}
  let sign = 1;
  if (s.startsWith("-")) {
    sign = -1;
    s = s.slice(1);
    if (s.length === 0) {return errVal("#VALUE!");}
  }
  let total = 0;
  let prev = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const v = ROMAN_VALS.get(s[i]!);
    if (v === undefined) {return errVal("#VALUE!");}
    if (v < prev) {
      total -= v;
    } else {
      total += v;
      prev = v;
    }
  }
  return total * sign;
}

function evalSignedRadixToDec(
  raw: string,
  radix: number,
  maxDigits: number,
  signThreshold: number,
  fullRange: number,
): number | ErrorVal {
  const s = raw.trim().toUpperCase();
  if (s.length === 0 || s.length > maxDigits) {return errVal("#NUM!");}
  let val = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    let digit: number;
    if (ch >= 48 && ch <= 57) {digit = ch - 48;}
    else if (ch >= 65 && ch <= 90) {digit = ch - 55;}
    else {return errVal("#NUM!");}
    if (digit >= radix) {return errVal("#NUM!");}
    val = val * radix + digit;
  }
  return val >= signThreshold ? val - fullRange : val;
}

function evalDecToSignedRadix(
  numRaw: number,
  placesRaw: number | undefined,
  radix: number,
  minVal: number,
  maxVal: number,
  fullRange: number,
  negWidth: number,
): string | ErrorVal {
  const n = Math.trunc(numRaw);
  if (n < minVal || n > maxVal) {return errVal("#NUM!");}
  if (n < 0) {
    const unsigned = fullRange + n;
    return unsigned.toString(radix).toUpperCase().padStart(negWidth, "0");
  }
  const str = n.toString(radix).toUpperCase();
  if (placesRaw !== undefined) {
    const places = Math.trunc(placesRaw);
    if (places < str.length || places > negWidth) {return errVal("#NUM!");}
    return str.padStart(places, "0");
  }
  return str;
}

function evalAggregate(ctx: EvalContext, args: ReadonlyArray<FormulaAST>): FormulaValue {
  if (args.length < 3) {return errVal("#VALUE!");}
  const fnRaw = evalNumArg(ctx, args[0]);
  if (typeof fnRaw !== "number") {return fnRaw;}
  const optRaw = evalNumArg(ctx, args[1]);
  if (typeof optRaw !== "number") {return optRaw;}
  const fnNum = Math.trunc(fnRaw);
  const opt = Math.trunc(optRaw);
  if (fnNum < 1 || fnNum > 19 || opt < 0 || opt > 7) {return errVal("#VALUE!");}

  const ignoreNested = opt <= 3;
  const ignoreErrors = opt === 2 || opt === 3 || opt === 6 || opt === 7;
  const needsK = fnNum >= 14 && fnNum <= 19;
  if (needsK && args.length < 4) {return errVal("#VALUE!");}

  const dataEnd = needsK ? 3 : args.length;
  const needsArray = fnNum >= 12;
  const needsWelford = fnNum === 7 || fnNum === 8 || fnNum === 10 || fnNum === 11;
  const nums: Array<number> | null = needsArray ? [] : null;
  let count = 0;
  let nonEmptyCount = 0;
  let sum = 0;
  let prod = 1;
  let minVal = Infinity;
  let maxVal = -Infinity;
  let mean = 0;
  let m2 = 0;

  const pushNum = (x: number): void => {
    if (nums !== null) {
      nums.push(x);
      return;
    }
    count++;
    if (needsWelford) {
      const delta = x - mean;
      mean += delta / count;
      m2 += delta * (x - mean);
    } else if (fnNum === 1 || fnNum === 9) {
      sum += x;
    } else if (fnNum === 4) {
      if (x > maxVal) {maxVal = x;}
    } else if (fnNum === 5) {
      if (x < minVal) {minVal = x;}
    } else if (fnNum === 6) {
      prod *= x;
    }
  };

  for (let ai = 2; ai < dataEnd; ai++) {
    const arg = args[ai]!;
    const ref = ctx.resolveRef(arg);
    if (ref) {
      if ("kind" in ref) {
        if (!ignoreErrors) {return ref;}
        continue;
      }
      const cr = clampRange(ctx, ref);
      for (let s = cr.sheetStart; s <= cr.sheetEnd; s++) {
        const err = ctx.forEachRangeScalar(s, cr.r0, cr.c0, cr.r1, cr.c1, (sc, r, c) => {
          if (ignoreNested) {
            const f = ctx.getCellFormula(s, r, c);
            if (f !== null && NESTED_AGG_RE.test(f)) {return;}
          }
          if (sc.kind === "error") {
            if (!ignoreErrors) {return sc;}
            return;
          }
          nonEmptyCount++;
          if (sc.kind === "number") {
            pushNum(sc.value);
          }
        });
        if (err) {return err;}
      }
      continue;
    }

    const ev = ctx.evalExpr(arg);
    if (ev.kind === "error") {
      if (!ignoreErrors) {return ev;}
      continue;
    }
    if (ev.kind === "lambda") {return errVal("#VALUE!");}
    if (ev.kind === "array") {
      for (const sc of ev.items) {
        if (sc.kind === "error") {
          if (!ignoreErrors) {return sc;}
          continue;
        }
        if (sc.kind === "empty") {continue;}
        nonEmptyCount++;
        if (sc.kind === "number") {pushNum(sc.value);}
      }
    } else if (ev.kind !== "empty") {
      nonEmptyCount++;
      if (ev.kind === "number") {pushNum(ev.value);}
      else if (fnNum !== 3) {
        const n = coerceToNumber(ev);
        if (typeof n === "number") {pushNum(n);}
        else if (!ignoreErrors) {return n;}
      }
    }
  }

  switch (fnNum) {
    case 1: // AVERAGE
      return count === 0 ? errVal("#DIV/0!") : numVal(sum / count);
    case 2: // COUNT
      return numVal(count);
    case 3: // COUNTA
      return numVal(nonEmptyCount);
    case 4: // MAX
      return numVal(count === 0 ? 0 : maxVal);
    case 5: // MIN
      return numVal(count === 0 ? 0 : minVal);
    case 6: // PRODUCT
      return numVal(count === 0 ? 0 : prod);
    case 7: // STDEV.S
    case 8: // STDEV.P
    case 10: // VAR.S
    case 11: { // VAR.P
      const isPop = fnNum === 8 || fnNum === 11;
      if (count < (isPop ? 1 : 2)) {return errVal("#DIV/0!");}
      const v = Math.max(0, m2) / (isPop ? count : count - 1);
      return numVal(fnNum === 7 || fnNum === 8 ? Math.sqrt(v) : v);
    }
    case 9: // SUM
      return numVal(sum);
    case 12: { // MEDIAN
      const arr = nums!;
      if (arr.length === 0) {return errVal("#NUM!");}
      const mid = arr.length >>> 1;
      const hiVal = quickselect(arr, mid);
      if (arr.length % 2 === 1) {return numVal(hiVal);}
      let loVal = arr[0]!;
      for (let i = 1; i < mid; i++) {
        if (arr[i]! > loVal) {loVal = arr[i]!;}
      }
      return numVal((loVal + hiVal) / 2);
    }
    case 13: { // MODE.SNGL
      const res = calcModeSingle(nums!);
      return typeof res === "number" ? numVal(res) : res;
    }
    case 14: // LARGE
    case 15: { // SMALL
      const arr = nums!;
      const kRaw = evalNumArg(ctx, args[3]);
      if (typeof kRaw !== "number") {return kRaw;}
      const k = Math.trunc(kRaw);
      if (k < 1 || k > arr.length) {return errVal("#NUM!");}
      const targetIdx = fnNum === 14 ? arr.length - k : k - 1;
      return numVal(quickselect(arr, targetIdx));
    }
    case 16: // PERCENTILE.INC
    case 18: { // PERCENTILE.EXC
      const k = evalNumArg(ctx, args[3]);
      if (typeof k !== "number") {return k;}
      const res = fnNum === 16
        ? calcPercentileIncUnsorted(nums!, k)
        : calcPercentileExcUnsorted(nums!, k);
      return typeof res === "number" ? numVal(res) : res;
    }
    case 17: // QUARTILE.INC
    case 19: { // QUARTILE.EXC
      const qRaw = evalNumArg(ctx, args[3]);
      if (typeof qRaw !== "number") {return qRaw;}
      const q = Math.trunc(qRaw);
      if (fnNum === 19) {
        if (q < 1 || q > 3) {return errVal("#NUM!");}
        const res = calcPercentileExcUnsorted(nums!, q / 4);
        return typeof res === "number" ? numVal(res) : res;
      }
      if (q < 0 || q > 4) {return errVal("#NUM!");}
      const res = calcPercentileIncUnsorted(nums!, q / 4);
      return typeof res === "number" ? numVal(res) : res;
    }
    default:
      return errVal("#VALUE!");
  }
}

export function evalMathFunction(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | null {
  switch (fnName) {
    case "ASIN": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x < -1 || x > 1) {return errVal("#NUM!");}
      return numVal(Math.asin(x));
    }
    case "ACOS": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x < -1 || x > 1) {return errVal("#NUM!");}
      return numVal(Math.acos(x));
    }
    case "ATAN": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      return numVal(Math.atan(x));
    }
    case "ATAN2": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      // Excel ATAN2(x_num, y_num) has reversed argument order vs Math.atan2(y, x)!
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const y = evalNumArg(ctx, args[1]);
      if (typeof y !== "number") {return y;}
      if (x === 0 && y === 0) {return errVal("#DIV/0!");}
      return numVal(Math.atan2(y, x));
    }
    case "SINH": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const r = Math.sinh(x);
      return Number.isFinite(r) ? numVal(r) : errVal("#NUM!");
    }
    case "COSH": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const r = Math.cosh(x);
      return Number.isFinite(r) ? numVal(r) : errVal("#NUM!");
    }
    case "TANH": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      return numVal(Math.tanh(x));
    }
    case "ASINH": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      return numVal(Math.asinh(x));
    }
    case "ACOSH": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x < 1) {return errVal("#NUM!");}
      return numVal(Math.acosh(x));
    }
    case "ATANH": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x <= -1 || x >= 1) {return errVal("#NUM!");}
      return numVal(Math.atanh(x));
    }
    case "COT": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const t = Math.tan(x);
      if (t === 0) {return errVal("#DIV/0!");}
      return numVal(1 / t);
    }
    case "CSC": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const s = Math.sin(x);
      if (s === 0) {return errVal("#DIV/0!");}
      return numVal(1 / s);
    }
    case "SEC": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const c = Math.cos(x);
      if (c === 0) {return errVal("#DIV/0!");}
      return numVal(1 / c);
    }

    case "GCD":
    case "LCM": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums: Array<number> = [];
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty" && fromRange) {return;}
          if (v.kind === "number") {
            nums.push(v.value);
          } else if (!fromRange) {
            const n = coerceToNumber(v);
            if (typeof n !== "number") {return n;}
            nums.push(n);
          }
        });
        if (err) {return err;}
      }
      if (nums.length === 0) {return numVal(0);}
      for (const x of nums) {
        if (x < 0 || x >= 2 ** 53) {return errVal("#NUM!");}
      }
      let acc = Math.trunc(nums[0]!);
      for (let i = 1; i < nums.length; i++) {
        acc = fnName === "GCD" ? gcdTwo(acc, nums[i]!) : lcmTwo(acc, nums[i]!);
        if (!Number.isFinite(acc)) {return errVal("#NUM!");}
      }
      return numVal(acc);
    }

    case "EVEN": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x === 0) {return numVal(0);}
      const mag = Math.ceil(Math.abs(x) / 2) * 2;
      return numVal(x > 0 ? mag : -mag);
    }

    case "ODD": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x === 0) {return numVal(1);}
      const mag = Math.ceil((Math.abs(x) - 1) / 2) * 2 + 1;
      return numVal(x > 0 ? mag : -mag);
    }

    case "QUOTIENT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const num = evalNumArg(ctx, args[0]);
      if (typeof num !== "number") {return num;}
      const den = evalNumArg(ctx, args[1]);
      if (typeof den !== "number") {return den;}
      if (den === 0) {return errVal("#DIV/0!");}
      return numVal(Math.trunc(num / den));
    }

    case "ISO.CEILING":
    case "CEILING.PRECISE": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const sigRaw = evalNumArg(ctx, args[1], 1);
      if (typeof sigRaw !== "number") {return sigRaw;}
      const sig = Math.abs(sigRaw);
      if (x === 0 || sig === 0) {return numVal(0);}
      return numVal(Math.ceil(x / sig) * sig);
    }

    case "FLOOR.PRECISE": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const sigRaw = evalNumArg(ctx, args[1], 1);
      if (typeof sigRaw !== "number") {return sigRaw;}
      const sig = Math.abs(sigRaw);
      if (x === 0 || sig === 0) {return numVal(0);}
      return numVal(Math.floor(x / sig) * sig);
    }

    case "SUMX2MY2":
    case "SUMX2PY2":
    case "SUMXMY2": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const mode = fnName === "SUMX2MY2" ? 0 : fnName === "SUMX2PY2" ? 1 : 2;
      return evalSumX(ctx, args[0]!, args[1]!, mode);
    }

    case "SERIESSUM": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const n = evalNumArg(ctx, args[1]);
      if (typeof n !== "number") {return n;}
      const m = evalNumArg(ctx, args[2]);
      if (typeof m !== "number") {return m;}
      const coeffs: Array<number> = [];
      const err = forEachArgScalar(ctx, args[3]!, (v, fromRange) => {
        if (v.kind === "empty" && fromRange) {return;}
        if (v.kind === "number") {coeffs.push(v.value);}
        else {
          const c = coerceToNumber(v);
          if (typeof c !== "number") {return c;}
          coeffs.push(c);
        }
      });
      if (err) {return err;}
      let sum = 0;
      for (let i = 0; i < coeffs.length; i++) {
        sum += coeffs[i]! * x ** (n + i * m);
      }
      return Number.isFinite(sum) ? numVal(sum) : errVal("#NUM!");
    }

    case "SQRTPI": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      if (x < 0) {return errVal("#NUM!");}
      return numVal(Math.sqrt(x * Math.PI));
    }

    case "MULTINOMIAL": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums: Array<number> = [];
      for (const a of args) {
        const err = forEachArgScalar(ctx, a, (v, fromRange) => {
          if (v.kind === "empty" && fromRange) {return;}
          if (v.kind === "number") {nums.push(v.value);}
          else if (!fromRange) {
            const n = coerceToNumber(v);
            if (typeof n !== "number") {return n;}
            nums.push(n);
          }
        });
        if (err) {return err;}
      }
      let res = 1;
      let total = 0;
      for (const raw of nums) {
        const k = Math.trunc(raw);
        if (k < 0) {return errVal("#NUM!");}
        for (let i = 1; i <= k; i++) {
          total++;
          res = (res * total) / i;
          if (!Number.isFinite(res)) {return errVal("#NUM!");}
        }
      }
      return numVal(Math.round(res));
    }

    case "MMULT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const a = extractNumericMatrix(ctx, args[0]!);
      if ("kind" in a) {return a;}
      const b = extractNumericMatrix(ctx, args[1]!);
      if ("kind" in b) {return b;}
      if (a.cols !== b.rows) {return errVal("#VALUE!");}
      const outLen = a.rows * b.cols;
      if (outLen > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const out = new Float64Array(outLen);
      const aData = a.data;
      const bData = b.data;
      const aRows = a.rows;
      const inner = a.cols;
      const bCols = b.cols;
      // ikj loop order keeps bData and out accesses contiguous in L1 cache
      for (let r = 0; r < aRows; r++) {
        const aRowOff = r * inner;
        const oRowOff = r * bCols;
        for (let k = 0; k < inner; k++) {
          const aik = aData[aRowOff + k]!;
          if (aik === 0) {continue;}
          const bRowOff = k * bCols;
          for (let c = 0; c < bCols; c++) {
            out[oRowOff + c] = out[oRowOff + c]! + aik * bData[bRowOff + c]!;
          }
        }
      }
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(outLen);
      for (let i = 0; i < outLen; i++) {
        items[i] = numVal(out[i]!);
      }
      return arrVal(aRows, bCols, items);
    }

    case "MDETERM": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const m = extractNumericMatrix(ctx, args[0]!);
      if ("kind" in m) {return m;}
      if (m.rows !== m.cols) {return errVal("#VALUE!");}
      const det = matrixDet(m.rows, m.data);
      return Number.isFinite(det) ? numVal(det) : errVal("#NUM!");
    }

    case "MINVERSE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const m = extractNumericMatrix(ctx, args[0]!);
      if ("kind" in m) {return m;}
      if (m.rows !== m.cols) {return errVal("#VALUE!");}
      const inv = matrixInverse(m.rows, m.data);
      if (!inv) {return errVal("#NUM!");}
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(m.rows * m.cols);
      for (let i = 0; i < inv.length; i++) {
        items[i] = numVal(inv[i]!);
      }
      return arrVal(m.rows, m.cols, items);
    }

    case "AGGREGATE":
      return evalAggregate(ctx, args);

    case "BASE": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const numRaw = evalNumArg(ctx, args[0]);
      if (typeof numRaw !== "number") {return numRaw;}
      const radixRaw = evalNumArg(ctx, args[1]);
      if (typeof radixRaw !== "number") {return radixRaw;}
      const minLenRaw = evalNumArg(ctx, args[2], 0);
      if (typeof minLenRaw !== "number") {return minLenRaw;}
      const n = Math.trunc(numRaw);
      const radix = Math.trunc(radixRaw);
      const minLen = Math.trunc(minLenRaw);
      if (n < 0 || n >= 2 ** 53 || radix < 2 || radix > 36 || minLen < 0 || minLen > 255) {
        return errVal("#NUM!");
      }
      const out = n.toString(radix).toUpperCase();
      return strVal(minLen > out.length ? out.padStart(minLen, "0") : out);
    }

    case "DECIMAL": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const radixRaw = evalNumArg(ctx, args[1]);
      if (typeof radixRaw !== "number") {return radixRaw;}
      const radix = Math.trunc(radixRaw);
      if (radix < 2 || radix > 36) {return errVal("#NUM!");}
      const s = text.trim().toUpperCase();
      if (s.length === 0 || s.length > 255) {return errVal("#NUM!");}
      let val = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        let d: number;
        if (ch >= 48 && ch <= 57) {d = ch - 48;}
        else if (ch >= 65 && ch <= 90) {d = ch - 55;}
        else {return errVal("#NUM!");}
        if (d >= radix) {return errVal("#NUM!");}
        val = val * radix + d;
      }
      return Number.isFinite(val) ? numVal(val) : errVal("#NUM!");
    }

    case "BIN2DEC": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const res = evalSignedRadixToDec(s, 2, 10, 512, 1024);
      return typeof res === "number" ? numVal(res) : res;
    }
    case "DEC2BIN": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const n = evalNumArg(ctx, args[0]);
      if (typeof n !== "number") {return n;}
      let places: number | undefined;
      if (args.length === 2 && !isOmittedEmpty(args[1]!)) {
        const p = evalNumArg(ctx, args[1]);
        if (typeof p !== "number") {return p;}
        places = p;
      }
      const res = evalDecToSignedRadix(n, places, 2, -512, 511, 1024, 10);
      return typeof res === "string" ? strVal(res) : res;
    }

    case "HEX2DEC": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const res = evalSignedRadixToDec(s, 16, 10, 549_755_813_888, 1_099_511_627_776);
      return typeof res === "number" ? numVal(res) : res;
    }
    case "DEC2HEX": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const n = evalNumArg(ctx, args[0]);
      if (typeof n !== "number") {return n;}
      let places: number | undefined;
      if (args.length === 2 && !isOmittedEmpty(args[1]!)) {
        const p = evalNumArg(ctx, args[1]);
        if (typeof p !== "number") {return p;}
        places = p;
      }
      const res = evalDecToSignedRadix(n, places, 16, -549_755_813_888, 549_755_813_887, 1_099_511_627_776, 10);
      return typeof res === "string" ? strVal(res) : res;
    }

    case "OCT2DEC": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const s = evalStrArg(ctx, args[0]);
      if (typeof s !== "string") {return s;}
      const res = evalSignedRadixToDec(s, 8, 10, 536_870_912, 1_073_741_824);
      return typeof res === "number" ? numVal(res) : res;
    }
    case "DEC2OCT": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const n = evalNumArg(ctx, args[0]);
      if (typeof n !== "number") {return n;}
      let places: number | undefined;
      if (args.length === 2 && !isOmittedEmpty(args[1]!)) {
        const p = evalNumArg(ctx, args[1]);
        if (typeof p !== "number") {return p;}
        places = p;
      }
      const res = evalDecToSignedRadix(n, places, 8, -536_870_912, 536_870_911, 1_073_741_824, 10);
      return typeof res === "string" ? strVal(res) : res;
    }

    case "ROMAN": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const numRaw = evalNumArg(ctx, args[0]);
      if (typeof numRaw !== "number") {return numRaw;}
      const n = Math.trunc(numRaw);
      if (n < 0 || n > 3999) {return errVal("#VALUE!");}
      if (n === 0) {return strVal("");}
      let form = 0;
      if (args.length === 2 && !isOmittedEmpty(args[1]!)) {
        const sc = asScalar(ctx.evalExpr(args[1]!));
        if (sc.kind === "error") {return sc;}
        if (sc.kind === "bool") {
          form = sc.value ? 0 : 4;
        } else {
          const fNum = coerceToNumber(sc);
          if (typeof fNum !== "number") {return fNum;}
          form = Math.trunc(fNum);
          if (form < 0 || form > 4) {return errVal("#VALUE!");}
        }
      }
      return strVal(toRoman(n, form));
    }

    case "ARABIC": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const txt = evalStrArg(ctx, args[0]);
      if (typeof txt !== "string") {return txt;}
      const res = fromRoman(txt);
      return typeof res === "number" ? numVal(res) : res;
    }

    case "DELTA": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const a = evalNumArg(ctx, args[0]);
      if (typeof a !== "number") {return a;}
      const b = evalNumArg(ctx, args[1], 0);
      if (typeof b !== "number") {return b;}
      return numVal(a === b ? 1 : 0);
    }

    case "GESTEP": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const a = evalNumArg(ctx, args[0]);
      if (typeof a !== "number") {return a;}
      const step = evalNumArg(ctx, args[1], 0);
      if (typeof step !== "number") {return step;}
      return numVal(a >= step ? 1 : 0);
    }

    case "BITAND":
    case "BITOR":
    case "BITXOR": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const aRaw = evalNumArg(ctx, args[0]);
      if (typeof aRaw !== "number") {return aRaw;}
      const bRaw = evalNumArg(ctx, args[1]);
      if (typeof bRaw !== "number") {return bRaw;}
      const a = Math.trunc(aRaw);
      const b = Math.trunc(bRaw);
      if (a < 0 || b < 0 || a >= MAX_BIT_VAL || b >= MAX_BIT_VAL) {return errVal("#NUM!");}
      const ba = BigInt(a);
      const bb = BigInt(b);
      const res = fnName === "BITAND" ? ba & bb : fnName === "BITOR" ? ba | bb : ba ^ bb;
      return numVal(Number(res));
    }

    case "BITLSHIFT":
    case "BITRSHIFT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (typeof nRaw !== "number") {return nRaw;}
      const sRaw = evalNumArg(ctx, args[1]);
      if (typeof sRaw !== "number") {return sRaw;}
      const n = Math.trunc(nRaw);
      const s = Math.trunc(sRaw);
      if (n < 0 || n >= MAX_BIT_VAL || Math.abs(s) > 53) {return errVal("#NUM!");}
      const effectiveLeft = fnName === "BITLSHIFT" ? s : -s;
      if (effectiveLeft === 0) {return numVal(n);}
      if (effectiveLeft > 0) {
        const res = BigInt(n) << BigInt(effectiveLeft);
        if (res >= BigInt(MAX_BIT_VAL)) {return errVal("#NUM!");}
        return numVal(Number(res));
      }
      const res = BigInt(n) >> BigInt(-effectiveLeft);
      return numVal(Number(res));
    }

    case "RAND": {
      if (args.length !== 0) {return errVal("#VALUE!");}
      return numVal(Math.random());
    }

    case "RANDBETWEEN": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const loRaw = evalNumArg(ctx, args[0]);
      if (typeof loRaw !== "number") {return loRaw;}
      const hiRaw = evalNumArg(ctx, args[1]);
      if (typeof hiRaw !== "number") {return hiRaw;}
      const lo = Math.ceil(loRaw);
      const hi = Math.floor(hiRaw);
      if (lo > hi) {return errVal("#NUM!");}
      return numVal(lo + Math.floor(Math.random() * (hi - lo + 1)));
    }

    default:
      return null;
  }
}

export { coerceToBool };
