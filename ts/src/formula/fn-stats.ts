import {
  asScalar,
  coerceToBool,
  coerceToNumber,
  evalNumArg,
  forEachArgScalar,
  getMatrix,
  isOmittedEmpty,
} from "./functions";
import type { EvalContext } from "./functions";
import { arrVal, errVal, numVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaScalar, FormulaValue } from "./types";

const SQRT_2 = Math.SQRT2;
const SQRT_2PI = Math.sqrt(2 * Math.PI);
const INV_SQRT_PI = 1 / Math.sqrt(Math.PI);

/**
 * High-precision erfc(x) via Maclaurin series (|x| <= 2.5) and Legendre continued fraction (|x| > 2.5),
 * accurate to ~1e-15 relative error across the full double-precision domain (including extreme tails z = +/-5..8).
 */
function erfcHighPrec(x: number): number {
  const z = Math.abs(x);
  if (z === 0) {return 1;}

  let res: number;
  if (z <= 2.5) {
    const z2 = z * z;
    let term = z;
    let sum = z;
    for (let n = 1; n <= 40; n++) {
      term *= -z2 / n;
      const contrib = term / (2 * n + 1);
      sum += contrib;
      if (Math.abs(contrib) <= Math.abs(sum) * 1e-16) {break;}
    }
    res = 1 - 2 * INV_SQRT_PI * sum;
  } else {
    let cf = 0;
    for (let n = 50; n >= 1; n--) {
      cf = (n * 0.5) / (z + cf);
    }
    res = (Math.exp(-z * z) * INV_SQRT_PI) / (z + cf);
  }

  return x < 0 ? 2 - res : res;
}

function normSCDF(z: number): number {
  return 0.5 * erfcHighPrec(-z / SQRT_2);
}

function normSPDF(z: number): number {
  return Math.exp(-0.5 * z * z) / SQRT_2PI;
}

/**
 * Acklam's rational approximation for inverse standard normal CDF + 1 Halley refinement step.
 */
function normSInv(p: number): number {
  const a1 = -3.969683028665376e1;
  const a2 = 2.209460984245205e2;
  const a3 = -2.759285104469687e2;
  const a4 = 1.383577518672690e2;
  const a5 = -3.066479806614716e1;
  const a6 = 2.506628277459239e0;

  const b1 = -5.447609879822406e1;
  const b2 = 1.615858368580409e2;
  const b3 = -1.556989798598866e2;
  const b4 = 6.680131188771972e1;
  const b5 = -1.328068155288572e1;

  const c1 = -7.784894002430293e-3;
  const c2 = -3.223964580411365e-1;
  const c3 = -2.400758277161838e0;
  const c4 = -2.549732539343734e0;
  const c5 = 4.374664141464968e0;
  const c6 = 2.938163982698783e0;

  const d1 = 7.784695709041462e-3;
  const d2 = 3.224671290700398e-1;
  const d3 = 2.445134137142996e0;
  const d4 = 3.754408661907416e0;

  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let x: number;

  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    x = ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) / (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) / ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }

  // One Halley refinement step for near-machine-epsilon accuracy
  const err = normSCDF(x) - p;
  const pdf = normSPDF(x);
  if (pdf > 0) {
    const u = err / pdf;
    x -= u / (1 + 0.5 * x * u);
  }
  return x;
}

/** In-place Floyd-Rivest / Hoare quickselect: places the k-th smallest value at arr[k],
 *  with all arr[0..k-1] <= arr[k] <= arr[k+1..n-1]. */
export function quickselect(arr: Array<number>, k: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    // Median-of-three pivot selection avoids quadratic worst-case on sorted/reverse-sorted ranges
    const a = arr[lo]!;
    const b = arr[mid]!;
    const c = arr[hi]!;
    let pivotIdx: number;
    if ((a <= b && b <= c) || (c <= b && b <= a)) {
      pivotIdx = mid;
    } else if ((b <= a && a <= c) || (c <= a && a <= b)) {
      pivotIdx = lo;
    } else {
      pivotIdx = hi;
    }
    const pivot = arr[pivotIdx]!;
    arr[pivotIdx] = arr[hi]!;
    arr[hi] = pivot;

    let i = lo;
    let j = hi - 1;
    for (;;) {
      while (i <= j && arr[i]! < pivot) {i++;}
      while (i <= j && arr[j]! > pivot) {j--;}
      if (i >= j) {break;}
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
      i++;
      j--;
    }
    arr[hi] = arr[i]!;
    arr[i] = pivot;

    if (i === k) {return pivot;}
    if (k < i) {hi = i - 1;}
    else {lo = i + 1;}
  }
  return arr[k]!;
}

/** O(N) percentile over an unsorted mutable array using quickselect (no full sort). */
export function calcPercentileIncUnsorted(nums: Array<number>, k: number): number | ErrorVal {
  const n = nums.length;
  if (n === 0 || k < 0 || k > 1) {return errVal("#NUM!");}
  const pos = k * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const vLo = quickselect(nums, lo);
  if (hi === lo) {return vLo;}
  // Because quickselect partitioned >= vLo into [lo+1..n-1], the (lo+1)-th smallest is the min of that suffix
  let vHi = nums[lo + 1]!;
  for (let i = lo + 2; i < n; i++) {
    const v = nums[i]!;
    if (v < vHi) {vHi = v;}
  }
  return vLo + (pos - lo) * (vHi - vLo);
}

/** O(N) exclusive percentile over an unsorted mutable array using quickselect (no full sort). */
export function calcPercentileExcUnsorted(nums: Array<number>, k: number): number | ErrorVal {
  const n = nums.length;
  if (n === 0 || k <= 0 || k >= 1) {return errVal("#NUM!");}
  const pos = k * (n + 1) - 1;
  if (pos < 0 || pos > n - 1) {return errVal("#NUM!");}
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const vLo = quickselect(nums, lo);
  if (hi === lo) {return vLo;}
  let vHi = nums[lo + 1]!;
  for (let i = lo + 2; i < n; i++) {
    const v = nums[i]!;
    if (v < vHi) {vHi = v;}
  }
  return vLo + (pos - lo) * (vHi - vLo);
}

interface WelfordResult {
  readonly count: number;
  readonly mean: number;
  readonly ssd: number;
}

/** Single-pass zero-allocation Welford online mean + sum of squared deviations (catastrophic-cancellation safe). */
function computeWelfordFromArgs(
  ctx: EvalContext,
  args: ReadonlyArray<FormulaAST>,
  includeTextAndBool: boolean,
): WelfordResult | ErrorVal {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const arg of args) {
    const err = forEachArgScalar(ctx, arg, (v, fromRange) => {
      if (v.kind === "empty" && fromRange) {return;}
      let x: number;
      if (v.kind === "number") {
        x = v.value;
      } else if (fromRange) {
        if (!includeTextAndBool) {return;}
        if (v.kind === "bool") {x = v.value ? 1 : 0;}
        else if (v.kind === "string") {x = 0;}
        else {return;}
      } else {
        const n = coerceToNumber(v);
        if (typeof n !== "number") {return n;}
        x = n;
      }
      count++;
      const delta = x - mean;
      mean += delta / count;
      m2 += delta * (x - mean);
    });
    if (err) {return err;}
  }
  return { count, mean, ssd: Math.max(0, m2) };
}

export function collectStatsNumbers(
  ctx: EvalContext,
  args: ReadonlyArray<FormulaAST>,
  includeTextAndBool: boolean,
): Array<number> | ErrorVal {
  const nums: Array<number> = [];
  for (const arg of args) {
    const err = forEachArgScalar(ctx, arg, (v, fromRange) => {
      if (v.kind === "empty" && fromRange) {return;}
      if (v.kind === "number") {
        nums.push(v.value);
        return;
      }
      if (fromRange) {
        if (includeTextAndBool) {
          if (v.kind === "bool") {nums.push(v.value ? 1 : 0);}
          else if (v.kind === "string") {nums.push(0);}
        }
        return;
      }
      const n = coerceToNumber(v);
      if (typeof n !== "number") {return n;}
      nums.push(n);
    });
    if (err) {return err;}
  }
  return nums;
}

export interface SumSqDevResult {
  readonly mean: number;
  readonly ssd: number;
}

/** Numerically stable two-pass sum of squared deviations (avoids catastrophic cancellation). */
export function computeSumSqDev(nums: ReadonlyArray<number>): SumSqDevResult {
  const n = nums.length;
  let sum = 0;
  for (let i = 0; i < n; i++) {sum += nums[i]!;}
  const mean = sum / n;
  let ssd = 0;
  let comp = 0;
  for (let i = 0; i < n; i++) {
    const d = nums[i]! - mean;
    ssd += d * d;
    comp += d;
  }
  return { mean, ssd: Math.max(0, ssd - (comp * comp) / n) };
}

export function calcPercentileInc(sorted: ReadonlyArray<number>, k: number): number | ErrorVal {
  const n = sorted.length;
  if (n === 0 || k < 0 || k > 1) {return errVal("#NUM!");}
  const pos = k * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (pos - lo) * (sorted[hi]! - sorted[lo]!);
}

export function calcPercentileExc(sorted: ReadonlyArray<number>, k: number): number | ErrorVal {
  const n = sorted.length;
  if (n === 0 || k <= 0 || k >= 1) {return errVal("#NUM!");}
  const pos = k * (n + 1) - 1;
  if (pos < 0 || pos > n - 1) {return errVal("#NUM!");}
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (pos - lo) * (sorted[hi]! - sorted[lo]!);
}

export function calcModeSingle(nums: ReadonlyArray<number>): number | ErrorVal {
  if (nums.length < 2) {return errVal("#N/A");}
  const counts = new Map<number, number>();
  for (const x of nums) {
    counts.set(x, (counts.get(x) ?? 0) + 1);
  }
  let bestVal = 0;
  let bestCount = 1;
  for (const x of nums) {
    const c = counts.get(x)!;
    if (c > bestCount) {
      bestCount = c;
      bestVal = x;
    }
  }
  return bestCount > 1 ? bestVal : errVal("#N/A");
}

interface BivariateStatsResult {
  readonly n: number;
  readonly meanX: number;
  readonly meanY: number;
  readonly sxx: number;
  readonly syy: number;
  readonly sxy: number;
}

/** Single-pass zero-allocation Pébay/Welford bivariate accumulator directly over range/matrix pairs. */
function computeBivariateFromArgs(
  ctx: EvalContext,
  astY: FormulaAST,
  astX: FormulaAST,
): BivariateStatsResult | ErrorVal {
  const my = getMatrix(ctx, astY);
  if ("kind" in my) {return my;}
  const mx = getMatrix(ctx, astX);
  if ("kind" in mx) {return mx;}
  const totalY = my.rows * my.cols;
  const totalX = mx.rows * mx.cols;
  if (totalY !== totalX) {return errVal("#N/A");}

  let n = 0;
  let meanX = 0;
  let meanY = 0;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;

  if (my.rows === mx.rows && my.cols === mx.cols) {
    // Fast path: identical shapes — avoid integer division & modulo per cell
    for (let r = 0; r < my.rows; r++) {
      for (let c = 0; c < my.cols; c++) {
        const sy = my.get(r, c);
        if (sy.kind === "error") {return sy;}
        const sx = mx.get(r, c);
        if (sx.kind === "error") {return sx;}
        if (sy.kind === "number" && sx.kind === "number") {
          const x = sx.value;
          const y = sy.value;
          n++;
          const dx = x - meanX;
          const dy = y - meanY;
          meanX += dx / n;
          meanY += dy / n;
          const dx2 = x - meanX;
          const dy2 = y - meanY;
          sxx += dx * dx2;
          syy += dy * dy2;
          sxy += dx * dy2;
        }
      }
    }
  } else {
    for (let i = 0; i < totalY; i++) {
      const sy = my.get(Math.floor(i / my.cols), i % my.cols);
      if (sy.kind === "error") {return sy;}
      const sx = mx.get(Math.floor(i / mx.cols), i % mx.cols);
      if (sx.kind === "error") {return sx;}
      if (sy.kind === "number" && sx.kind === "number") {
        const x = sx.value;
        const y = sy.value;
        n++;
        const dx = x - meanX;
        const dy = y - meanY;
        meanX += dx / n;
        meanY += dy / n;
        const dx2 = x - meanX;
        const dy2 = y - meanY;
        sxx += dx * dx2;
        syy += dy * dy2;
        sxy += dx * dy2;
      }
    }
  }

  return { n, meanX, meanY, sxx: Math.max(0, sxx), syy: Math.max(0, syy), sxy };
}

function calcCombin(n: number, k: number): number | ErrorVal {
  if (n < 0 || k < 0 || k > n) {return errVal("#NUM!");}
  const kk = Math.min(k, n - k);
  let res = 1;
  for (let i = 1; i <= kk; i++) {
    res = (res * (n - kk + i)) / i;
    if (!Number.isFinite(res)) {return errVal("#NUM!");}
  }
  return Math.round(res);
}

export function evalStatsFunction(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | null {
  switch (fnName) {
    case "VAR":
    case "VAR.S":
    case "VARA":
    case "STDEV":
    case "STDEV.S":
    case "STDEVA":
    case "VARP":
    case "VAR.P":
    case "VARPA":
    case "STDEVP":
    case "STDEV.P":
    case "STDEVPA": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const includeA = fnName === "VARA" || fnName === "STDEVA" || fnName === "VARPA" || fnName === "STDEVPA";
      const isPop = fnName === "VARP" || fnName === "VAR.P" || fnName === "VARPA" || fnName === "STDEVP" || fnName === "STDEV.P" || fnName === "STDEVPA";
      const isStdev = fnName.startsWith("STDEV");
      const stats = computeWelfordFromArgs(ctx, args, includeA);
      if ("kind" in stats) {return stats;}
      const minN = isPop ? 1 : 2;
      if (stats.count < minN) {return errVal("#DIV/0!");}
      const variance = stats.ssd / (isPop ? stats.count : stats.count - 1);
      return numVal(isStdev ? Math.sqrt(variance) : variance);
    }

    case "AVEDEV": {
      if (args.length === 0) {return errVal("#VALUE!");}
      let allRefs = true;
      for (const a of args) {
        if (a.type !== "range" && a.type !== "cell" && a.type !== "tableRef") {
          allRefs = false;
          break;
        }
      }
      if (allRefs) {
        let count = 0;
        let sum = 0;
        for (const arg of args) {
          const err = forEachArgScalar(ctx, arg, (v, fromRange) => {
            if (v.kind === "empty" && fromRange) {return;}
            if (v.kind === "number") {
              sum += v.value;
              count++;
            } else if (!fromRange) {
              const n = coerceToNumber(v);
              if (typeof n !== "number") {return n;}
              sum += n;
              count++;
            }
          });
          if (err) {return err;}
        }
        if (count === 0) {return errVal("#NUM!");}
        const mean = sum / count;
        let absSum = 0;
        for (const arg of args) {
          const err = forEachArgScalar(ctx, arg, (v, fromRange) => {
            if (v.kind === "empty" && fromRange) {return;}
            if (v.kind === "number") {
              absSum += Math.abs(v.value - mean);
            } else if (!fromRange) {
              const n = coerceToNumber(v);
              if (typeof n !== "number") {return n;}
              absSum += Math.abs(n - mean);
            }
          });
          if (err) {return err;}
        }
        return numVal(absSum / count);
      }
      const nums = collectStatsNumbers(ctx, args, false);
      if (!Array.isArray(nums)) {return nums;}
      if (nums.length === 0) {return errVal("#NUM!");}
      let sum = 0;
      for (const x of nums) {sum += x;}
      const mean = sum / nums.length;
      let absSum = 0;
      for (const x of nums) {absSum += Math.abs(x - mean);}
      return numVal(absSum / nums.length);
    }

    case "DEVSQ": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const stats = computeWelfordFromArgs(ctx, args, false);
      if ("kind" in stats) {return stats;}
      if (stats.count === 0) {return numVal(0);}
      return numVal(stats.ssd);
    }

    case "RANK":
    case "RANK.EQ":
    case "RANK.AVG": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const target = evalNumArg(ctx, args[0]);
      if (typeof target !== "number") {return target;}
      const orderRaw = evalNumArg(ctx, args[2], 0);
      if (typeof orderRaw !== "number") {return orderRaw;}
      const asc = orderRaw !== 0;

      let before = 0;
      let equalCount = 0;
      const err = forEachArgScalar(ctx, args[1]!, (v, fromRange) => {
        if (v.kind === "empty" && fromRange) {return;}
        let x: number;
        if (v.kind === "number") {
          x = v.value;
        } else if (fromRange) {
          return;
        } else {
          const n = coerceToNumber(v);
          if (typeof n !== "number") {return n;}
          x = n;
        }
        if (x === target) {
          equalCount++;
        } else if (asc ? x < target : x > target) {
          before++;
        }
      });
      if (err) {return err;}
      if (equalCount === 0) {return errVal("#N/A");}
      if (fnName === "RANK.AVG") {
        return numVal(before + 1 + (equalCount - 1) / 2);
      }
      return numVal(before + 1);
    }

    case "PERCENTILE":
    case "PERCENTILE.INC":
    case "PERCENTILE.EXC": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, [args[0]!], false);
      if (!Array.isArray(nums)) {return nums;}
      const k = evalNumArg(ctx, args[1]);
      if (typeof k !== "number") {return k;}
      const res = fnName === "PERCENTILE.EXC"
        ? calcPercentileExcUnsorted(nums, k)
        : calcPercentileIncUnsorted(nums, k);
      return typeof res === "number" ? numVal(res) : res;
    }

    case "QUARTILE":
    case "QUARTILE.INC":
    case "QUARTILE.EXC": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, [args[0]!], false);
      if (!Array.isArray(nums)) {return nums;}
      const qRaw = evalNumArg(ctx, args[1]);
      if (typeof qRaw !== "number") {return qRaw;}
      const q = Math.trunc(qRaw);
      if (fnName === "QUARTILE.EXC") {
        if (q < 1 || q > 3) {return errVal("#NUM!");}
        const res = calcPercentileExcUnsorted(nums, q / 4);
        return typeof res === "number" ? numVal(res) : res;
      }
      if (q < 0 || q > 4) {return errVal("#NUM!");}
      const res = calcPercentileIncUnsorted(nums, q / 4);
      return typeof res === "number" ? numVal(res) : res;
    }

    case "PERCENTRANK":
    case "PERCENTRANK.INC":
    case "PERCENTRANK.EXC": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, [args[0]!], false);
      if (!Array.isArray(nums)) {return nums;}
      const x = evalNumArg(ctx, args[1]);
      if (typeof x !== "number") {return x;}
      const sigRaw = evalNumArg(ctx, args[2], 3);
      if (typeof sigRaw !== "number") {return sigRaw;}
      const sig = Math.trunc(sigRaw);
      if (sig < 1 || nums.length === 0) {return errVal("#NUM!");}

      nums.sort((a, b) => a - b);
      const n = nums.length;
      if (x < nums[0]! || x > nums[n - 1]!) {return errVal("#N/A");}

      const isExc = fnName === "PERCENTRANK.EXC";
      let rank: number;
      const exactIdx = nums.indexOf(x);
      if (exactIdx !== -1) {
        rank = isExc ? (exactIdx + 1) / (n + 1) : (n === 1 ? 1 : exactIdx / (n - 1));
      } else {
        let lo = 0;
        for (let i = 0; i < n - 1; i++) {
          if (nums[i]! < x && x < nums[i + 1]!) {
            lo = i;
            break;
          }
        }
        const frac = (x - nums[lo]!) / (nums[lo + 1]! - nums[lo]!);
        rank = isExc ? (lo + 1 + frac) / (n + 1) : (lo + frac) / (n - 1);
      }
      const factor = 10 ** sig;
      return numVal(Math.floor(rank * factor + 1e-12) / factor);
    }

    case "GEOMEAN": {
      if (args.length === 0) {return errVal("#VALUE!");}
      let count = 0;
      let logSum = 0;
      for (const arg of args) {
        const err = forEachArgScalar(ctx, arg, (v, fromRange) => {
          if (v.kind === "empty" && fromRange) {return;}
          let x: number;
          if (v.kind === "number") {x = v.value;}
          else if (fromRange) {return;}
          else {
            const n = coerceToNumber(v);
            if (typeof n !== "number") {return n;}
            x = n;
          }
          if (x <= 0) {return errVal("#NUM!");}
          logSum += Math.log(x);
          count++;
        });
        if (err) {return err;}
      }
      if (count === 0) {return errVal("#NUM!");}
      return numVal(Math.exp(logSum / count));
    }

    case "HARMEAN": {
      if (args.length === 0) {return errVal("#VALUE!");}
      let count = 0;
      let invSum = 0;
      for (const arg of args) {
        const err = forEachArgScalar(ctx, arg, (v, fromRange) => {
          if (v.kind === "empty" && fromRange) {return;}
          let x: number;
          if (v.kind === "number") {x = v.value;}
          else if (fromRange) {return;}
          else {
            const n = coerceToNumber(v);
            if (typeof n !== "number") {return n;}
            x = n;
          }
          if (x <= 0) {return errVal("#NUM!");}
          invSum += 1 / x;
          count++;
        });
        if (err) {return err;}
      }
      if (count === 0) {return errVal("#NUM!");}
      return numVal(count / invSum);
    }

    case "TRIMMEAN": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, [args[0]!], false);
      if (!Array.isArray(nums)) {return nums;}
      const pct = evalNumArg(ctx, args[1]);
      if (typeof pct !== "number") {return pct;}
      if (nums.length === 0 || pct < 0 || pct >= 1) {return errVal("#NUM!");}
      nums.sort((a, b) => a - b);
      const trimEach = Math.floor((nums.length * pct) / 2);
      const start = trimEach;
      const end = nums.length - trimEach;
      if (end <= start) {return errVal("#NUM!");}
      let sum = 0;
      for (let i = start; i < end; i++) {sum += nums[i]!;}
      return numVal(sum / (end - start));
    }

    case "MODE":
    case "MODE.SNGL": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, args, false);
      if (!Array.isArray(nums)) {return nums;}
      const res = calcModeSingle(nums);
      return typeof res === "number" ? numVal(res) : res;
    }

    case "CORREL":
    case "PEARSON":
    case "RSQ": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const stats = computeBivariateFromArgs(ctx, args[0]!, args[1]!);
      if ("kind" in stats) {return stats;}
      if (stats.n < 2) {return errVal("#DIV/0!");}
      const denom = Math.sqrt(stats.sxx * stats.syy);
      if (denom === 0) {return errVal("#DIV/0!");}
      const r = stats.sxy / denom;
      return numVal(fnName === "RSQ" ? r * r : r);
    }

    case "COVAR":
    case "COVARIANCE.P":
    case "COVARIANCE.S": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const stats = computeBivariateFromArgs(ctx, args[0]!, args[1]!);
      if ("kind" in stats) {return stats;}
      const isSample = fnName === "COVARIANCE.S";
      if (stats.n < (isSample ? 2 : 1)) {return errVal("#DIV/0!");}
      return numVal(stats.sxy / (isSample ? stats.n - 1 : stats.n));
    }

    case "SLOPE":
    case "INTERCEPT":
    case "STEYX": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      // Note: Excel signature is SLOPE(known_y's, known_x's)
      const stats = computeBivariateFromArgs(ctx, args[0]!, args[1]!);
      if ("kind" in stats) {return stats;}
      const { n, meanX, meanY, sxx, syy, sxy } = stats;
      if (fnName === "STEYX") {
        if (n < 3 || sxx === 0) {return errVal("#DIV/0!");}
        const sse = Math.max(0, syy - (sxy * sxy) / sxx);
        return numVal(Math.sqrt(sse / (n - 2)));
      }
      if (n < 2 || sxx === 0) {return errVal("#DIV/0!");}
      const slope = sxy / sxx;
      return numVal(fnName === "SLOPE" ? slope : meanY - slope * meanX);
    }

    case "FORECAST":
    case "FORECAST.LINEAR": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const stats = computeBivariateFromArgs(ctx, args[1]!, args[2]!);
      if ("kind" in stats) {return stats;}
      const { n, meanX, meanY, sxx, sxy } = stats;
      if (n < 2 || sxx === 0) {return errVal("#DIV/0!");}
      const slope = sxy / sxx;
      return numVal(meanY + slope * (x - meanX));
    }

    case "STANDARDIZE": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const mean = evalNumArg(ctx, args[1]);
      if (typeof mean !== "number") {return mean;}
      const sd = evalNumArg(ctx, args[2]);
      if (typeof sd !== "number") {return sd;}
      if (sd <= 0) {return errVal("#NUM!");}
      return numVal((x - mean) / sd);
    }

    case "NORM.DIST":
    case "NORMDIST": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {return x;}
      const mean = evalNumArg(ctx, args[1]);
      if (typeof mean !== "number") {return mean;}
      const sd = evalNumArg(ctx, args[2]);
      if (typeof sd !== "number") {return sd;}
      const cum = coerceToBool(asScalar(ctx.evalExpr(args[3]!)));
      if (typeof cum !== "boolean") {return cum;}
      if (sd <= 0) {return errVal("#NUM!");}
      const z = (x - mean) / sd;
      return numVal(cum ? normSCDF(z) : normSPDF(z) / sd);
    }

    case "NORM.S.DIST":
    case "NORMSDIST": {
      if (fnName === "NORMSDIST") {
        if (args.length !== 1) {return errVal("#VALUE!");}
        const z = evalNumArg(ctx, args[0]);
        if (typeof z !== "number") {return z;}
        return numVal(normSCDF(z));
      }
      if (args.length !== 2) {return errVal("#VALUE!");}
      const z = evalNumArg(ctx, args[0]);
      if (typeof z !== "number") {return z;}
      const cum = coerceToBool(asScalar(ctx.evalExpr(args[1]!)));
      if (typeof cum !== "boolean") {return cum;}
      return numVal(cum ? normSCDF(z) : normSPDF(z));
    }

    case "NORM.INV":
    case "NORMINV": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (typeof p !== "number") {return p;}
      const mean = evalNumArg(ctx, args[1]);
      if (typeof mean !== "number") {return mean;}
      const sd = evalNumArg(ctx, args[2]);
      if (typeof sd !== "number") {return sd;}
      if (p <= 0 || p >= 1 || sd <= 0) {return errVal("#NUM!");}
      return numVal(mean + sd * normSInv(p));
    }

    case "NORM.S.INV":
    case "NORMSINV": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (typeof p !== "number") {return p;}
      if (p <= 0 || p >= 1) {return errVal("#NUM!");}
      return numVal(normSInv(p));
    }

    case "COMBIN": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (typeof nRaw !== "number") {return nRaw;}
      const kRaw = evalNumArg(ctx, args[1]);
      if (typeof kRaw !== "number") {return kRaw;}
      const res = calcCombin(Math.trunc(nRaw), Math.trunc(kRaw));
      return typeof res === "number" ? numVal(res) : res;
    }

    case "COMBINA": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (typeof nRaw !== "number") {return nRaw;}
      const kRaw = evalNumArg(ctx, args[1]);
      if (typeof kRaw !== "number") {return kRaw;}
      const n = Math.trunc(nRaw);
      const k = Math.trunc(kRaw);
      if (n < 0 || k < 0) {return errVal("#NUM!");}
      if (n === 0) {return k === 0 ? numVal(1) : errVal("#NUM!");}
      const res = calcCombin(n + k - 1, k);
      return typeof res === "number" ? numVal(res) : res;
    }

    case "PERMUT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (typeof nRaw !== "number") {return nRaw;}
      const kRaw = evalNumArg(ctx, args[1]);
      if (typeof kRaw !== "number") {return kRaw;}
      const n = Math.trunc(nRaw);
      const k = Math.trunc(kRaw);
      if (n < 0 || k < 0 || k > n) {return errVal("#NUM!");}
      let res = 1;
      for (let i = 0; i < k; i++) {
        res *= n - i;
        if (!Number.isFinite(res)) {return errVal("#NUM!");}
      }
      return numVal(res);
    }

    case "PERMUTATIONA": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (typeof nRaw !== "number") {return nRaw;}
      const kRaw = evalNumArg(ctx, args[1]);
      if (typeof kRaw !== "number") {return kRaw;}
      const n = Math.trunc(nRaw);
      const k = Math.trunc(kRaw);
      if (n < 0 || k < 0) {return errVal("#NUM!");}
      const res = n ** k;
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }

    case "FACTDOUBLE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (typeof nRaw !== "number") {return nRaw;}
      const n = Math.trunc(nRaw);
      if (n < -1) {return errVal("#NUM!");}
      if (n <= 0) {return numVal(1);}
      let res = 1;
      for (let i = n; i > 1; i -= 2) {
        res *= i;
        if (!Number.isFinite(res)) {return errVal("#NUM!");}
      }
      return numVal(res);
    }

    case "SKEW": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, args, false);
      if (!Array.isArray(nums)) {return nums;}
      const n = nums.length;
      if (n < 3) {return errVal("#DIV/0!");}
      const { mean, ssd } = computeSumSqDev(nums);
      const sd = Math.sqrt(ssd / (n - 1));
      if (sd === 0) {return errVal("#DIV/0!");}
      let sumCube = 0;
      for (const x of nums) {
        const z = (x - mean) / sd;
        sumCube += z * z * z;
      }
      return numVal((n / ((n - 1) * (n - 2))) * sumCube);
    }

    case "KURT": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums = collectStatsNumbers(ctx, args, false);
      if (!Array.isArray(nums)) {return nums;}
      const n = nums.length;
      if (n < 4) {return errVal("#DIV/0!");}
      const { mean, ssd } = computeSumSqDev(nums);
      const sd = Math.sqrt(ssd / (n - 1));
      if (sd === 0) {return errVal("#DIV/0!");}
      let sum4 = 0;
      for (const x of nums) {
        const z = (x - mean) / sd;
        sum4 += z * z * z * z;
      }
      const term1 = ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * sum4;
      const term2 = (3 * (n - 1) * (n - 1)) / ((n - 2) * (n - 3));
      return numVal(term1 - term2);
    }

    case "FREQUENCY": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const dataNums = collectStatsNumbers(ctx, [args[0]!], false);
      if (!Array.isArray(dataNums)) {return dataNums;}
      const binNums = isOmittedEmpty(args[1]!) ? [] : collectStatsNumbers(ctx, [args[1]!], false);
      if (!Array.isArray(binNums)) {return binNums;}

      const nBins = binNums.length;
      const counts = new Float64Array(nBins + 1);
      // Sort bin indices by value so unsorted bins still bucket cleanly
      const order = Array.from({ length: nBins }, (_, idx) => idx);
      order.sort((a, b) => binNums[a]! - binNums[b]! || a - b);

      for (const x of dataNums) {
        let placed = false;
        for (const binIdx of order) {
          if (x <= binNums[binIdx]!) {
            counts[binIdx] = counts[binIdx]! + 1;
            placed = true;
            break;
          }
        }
        if (!placed) {
          counts[nBins] = counts[nBins]! + 1;
        }
      }

      const items: Array<FormulaScalar> = new Array<FormulaScalar>(nBins + 1);
      for (let i = 0; i <= nBins; i++) {
        items[i] = numVal(counts[i]!);
      }
      return arrVal(nBins + 1, 1, items);
    }

    default:
      return null;
  }
}
