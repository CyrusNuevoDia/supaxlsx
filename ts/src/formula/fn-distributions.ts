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

export const DISTRIBUTION_FN_NAMES: ReadonlyArray<string> = [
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

// ============================================================================
// Core Special Mathematical Functions
// ============================================================================

const SQRT_2 = Math.SQRT2;
const SQRT_2PI = Math.sqrt(2 * Math.PI);
const INV_SQRT_PI = 1 / Math.sqrt(Math.PI);
const LOG_SQRT_2PI = 0.5 * Math.log(2 * Math.PI);
const FPMIN = 1e-300;

const LANCZOS_G = 7;
const LANCZOS_P = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

function lgamma(z: number): number {
  if (z <= 0) {return Number.NaN;}
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  }
  const zm = z - 1;
  let x = LANCZOS_P[0]!;
  for (let i = 1; i < LANCZOS_P.length; i++) {
    x += LANCZOS_P[i]! / (zm + i);
  }
  const t = zm + LANCZOS_G + 0.5;
  return LOG_SQRT_2PI + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function gamma(z: number): number {
  if (z <= 0 && Math.floor(z) === z) {return Number.NaN;}
  if (z < 0.5) {
    const sinPiZ = Math.sin(Math.PI * z);
    if (sinPiZ === 0) {return Number.NaN;}
    return Math.PI / (sinPiZ * Math.exp(lgamma(1 - z)));
  }
  return Math.exp(lgamma(z));
}

/** Lower regularized incomplete gamma P(a, x) via series (x < a + 1) or Lentz CF (x >= a + 1). */
function gammaP(a: number, x: number): number {
  if (x <= 0) {return 0;}
  if (x < a + 1) {
    return gammaPSeries(a, x);
  }
  return Math.max(0, 1 - gammaQCF(a, x));
}

/** Upper regularized incomplete gamma Q(a, x) = 1 - P(a, x). */
function gammaQ(a: number, x: number): number {
  if (x <= 0) {return 1;}
  if (x < a + 1) {
    return Math.max(0, 1 - gammaPSeries(a, x));
  }
  return gammaQCF(a, x);
}

function gammaPSeries(a: number, x: number): number {
  let ap = a;
  let sum = 1 / a;
  let del = sum;
  for (let n = 1; n <= 400; n++) {
    ap += 1;
    del *= x / ap;
    sum += del;
    if (Math.abs(del) <= Math.abs(sum) * 1e-15) {break;}
  }
  const res = sum * Math.exp(-x + a * Math.log(x) - lgamma(a));
  return Math.min(1, Math.max(0, res));
}

function gammaQCF(a: number, x: number): number {
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 400; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) {d = FPMIN;}
    c = b + an / c;
    if (Math.abs(c) < FPMIN) {c = FPMIN;}
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) <= 1e-15) {break;}
  }
  const res = Math.exp(-x + a * Math.log(x) - lgamma(a)) * h;
  return Math.min(1, Math.max(0, res));
}

function betacf(a: number, b: number, x: number): number {
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) {d = FPMIN;}
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 400; m++) {
    const m2 = 2 * m;
    // Even step
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) {d = FPMIN;}
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) {c = FPMIN;}
    d = 1 / d;
    h *= d * c;
    // Odd step
    aa = -((a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) {d = FPMIN;}
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) {c = FPMIN;}
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) <= 1e-15) {break;}
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b) via Lentz CF with symmetry transform. */
function betaI(x: number, a: number, b: number): number {
  if (x <= 0) {return 0;}
  if (x >= 1) {return 1;}
  const logBt = lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const bt = Math.exp(logBt);
  if (x < (a + 1) / (a + b + 2)) {
    return Math.min(1, Math.max(0, (bt * betacf(a, b, x)) / a));
  }
  return Math.min(1, Math.max(0, 1 - (bt * betacf(b, a, 1 - x)) / b));
}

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
    x =
      (((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a1 * r + a2) * r + a3) * r + a4) * r + a5) * r + a6) * q) /
      (((((b1 * r + b2) * r + b3) * r + b4) * r + b5) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((c1 * q + c2) * q + c3) * q + c4) * q + c5) * q + c6) /
      ((((d1 * q + d2) * q + d3) * q + d4) * q + 1);
  }

  const err = normSCDF(x) - p;
  const pdf = normSPDF(x);
  if (pdf > 0) {
    const u = err / pdf;
    x -= u / (1 + 0.5 * x * u);
  }
  return x;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) {return Number.NEGATIVE_INFINITY;}
  return lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);
}

// ============================================================================
// Safeguarded Newton-Raphson + Bisection Inverters
// ============================================================================

/** Invert a strictly increasing CDF(x) = target on [loInit, hiInit] (hiInit may be Infinity). */
function invertIncreasing(
  cdf: (x: number) => number,
  pdf: (x: number) => number,
  target: number,
  loInit: number,
  hiInit: number,
  x0: number,
): number {
  let lo = loInit;
  let hi = hiInit;
  if (!Number.isFinite(hi)) {
    hi = Math.max(1, x0 > lo ? x0 * 2 : lo + 1);
    while (cdf(hi) < target && hi < 1e300) {
      lo = hi;
      hi *= 2;
    }
  }
  let x = x0 > lo && x0 < hi ? x0 : 0.5 * (lo + hi);
  for (let iter = 0; iter < 120; iter++) {
    const f = cdf(x) - target;
    if (Math.abs(f) <= 1e-15 || hi - lo <= 1e-14 * Math.max(1, Math.abs(x))) {
      return x;
    }
    if (f < 0) {
      lo = x;
    } else {
      hi = x;
    }
    const df = pdf(x);
    const cand = df > 0 ? x - f / df : Number.NaN;
    x = Number.isFinite(cand) && cand > lo && cand < hi ? cand : 0.5 * (lo + hi);
  }
  return 0.5 * (lo + hi);
}

/** Invert P(a, x) = p for x > 0 (0 < p < 1, a > 0). */
function gammaPInv(p: number, a: number): number {
  if (p <= 0) {return 0;}
  const logGa = lgamma(a);
  const pdf = (x: number) => (x <= 0 ? 0 : Math.exp((a - 1) * Math.log(x) - x - logGa));
  let x0: number;
  if (a > 1) {
    const z = normSInv(p);
    const t = 1 - 1 / (9 * a) + z / (3 * Math.sqrt(a));
    x0 = t > 0 ? a * t * t * t : a * 0.5;
  } else {
    const u = Math.pow(p * a * Math.exp(logGa), 1 / a);
    x0 = Number.isFinite(u) && u > 0 ? u : a;
  }
  return invertIncreasing((x) => gammaP(a, x), pdf, p, 0, Number.POSITIVE_INFINITY, x0);
}

/** Invert Q(a, x) = q for x > 0 (0 < q < 1, a > 0), preserving tail accuracy for small q. */
function gammaQInv(q: number, a: number): number {
  if (q >= 1) {return 0;}
  if (q > 0.5) {
    return gammaPInv(1 - q, a);
  }
  const logGa = lgamma(a);
  const pdf = (x: number) => (x <= 0 ? 0 : Math.exp((a - 1) * Math.log(x) - x - logGa));
  let x0: number;
  if (a > 1) {
    const z = -normSInv(q);
    const t = 1 - 1 / (9 * a) + z / (3 * Math.sqrt(a));
    x0 = t > 0 ? a * t * t * t : a;
  } else {
    x0 = Math.max(1e-6, -Math.log(q));
  }
  // Q(a, x) is strictly decreasing, so -Q(a, x) is strictly increasing with derivative +pdf(x)
  return invertIncreasing((x) => -gammaQ(a, x), pdf, -q, 0, Number.POSITIVE_INFINITY, x0);
}

/** Invert I_u(a, b) = p for u in (0, 1) (0 < p < 1, a > 0, b > 0). */
function betaInv(p: number, a: number, b: number): number {
  const logBeta = lgamma(a) + lgamma(b) - lgamma(a + b);
  const pdf = (u: number) => {
    if (u <= 0 || u >= 1) {return 0;}
    return Math.exp((a - 1) * Math.log(u) + (b - 1) * Math.log(1 - u) - logBeta);
  };
  let x0 = a / (a + b);
  if (a > 1 && b > 1) {
    const pp = p < 0.5 ? p : 1 - p;
    const t = Math.sqrt(-2 * Math.log(pp));
    let x = (2.30753 + t * 0.27061) / (1 + t * (0.99229 + t * 0.04481)) - t;
    if (p < 0.5) {x = -x;}
    const al = (x * x - 3) / 6;
    const h = 2 / (1 / (2 * a - 1) + 1 / (2 * b - 1));
    const w = (x * Math.sqrt(al + h)) / h - (1 / (2 * b - 1) - 1 / (2 * a - 1)) * (al + 5 / 6 - 2 / (3 * h));
    const cand = a / (a + b * Math.exp(2 * w));
    if (Number.isFinite(cand) && cand > 0 && cand < 1) {x0 = cand;}
  }
  return invertIncreasing((u) => betaI(u, a, b), pdf, p, 0, 1, x0);
}

/** Two-tailed inverse Student's t: returns t >= 0 such that P(|T_df| >= t) = p (0 < p <= 1). */
function tInv2T(p: number, df: number): number {
  if (p >= 1) {return 0;}
  const u = betaInv(p, df / 2, 0.5);
  return Math.sqrt((df * (1 - u)) / u);
}

// ============================================================================
// Argument & Data Helpers
// ============================================================================

function evalBoolArg(ctx: EvalContext, ast: FormulaAST | undefined, def?: boolean): boolean | ErrorVal {
  if (!ast || isOmittedEmpty(ast)) {
    return def !== undefined ? def : errVal("#VALUE!");
  }
  const s = asScalar(ctx.evalExpr(ast));
  if (s.kind === "empty" && def !== undefined) {return def;}
  return coerceToBool(s);
}

function evalOptNumArg(ctx: EvalContext, ast: FormulaAST | undefined, def: number): number | ErrorVal {
  if (!ast || isOmittedEmpty(ast)) {return def;}
  return evalNumArg(ctx, ast, def);
}

function isErr<T>(v: T | ErrorVal): v is ErrorVal {
  return typeof v === "object" && v !== null && "kind" in v && v.kind === "error";
}

function collectNumbers(ctx: EvalContext, args: ReadonlyArray<FormulaAST>): Array<number> | ErrorVal {
  const nums: Array<number> = [];
  for (const arg of args) {
    const err = forEachArgScalar(ctx, arg, (val, fromRange) => {
      if (val.kind === "error") {return val;}
      if (val.kind === "number") {
        nums.push(val.value);
      } else if (!fromRange) {
        if (val.kind === "empty") {
          nums.push(0);
        } else {
          const n = coerceToNumber(val);
          if (isErr(n)) {return n;}
          nums.push(n);
        }
      }
    });
    if (err) {return err;}
  }
  return nums;
}

interface MeanSSD {
  readonly mean: number;
  readonly ssd: number;
}

function computeMeanAndSSD(nums: ReadonlyArray<number>): MeanSSD {
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < nums.length; i++) {
    const x = nums[i]!;
    const delta = x - mean;
    mean += delta / (i + 1);
    m2 += delta * (x - mean);
  }
  return { mean, ssd: m2 };
}

function binomPMF(k: number, n: number, p: number): number {
  if (k < 0 || k > n) {return 0;}
  if (p === 0) {return k === 0 ? 1 : 0;}
  if (p === 1) {return k === n ? 1 : 0;}
  return Math.exp(logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

function binomCDF(k: number, n: number, p: number): number {
  if (k < 0) {return 0;}
  if (k >= n) {return 1;}
  if (p === 0) {return 1;}
  if (p === 1) {return 0;}
  return betaI(1 - p, n - k, k + 1);
}

function hypgeomPMF(k: number, n: number, popS: number, popN: number): number {
  return Math.exp(logChoose(popS, k) + logChoose(popN - popS, n - k) - logChoose(popN, n));
}

// ============================================================================
// Linear & Exponential Regression (Householder QR OLS)
// ============================================================================

const SCRATCH_CAP = 65_536;
let olsRScratch = new Float64Array(0);
let olsQtyScratch = new Float64Array(0);
let olsVScratch = new Float64Array(0);
let olsRInvScratch = new Float64Array(0);

function getOlsRScratch(len: number): Float64Array {
  if (len > SCRATCH_CAP) {return new Float64Array(len);}
  if (olsRScratch.length < len) {olsRScratch = new Float64Array(len);}
  return olsRScratch;
}

function getOlsQtyScratch(len: number): Float64Array {
  if (len > SCRATCH_CAP) {return new Float64Array(len);}
  if (olsQtyScratch.length < len) {olsQtyScratch = new Float64Array(len);}
  return olsQtyScratch;
}

function getOlsVScratch(len: number): Float64Array {
  if (len > SCRATCH_CAP) {return new Float64Array(len);}
  if (olsVScratch.length < len) {olsVScratch = new Float64Array(len);}
  return olsVScratch;
}

function getOlsRInvScratch(len: number): Float64Array {
  if (len > SCRATCH_CAP) {return new Float64Array(len);}
  if (olsRInvScratch.length < len) {olsRInvScratch = new Float64Array(len);}
  olsRInvScratch.fill(0, 0, len);
  return olsRInvScratch;
}

interface RegressionModel {
  readonly k: number;
  readonly n: number;
  readonly includeConst: boolean;
  readonly beta: Float64Array; // [m_0, ..., m_{k-1}] (+ [b] if includeConst)
  readonly seBeta: Float64Array;
  readonly r2: number;
  readonly seY: number;
  readonly fStat: number | ErrorVal;
  readonly df: number;
  readonly ssReg: number;
  readonly ssResid: number;
}

const EMPTY_F64 = new Float64Array(0);

/** Solve min ||A * beta - y||_2 via Householder QR, returning coefficients and optional stats. */
function fitOLS(
  xData: Float64Array,
  k: number,
  n: number,
  y: Float64Array,
  includeConst: boolean,
  wantStats: boolean,
): RegressionModel | ErrorVal {
  const p = k + (includeConst ? 1 : 0);
  if (n === 0 || p === 0) {return errVal("#VALUE!");}

  // Build A (n x p) in flat column-major Float64Array for fast Householder reflections
  const R = getOlsRScratch(p * n);
  R.set(xData, 0);
  if (includeConst) {
    R.fill(1, k * n, p * n);
  }

  const qty = getOlsQtyScratch(n);
  qty.set(y, 0);

  const vVec = getOlsVScratch(n);
  const rankLimit = Math.min(n, p);
  for (let j = 0; j < rankLimit; j++) {
    const colJOff = j * n;
    let normSq = 0;
    for (let i = j; i < n; i++) {
      const v = R[colJOff + i]!;
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm === 0) {continue;}
    const diagVal = R[colJOff + j]!;
    const sign = diagVal >= 0 ? 1 : -1;
    const u0 = diagVal + sign * norm;
    vVec[j] = 1;
    let vNormSq = 1;
    for (let i = j + 1; i < n; i++) {
      const vi = R[colJOff + i]! / u0;
      vVec[i] = vi;
      vNormSq += vi * vi;
    }
    const tau = 2 / vNormSq;

    // Reflect columns j..p-1
    for (let c = j; c < p; c++) {
      const colCOff = c * n;
      let dot = 0;
      for (let i = j; i < n; i++) {dot += vVec[i]! * R[colCOff + i]!;}
      const scale = tau * dot;
      for (let i = j; i < n; i++) {R[colCOff + i] = R[colCOff + i]! - scale * vVec[i]!;}
    }

    // Reflect qty
    let dotY = 0;
    for (let i = j; i < n; i++) {dotY += vVec[i]! * qty[i]!;}
    const scaleY = tau * dotY;
    for (let i = j; i < n; i++) {qty[i] = qty[i]! - scaleY * vVec[i]!;}
  }

  // Back-substitution for beta
  const beta = new Float64Array(p);
  const rankMask = new Uint8Array(p);
  let effectiveRank = 0;
  for (let j = rankLimit - 1; j >= 0; j--) {
    const diag = R[j * n + j]!;
    if (Math.abs(diag) <= 1e-12) {
      beta[j] = 0;
      continue;
    }
    rankMask[j] = 1;
    effectiveRank++;
    let sum = qty[j]!;
    for (let c = j + 1; c < p; c++) {
      sum -= R[c * n + j]! * beta[c]!;
    }
    beta[j] = sum / diag;
  }

  if (!wantStats) {
    return {
      k,
      n,
      includeConst,
      beta,
      seBeta: EMPTY_F64,
      r2: 0,
      seY: 0,
      fStat: 0,
      df: n - effectiveRank,
      ssReg: 0,
      ssResid: 0,
    };
  }

  // Compute predictions, SS_resid, SS_reg, R^2
  let ssResid = 0;
  let ySum = 0;
  let ySqSum = 0;
  let yHatSqSum = 0;
  const interceptVal = includeConst ? beta[k]! : 0;
  for (let i = 0; i < n; i++) {
    let pred = interceptVal;
    for (let j = 0; j < k; j++) {pred += beta[j]! * xData[j * n + i]!;}
    const yi = y[i]!;
    const resid = yi - pred;
    ssResid += resid * resid;
    ySum += yi;
    ySqSum += yi * yi;
    yHatSqSum += pred * pred;
  }

  let ssTotal: number;
  let ssReg: number;
  if (includeConst) {
    const yMean = ySum / n;
    ssTotal = 0;
    for (let i = 0; i < n; i++) {
      const d = y[i]! - yMean;
      ssTotal += d * d;
    }
    ssReg = Math.max(0, ssTotal - ssResid);
  } else {
    ssTotal = ySqSum;
    ssReg = yHatSqSum;
  }

  const r2 = ssResid === 0 ? 1 : ssTotal === 0 ? 1 : ssReg / ssTotal;
  const df = n - effectiveRank;
  const seY = df > 0 ? Math.sqrt(ssResid / df) : Number.NaN;

  // Compute diagonal of (R^T R)^{-1} = R^{-1} (R^{-1})^T for standard errors
  const seBeta = new Float64Array(p);
  if (df > 0) {
    // Upper triangular inverse of R (p x p, column-major in flat scratch)
    const rInv = getOlsRInvScratch(p * p);
    for (let c = 0; c < p; c++) {
      if (rankMask[c] === 0) {continue;}
      const cOff = c * p;
      rInv[cOff + c] = 1 / R[c * n + c]!;
      for (let r = c - 1; r >= 0; r--) {
        if (rankMask[r] === 0) {continue;}
        let s = 0;
        for (let m = r + 1; m <= c; m++) {
          s += R[m * n + r]! * rInv[cOff + m]!;
        }
        rInv[cOff + r] = -s / R[r * n + r]!;
      }
    }
    for (let j = 0; j < p; j++) {
      if (rankMask[j] === 0) {
        seBeta[j] = 0;
        continue;
      }
      let diagSq = 0;
      for (let c = j; c < p; c++) {
        const v = rInv[c * p + j]!;
        diagSq += v * v;
      }
      seBeta[j] = seY * Math.sqrt(diagSq);
    }
  }

  let fStat: number | ErrorVal;
  const dfReg = includeConst ? effectiveRank - 1 : effectiveRank;
  if (df <= 0 || dfReg <= 0) {
    fStat = errVal("#NUM!");
  } else if (ssResid === 0) {
    fStat = errVal("#NUM!");
  } else {
    fStat = (ssReg / dfReg) / (ssResid / df);
  }

  return { k, n, includeConst, beta, seBeta, r2, seY, fStat, df, ssReg, ssResid };
}

interface ParsedRegressionInputs {
  readonly xData: Float64Array; // flat column-major (k * n)
  readonly k: number;
  readonly n: number;
  readonly y: Float64Array;
  readonly yRows: number;
  readonly yCols: number;
}

function parseRegressionInputs(
  ctx: EvalContext,
  yAst: FormulaAST,
  xAst: FormulaAST | undefined,
  logTransformY: boolean,
): ParsedRegressionInputs | ErrorVal {
  const yMat = getMatrix(ctx, yAst);
  if (isErr(yMat)) {return yMat;}
  const { rows: ry, cols: cy } = yMat;
  if (ry === 0 || cy === 0) {return errVal("#VALUE!");}

  const n = ry * cy;
  const y = new Float64Array(n);
  let idx = 0;
  for (let r = 0; r < ry; r++) {
    for (let c = 0; c < cy; c++) {
      const cell = yMat.get(r, c);
      if (cell.kind === "error") {return cell;}
      if (cell.kind !== "number") {return errVal("#VALUE!");}
      if (logTransformY) {
        if (cell.value <= 0) {return errVal("#NUM!");}
        y[idx++] = Math.log(cell.value);
      } else {
        y[idx++] = cell.value;
      }
    }
  }

  if (!xAst || isOmittedEmpty(xAst)) {
    const seq = new Float64Array(n);
    for (let i = 0; i < n; i++) {seq[i] = i + 1;}
    return { xData: seq, k: 1, n, y, yRows: ry, yCols: cy };
  }

  const xMat = getMatrix(ctx, xAst);
  if (isErr(xMat)) {return xMat;}
  const { rows: rx, cols: cx } = xMat;

  if (ry === 1) {
    if (cx !== cy) {return errVal("#REF!");}
    const xData = new Float64Array(rx * n);
    for (let r = 0; r < rx; r++) {
      const colOff = r * n;
      for (let c = 0; c < cx; c++) {
        const cell = xMat.get(r, c);
        if (cell.kind === "error") {return cell;}
        if (cell.kind !== "number") {return errVal("#VALUE!");}
        xData[colOff + c] = cell.value;
      }
    }
    return { xData, k: rx, n, y, yRows: ry, yCols: cy };
  }

  if (cy === 1) {
    if (rx !== ry) {return errVal("#REF!");}
    const xData = new Float64Array(cx * n);
    for (let c = 0; c < cx; c++) {
      const colOff = c * n;
      for (let r = 0; r < rx; r++) {
        const cell = xMat.get(r, c);
        if (cell.kind === "error") {return cell;}
        if (cell.kind !== "number") {return errVal("#VALUE!");}
        xData[colOff + r] = cell.value;
      }
    }
    return { xData, k: cx, n, y, yRows: ry, yCols: cy };
  }

  // 2D known_y requires identical dimensions for known_x
  if (rx !== ry || cx !== cy) {return errVal("#REF!");}
  const flatX = new Float64Array(n);
  let xi = 0;
  for (let r = 0; r < rx; r++) {
    for (let c = 0; c < cx; c++) {
      const cell = xMat.get(r, c);
      if (cell.kind === "error") {return cell;}
      if (cell.kind !== "number") {return errVal("#VALUE!");}
      flatX[xi++] = cell.value;
    }
  }
  return { xData: flatX, k: 1, n, y, yRows: ry, yCols: cy };
}

function evalLinestOrLogest(
  ctx: EvalContext,
  args: ReadonlyArray<FormulaAST>,
  isLogest: boolean,
): FormulaValue {
  if (args.length < 1 || args.length > 4) {return errVal("#VALUE!");}
  const parsed = parseRegressionInputs(ctx, args[0]!, args[1], isLogest);
  if (isErr(parsed)) {return parsed;}

  const includeConst = evalBoolArg(ctx, args[2], true);
  if (isErr(includeConst)) {return includeConst;}
  const wantStats = evalBoolArg(ctx, args[3], false);
  if (isErr(wantStats)) {return wantStats;}

  const model = fitOLS(parsed.xData, parsed.k, parsed.n, parsed.y, includeConst, wantStats);
  if (isErr(model)) {return model;}

  const cols = model.k + 1;
  const rows = wantStats ? 5 : 1;
  const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols).fill(errVal("#N/A"));

  // Row 0: [m_k, ..., m_1, b]
  for (let j = 0; j < model.k; j++) {
    const rawSlope = model.beta[model.k - 1 - j]!;
    items[j] = numVal(isLogest ? Math.exp(rawSlope) : rawSlope);
  }
  const intercept = includeConst
    ? isLogest
      ? Math.exp(model.beta[model.k]!)
      : model.beta[model.k]!
    : isLogest
      ? 1
      : 0;
  items[model.k] = numVal(intercept);

  if (wantStats) {
    // Row 1: [se_k, ..., se_1, se_b]
    for (let j = 0; j < model.k; j++) {
      items[cols + j] = Number.isFinite(model.seBeta[model.k - 1 - j]!)
        ? numVal(model.seBeta[model.k - 1 - j]!)
        : errVal("#NUM!");
    }
    items[cols + model.k] = includeConst
      ? Number.isFinite(model.seBeta[model.k]!)
        ? numVal(model.seBeta[model.k]!)
        : errVal("#NUM!")
      : errVal("#N/A");

    // Row 2: [R^2, se_y, #N/A...]
    items[2 * cols] = numVal(model.r2);
    items[2 * cols + 1] = Number.isFinite(model.seY) ? numVal(model.seY) : errVal("#DIV/0!");

    // Row 3: [F, df, #N/A...]
    items[3 * cols] = isErr(model.fStat) ? model.fStat : numVal(model.fStat);
    items[3 * cols + 1] = numVal(model.df);

    // Row 4: [ss_reg, ss_resid, #N/A...]
    items[4 * cols] = numVal(model.ssReg);
    items[4 * cols + 1] = numVal(model.ssResid);
  }

  return arrVal(rows, cols, items);
}

function evalTrendOrGrowth(
  ctx: EvalContext,
  args: ReadonlyArray<FormulaAST>,
  isGrowth: boolean,
): FormulaValue {
  if (args.length < 1 || args.length > 4) {return errVal("#VALUE!");}
  const parsed = parseRegressionInputs(ctx, args[0]!, args[1], isGrowth);
  if (isErr(parsed)) {return parsed;}

  const includeConst = evalBoolArg(ctx, args[3], true);
  if (isErr(includeConst)) {return includeConst;}

  const model = fitOLS(parsed.xData, parsed.k, parsed.n, parsed.y, includeConst, false);
  if (isErr(model)) {return model;}

  const b = includeConst ? model.beta[model.k]! : 0;

  // If new_x is omitted, predict on known_x matching known_y shape
  if (!args[2] || isOmittedEmpty(args[2])) {
    const items: Array<FormulaScalar> = new Array<FormulaScalar>(model.n);
    const n = model.n;
    const xData = parsed.xData;
    for (let i = 0; i < n; i++) {
      let pred = b;
      for (let j = 0; j < model.k; j++) {pred += model.beta[j]! * xData[j * n + i]!;}
      items[i] = numVal(isGrowth ? Math.exp(pred) : pred);
    }
    if (parsed.yRows === 1 && parsed.yCols === 1) {return items[0]!;}
    return arrVal(parsed.yRows, parsed.yCols, items);
  }

  const newXMat = getMatrix(ctx, args[2]);
  if (isErr(newXMat)) {return newXMat;}
  const { rows: nr, cols: nc } = newXMat;

  if (model.k === 1) {
    const m = model.beta[0]!;
    const items: Array<FormulaScalar> = new Array<FormulaScalar>(nr * nc);
    for (let r = 0; r < nr; r++) {
      for (let c = 0; c < nc; c++) {
        const cell = newXMat.get(r, c);
        if (cell.kind === "error") {return cell;}
        if (cell.kind !== "number") {return errVal("#VALUE!");}
        const pred = b + m * cell.value;
        items[r * nc + c] = numVal(isGrowth ? Math.exp(pred) : pred);
      }
    }
    if (nr === 1 && nc === 1) {return items[0]!;}
    return arrVal(nr, nc, items);
  }

  // Multiple predictors
  if (parsed.yRows === 1) {
    if (nr !== model.k) {return errVal("#REF!");}
    const items: Array<FormulaScalar> = new Array<FormulaScalar>(nc);
    for (let c = 0; c < nc; c++) {
      let pred = b;
      for (let j = 0; j < model.k; j++) {
        const cell = newXMat.get(j, c);
        if (cell.kind === "error") {return cell;}
        if (cell.kind !== "number") {return errVal("#VALUE!");}
        pred += model.beta[j]! * cell.value;
      }
      items[c] = numVal(isGrowth ? Math.exp(pred) : pred);
    }
    return nc === 1 ? items[0]! : arrVal(1, nc, items);
  }

  if (nc !== model.k) {return errVal("#REF!");}
  const items: Array<FormulaScalar> = new Array<FormulaScalar>(nr);
  for (let r = 0; r < nr; r++) {
    let pred = b;
    for (let j = 0; j < model.k; j++) {
      const cell = newXMat.get(r, j);
      if (cell.kind === "error") {return cell;}
      if (cell.kind !== "number") {return errVal("#VALUE!");}
      pred += model.beta[j]! * cell.value;
    }
    items[r] = numVal(isGrowth ? Math.exp(pred) : pred);
  }
  return nr === 1 ? items[0]! : arrVal(nr, 1, items);
}

// ============================================================================
// Exponential Triple Smoothing (FORECAST.ETS*)
// ============================================================================

interface ETSSeries {
  readonly y: Float64Array;
  readonly tLast: number;
  readonly step: number;
}

function aggregateGroup(vals: ReadonlyArray<number>, agg: number): number | ErrorVal {
  const n = vals.length;
  if (n === 0) {return errVal("#NUM!");}
  switch (agg) {
    case 1: {
      // AVERAGE
      let s = 0;
      for (const v of vals) {s += v;}
      return s / n;
    }
    case 2:
    case 3:
      // COUNT / COUNTA
      return n;
    case 4: {
      // MAX
      let m = vals[0]!;
      for (let i = 1; i < n; i++) {if (vals[i]! > m) {m = vals[i]!;}}
      return m;
    }
    case 5: {
      // MEDIAN
      const sorted = [...vals].sort((a, b) => a - b);
      const mid = n >> 1;
      return n % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
    }
    case 6: {
      // MIN
      let m = vals[0]!;
      for (let i = 1; i < n; i++) {if (vals[i]! < m) {m = vals[i]!;}}
      return m;
    }
    case 7: {
      // SUM
      let s = 0;
      for (const v of vals) {s += v;}
      return s;
    }
    default:
      return errVal("#NUM!");
  }
}

function prepareETSSeries(
  ctx: EvalContext,
  valuesAst: FormulaAST,
  timelineAst: FormulaAST,
  dataCompletion: number,
  aggregation: number,
): ETSSeries | ErrorVal {
  if (dataCompletion !== 0 && dataCompletion !== 1) {return errVal("#NUM!");}
  if (!Number.isInteger(aggregation) || aggregation < 1 || aggregation > 7) {return errVal("#NUM!");}

  const vMat = getMatrix(ctx, valuesAst);
  if (isErr(vMat)) {return vMat;}
  const tMat = getMatrix(ctx, timelineAst);
  if (isErr(tMat)) {return tMat;}

  const vLen = vMat.rows * vMat.cols;
  const tLen = tMat.rows * tMat.cols;
  if (vLen !== tLen || vLen < 2) {return errVal("#N/A");}

  const pairs: Array<{ t: number; v: number | null }> = [];
  for (let i = 0; i < vLen; i++) {
    const vr = Math.floor(i / vMat.cols);
    const vc = i % vMat.cols;
    const tr = Math.floor(i / tMat.cols);
    const tc = i % tMat.cols;
    const vCell = vMat.get(vr, vc);
    const tCell = tMat.get(tr, tc);
    if (vCell.kind === "error") {return vCell;}
    if (tCell.kind === "error") {return tCell;}
    if (tCell.kind !== "number") {return errVal("#VALUE!");}
    if (vCell.kind === "empty") {
      pairs.push({ t: tCell.value, v: null });
    } else if (vCell.kind === "number") {
      pairs.push({ t: tCell.value, v: vCell.value });
    } else {
      return errVal("#VALUE!");
    }
  }

  pairs.sort((a, b) => a.t - b.t);

  // Group duplicate timestamps
  const uniqueT: Array<number> = [];
  const uniqueV: Array<number | null> = [];
  let idx = 0;
  while (idx < pairs.length) {
    const tCur = pairs[idx]!.t;
    const group: Array<number> = [];
    while (idx < pairs.length && pairs[idx]!.t === tCur) {
      const val = pairs[idx]!.v;
      if (val !== null) {group.push(val);}
      idx++;
    }
    uniqueT.push(tCur);
    if (group.length === 0) {
      uniqueV.push(null);
    } else if (group.length === 1) {
      uniqueV.push(group[0]!);
    } else {
      const aggVal = aggregateGroup(group, aggregation);
      if (isErr(aggVal)) {return aggVal;}
      uniqueV.push(aggVal);
    }
  }

  if (uniqueT.length < 2) {return errVal("#NUM!");}

  // Determine step size as minimum positive gap
  let step = Number.POSITIVE_INFINITY;
  for (let i = 1; i < uniqueT.length; i++) {
    const d = uniqueT[i]! - uniqueT[i - 1]!;
    if (d > 0 && d < step) {step = d;}
  }
  if (!Number.isFinite(step) || step <= 0) {return errVal("#NUM!");}

  const tFirst = uniqueT[0]!;
  const tLast = uniqueT.at(-1)!;
  const spanSteps = Math.round((tLast - tFirst) / step);
  if (spanSteps <= 0 || spanSteps > 100_000) {return errVal("#NUM!");}

  const grid: Array<number | null> = new Array<number | null>(spanSteps + 1).fill(null);
  for (let i = 0; i < uniqueT.length; i++) {
    const posFloat = (uniqueT[i]! - tFirst) / step;
    const pos = Math.round(posFloat);
    if (Math.abs(posFloat - pos) > 1e-4) {return errVal("#NUM!");}
    grid[pos] = uniqueV[i]!;
  }

  // Fill missing values
  const y = new Float64Array(grid.length);
  for (let i = 0; i < grid.length; i++) {
    const g = grid[i];
    if (g !== null && g !== undefined) {
      y[i] = g;
      continue;
    }
    if (dataCompletion === 0) {
      y[i] = 0;
      continue;
    }
    // Linear interpolation between nearest left and right non-null values
    let left = i - 1;
    while (left >= 0 && grid[left] === null) {left--;}
    let right = i + 1;
    while (right < grid.length && grid[right] === null) {right++;}
    if (left >= 0 && right < grid.length) {
      const frac = (i - left) / (right - left);
      y[i] = grid[left]! + frac * (grid[right]! - grid[left]!);
    } else if (left >= 0) {
      y[i] = grid[left]!;
    } else if (right < grid.length) {
      y[i] = grid[right]!;
    } else {
      y[i] = 0;
    }
  }

  return { y, tLast, step };
}

/** Detect seasonal period via detrended autocorrelation. Returns 0 if no seasonality. */
function detectSeasonality(y: Float64Array): number {
  const n = y.length;
  if (n < 4) {return 0;}

  // Detrend via simple linear regression y ~ a + b * i
  const meanX = (n - 1) / 2;
  let meanY = 0;
  for (let i = 0; i < n; i++) {meanY += y[i]!;}
  meanY /= n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - meanX;
    sxx += dx * dx;
    sxy += dx * (y[i]! - meanY);
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const intercept = meanY - slope * meanX;

  const detrended = new Float64Array(n);
  let energy = 0;
  for (let i = 0; i < n; i++) {
    const d = y[i]! - (intercept + slope * i);
    detrended[i] = d;
    energy += d * d;
  }
  if (energy <= 1e-12 * Math.max(1, meanY * meanY * n)) {return 0;}

  const maxLag = Math.min(Math.floor(n / 2), 8760);
  const acf = new Float64Array(maxLag + 1);
  acf[0] = 1;
  for (let lag = 1; lag <= maxLag; lag++) {
    let cov = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i < n - lag; i++) {
      const a = detrended[i]!;
      const b = detrended[i + lag]!;
      cov += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    acf[lag] = denom > 0 ? cov / denom : 0;
  }

  let bestLag = 0;
  let bestVal = 0.25; // minimum significance threshold
  for (let lag = 2; lag <= maxLag; lag++) {
    const v = acf[lag]!;
    if (v > bestVal) {
      // Prefer local peak (or boundary peak at maxLag)
      const leftOk = v >= acf[lag - 1]!;
      const rightOk = lag === maxLag || v >= acf[lag + 1]!;
      if (leftOk && rightOk) {
        bestVal = v;
        bestLag = lag;
      }
    }
  }

  // If bestLag is a multiple of a smaller fundamental lag with strong ACF, prefer fundamental
  if (bestLag > 0) {
    for (let cand = 2; cand <= Math.floor(bestLag / 2); cand++) {
      if (bestLag % cand === 0 && acf[cand]! >= 0.85 * bestVal) {
        return cand;
      }
    }
  }

  return bestLag;
}

interface ETSFit {
  readonly alpha: number;
  readonly beta: number;
  readonly gamma: number;
  readonly seasonLen: number;
  readonly level: number;
  readonly trend: number;
  readonly seasonal: Array<number>;
  readonly mse: number;
  readonly mae: number;
  readonly rmse: number;
  readonly smape: number;
  readonly mase: number;
}

const ETS_GRID: ReadonlyArray<number> = [0.05, 0.25, 0.5, 0.75, 0.95];
const ETS_NO_SEASON_GRID: ReadonlyArray<number> = [0];
const ETS_CD_STEPS: ReadonlyArray<number> = [0.1, 0.05, 0.02, 0.01, 0.005];
const ETS_DIRS: ReadonlyArray<number> = [-1, 1];

let etsInitSScratch = new Float64Array(0);
let etsWorkSScratch = new Float64Array(0);

interface ETSBuffers {
  readonly initS: Float64Array;
  readonly workS: Float64Array;
}

interface ETSInitState {
  readonly initL: number;
  readonly initB: number;
}

function getEtsSeasonalBuffers(L: number): ETSBuffers {
  if (L === 0) {return { initS: EMPTY_F64, workS: EMPTY_F64 };}
  if (L > SCRATCH_CAP) {return { initS: new Float64Array(L), workS: new Float64Array(L) };}
  if (etsInitSScratch.length < L) {
    etsInitSScratch = new Float64Array(L);
    etsWorkSScratch = new Float64Array(L);
  }
  return { initS: etsInitSScratch, workS: etsWorkSScratch };
}

function initETSState(
  y: Float64Array,
  L: number,
  initS: Float64Array,
): ETSInitState {
  if (L > 0) {
    let s1 = 0;
    let trendSum = 0;
    for (let i = 0; i < L; i++) {
      s1 += y[i]!;
      trendSum += (y[L + i]! - y[i]!) / L;
    }
    const mean1 = s1 / L;
    const b = trendSum / L;
    // Initial seasonal components centered around linear trend of first season
    let sSum = 0;
    const halfLm1 = (L - 1) / 2;
    for (let i = 0; i < L; i++) {
      const si = y[i]! - (mean1 + (i - halfLm1) * b);
      initS[i] = si;
      sSum += si;
    }
    const sMean = sSum / L;
    for (let i = 0; i < L; i++) {initS[i] = initS[i]! - sMean;}
    // Level at t = -1 so that yHat[0] = l + b + s[0] matches first-season baseline
    return { initL: mean1 - ((L + 1) / 2) * b, initB: b };
  }
  const b = y[1]! - y[0]!;
  return { initL: y[0]! - b, initB: b };
}

function evalETSRmse(
  y: Float64Array,
  L: number,
  initL: number,
  initB: number,
  initS: Float64Array,
  s: Float64Array,
  alpha: number,
  beta: number,
  gammaParam: number,
): number {
  const n = y.length;
  let l = initL;
  let b = initB;
  const oneMinusA = 1 - alpha;
  const oneMinusB = 1 - beta;
  let sse = 0;

  if (L > 0) {
    for (let i = 0; i < L; i++) {s[i] = initS[i]!;}
    const oneMinusG = 1 - gammaParam;
    let sIdx = 0;
    for (let t = 0; t < n; t++) {
      const yt = y[t]!;
      const sPrev = s[sIdx]!;
      const yHat = l + b + sPrev;
      const err = yt - yHat;
      sse += err * err;

      const lNew = alpha * (yt - sPrev) + oneMinusA * (l + b);
      const bNew = beta * (lNew - l) + oneMinusB * b;
      s[sIdx] = gammaParam * (yt - lNew) + oneMinusG * sPrev;
      l = lNew;
      b = bNew;
      if (++sIdx === L) {sIdx = 0;}
    }
  } else {
    for (let t = 0; t < n; t++) {
      const yt = y[t]!;
      const yHat = l + b;
      const err = yt - yHat;
      sse += err * err;

      const lNew = alpha * yt + oneMinusA * yHat;
      const bNew = beta * (lNew - l) + oneMinusB * b;
      l = lNew;
      b = bNew;
    }
  }

  return Math.sqrt(sse / n);
}

function runETS(
  y: Float64Array,
  seasonLen: number,
  alpha: number,
  beta: number,
  gammaParam: number,
  initL: number,
  initB: number,
  initS: Float64Array,
): ETSFit {
  const n = y.length;
  const seasonalActive = seasonLen >= 2 && n >= 2 * seasonLen;
  const L = seasonalActive ? seasonLen : 0;

  let l = initL;
  let b = initB;
  const s: Array<number> = L > 0 ? new Array<number>(L) : [];
  for (let i = 0; i < L; i++) {s[i] = initS[i]!;}

  let sse = 0;
  let sae = 0;
  let smapeSum = 0;
  let sIdx = 0;
  for (let t = 0; t < n; t++) {
    const yt = y[t]!;
    const sPrev = L > 0 ? s[sIdx]! : 0;
    const yHat = l + b + sPrev;
    const err = yt - yHat;
    sse += err * err;
    sae += Math.abs(err);
    const denom = Math.abs(yt) + Math.abs(yHat);
    if (denom > 0) {smapeSum += (2 * Math.abs(err)) / denom;}

    const lNew = alpha * (yt - sPrev) + (1 - alpha) * (l + b);
    const bNew = beta * (lNew - l) + (1 - beta) * b;
    if (L > 0) {
      s[sIdx] = gammaParam * (yt - lNew) + (1 - gammaParam) * sPrev;
      if (++sIdx === L) {sIdx = 0;}
    }
    l = lNew;
    b = bNew;
  }

  const mse = sse / n;
  const mae = sae / n;
  const rmse = Math.sqrt(mse);
  const smape = smapeSum / n;

  // MASE denominator: naive one-step (or seasonal) MAE
  const naiveLag = L > 0 ? L : 1;
  let naiveSum = 0;
  const naiveCount = n - naiveLag;
  for (let t = naiveLag; t < n; t++) {
    naiveSum += Math.abs(y[t]! - y[t - naiveLag]!);
  }
  const naiveMae = naiveCount > 0 ? naiveSum / naiveCount : 0;
  const mase = naiveMae > 0 ? mae / naiveMae : 0;

  return {
    alpha,
    beta,
    gamma: L > 0 ? gammaParam : 0,
    seasonLen: L,
    level: l,
    trend: b,
    seasonal: s,
    mse,
    mae,
    rmse,
    smape,
    mase,
  };
}

function fitETS(y: Float64Array, seasonalityArg: number): ETSFit | ErrorVal {
  const sInt = Math.trunc(seasonalityArg);
  if (sInt < 0 || sInt > 8760) {return errVal("#NUM!");}

  const L = sInt === 1 ? detectSeasonality(y) : sInt;
  const seasonalActive = L >= 2 && y.length >= 2 * L;
  const effL = seasonalActive ? L : 0;

  const { initS, workS } = getEtsSeasonalBuffers(effL);
  const { initL, initB } = initETSState(y, effL, initS);

  const gGrid = seasonalActive ? ETS_GRID : ETS_NO_SEASON_GRID;

  let bestA = 0.5;
  let bestB = 0.25;
  let bestG = seasonalActive ? 0.25 : 0;
  let bestRmse = Number.POSITIVE_INFINITY;
  for (const a of ETS_GRID) {
    for (const b of ETS_GRID) {
      for (const g of gGrid) {
        const rmse = evalETSRmse(y, effL, initL, initB, initS, workS, a, b, g);
        if (rmse < bestRmse) {
          bestRmse = rmse;
          bestA = a;
          bestB = b;
          bestG = g;
        }
      }
    }
  }

  // Coordinate descent refinement (exact same grid & steps as Rust for parity)
  let a = bestA;
  let b = bestB;
  let g = bestG;
  for (const step of ETS_CD_STEPS) {
    for (let iter = 0; iter < 3; iter++) {
      let improved = false;
      for (const dir of ETS_DIRS) {
        const a2 = Math.min(0.999, Math.max(0.001, a + dir * step));
        const rmse = evalETSRmse(y, effL, initL, initB, initS, workS, a2, b, g);
        if (rmse < bestRmse - 1e-12) {
          bestRmse = rmse;
          a = a2;
          improved = true;
        }
      }
      for (const dir of ETS_DIRS) {
        const b2 = Math.min(0.999, Math.max(0.001, b + dir * step));
        const rmse = evalETSRmse(y, effL, initL, initB, initS, workS, a, b2, g);
        if (rmse < bestRmse - 1e-12) {
          bestRmse = rmse;
          b = b2;
          improved = true;
        }
      }
      if (seasonalActive) {
        for (const dir of ETS_DIRS) {
          const g2 = Math.min(0.999, Math.max(0.001, g + dir * step));
          const rmse = evalETSRmse(y, effL, initL, initB, initS, workS, a, b, g2);
          if (rmse < bestRmse - 1e-12) {
            bestRmse = rmse;
            g = g2;
            improved = true;
          }
        }
      }
      if (!improved) {break;}
    }
  }

  return runETS(y, L, a, b, g, initL, initB, initS);
}

// ============================================================================
// Main Dispatcher (75 Functions)
// ============================================================================

export function evalDistributionFn(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | undefined {
  switch (fnName) {
    // ------------------------------------------------------------------------
    // Gamma / Beta / Chi-Sq (19)
    // ------------------------------------------------------------------------
    case "GAMMA": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const res = gamma(x);
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }

    case "GAMMALN":
    case "GAMMALN.PRECISE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      if (x <= 0) {return errVal("#NUM!");}
      const res = lgamma(x);
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }

    case "GAMMA.DIST":
    case "GAMMADIST": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const alpha = evalNumArg(ctx, args[1]);
      if (isErr(alpha)) {return alpha;}
      const beta = evalNumArg(ctx, args[2]);
      if (isErr(beta)) {return beta;}
      const cum = evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      if (x < 0 || alpha <= 0 || beta <= 0) {return errVal("#NUM!");}
      if (cum) {return numVal(gammaP(alpha, x / beta));}
      if (x === 0) {
        if (alpha === 1) {return numVal(1 / beta);}
        if (alpha > 1) {return numVal(0);}
        return errVal("#NUM!");
      }
      const pdf = Math.exp(
        (alpha - 1) * Math.log(x) - x / beta - lgamma(alpha) - alpha * Math.log(beta),
      );
      return Number.isFinite(pdf) ? numVal(pdf) : errVal("#NUM!");
    }

    case "GAMMA.INV":
    case "GAMMAINV": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const alpha = evalNumArg(ctx, args[1]);
      if (isErr(alpha)) {return alpha;}
      const beta = evalNumArg(ctx, args[2]);
      if (isErr(beta)) {return beta;}
      if (p < 0 || p >= 1 || alpha <= 0 || beta <= 0) {return errVal("#NUM!");}
      if (p === 0) {return numVal(0);}
      const res = gammaPInv(p, alpha) * beta;
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }

    case "BETA.DIST": {
      if (args.length < 4 || args.length > 6) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const alpha = evalNumArg(ctx, args[1]);
      if (isErr(alpha)) {return alpha;}
      const beta = evalNumArg(ctx, args[2]);
      if (isErr(beta)) {return beta;}
      const cum = evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      const aBound = evalOptNumArg(ctx, args[4], 0);
      if (isErr(aBound)) {return aBound;}
      const bBound = evalOptNumArg(ctx, args[5], 1);
      if (isErr(bBound)) {return bBound;}
      if (alpha <= 0 || beta <= 0 || aBound >= bBound || x < aBound || x > bBound) {
        return errVal("#NUM!");
      }
      const u = (x - aBound) / (bBound - aBound);
      if (cum) {return numVal(betaI(u, alpha, beta));}
      if (u === 0) {
        if (alpha === 1) {return numVal(beta / (bBound - aBound));}
        if (alpha > 1) {return numVal(0);}
        return errVal("#NUM!");
      }
      if (u === 1) {
        if (beta === 1) {return numVal(alpha / (bBound - aBound));}
        if (beta > 1) {return numVal(0);}
        return errVal("#NUM!");
      }
      const pdf =
        Math.exp(
          (alpha - 1) * Math.log(u) +
            (beta - 1) * Math.log(1 - u) +
            lgamma(alpha + beta) -
            lgamma(alpha) -
            lgamma(beta),
        ) /
        (bBound - aBound);
      return Number.isFinite(pdf) ? numVal(pdf) : errVal("#NUM!");
    }

    case "BETADIST": {
      // Legacy BETADIST(x, alpha, beta, [A], [B]) is always cumulative
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const alpha = evalNumArg(ctx, args[1]);
      if (isErr(alpha)) {return alpha;}
      const beta = evalNumArg(ctx, args[2]);
      if (isErr(beta)) {return beta;}
      const aBound = evalOptNumArg(ctx, args[3], 0);
      if (isErr(aBound)) {return aBound;}
      const bBound = evalOptNumArg(ctx, args[4], 1);
      if (isErr(bBound)) {return bBound;}
      if (alpha <= 0 || beta <= 0 || aBound >= bBound || x < aBound || x > bBound) {
        return errVal("#NUM!");
      }
      return numVal(betaI((x - aBound) / (bBound - aBound), alpha, beta));
    }

    case "BETA.INV":
    case "BETAINV": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const alpha = evalNumArg(ctx, args[1]);
      if (isErr(alpha)) {return alpha;}
      const beta = evalNumArg(ctx, args[2]);
      if (isErr(beta)) {return beta;}
      const aBound = evalOptNumArg(ctx, args[3], 0);
      if (isErr(aBound)) {return aBound;}
      const bBound = evalOptNumArg(ctx, args[4], 1);
      if (isErr(bBound)) {return bBound;}
      if (alpha <= 0 || beta <= 0 || p <= 0 || p >= 1 || aBound >= bBound) {
        return errVal("#NUM!");
      }
      const u = betaInv(p, alpha, beta);
      return numVal(aBound + u * (bBound - aBound));
    }

    case "CHISQ.DIST": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const cum = evalBoolArg(ctx, args[2]);
      if (isErr(cum)) {return cum;}
      const df = Math.trunc(dfRaw);
      if (x < 0 || df < 1 || df > 1e10) {return errVal("#NUM!");}
      if (cum) {return numVal(gammaP(df / 2, x / 2));}
      const a = df / 2;
      if (x === 0) {
        if (a === 1) {return numVal(0.5);}
        if (a > 1) {return numVal(0);}
        return errVal("#NUM!");
      }
      const pdf = Math.exp((a - 1) * Math.log(x) - x / 2 - lgamma(a) - a * Math.LN2);
      return Number.isFinite(pdf) ? numVal(pdf) : errVal("#NUM!");
    }

    case "CHISQ.DIST.RT":
    case "CHIDIST": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (x < 0 || df < 1 || df > 1e10) {return errVal("#NUM!");}
      return numVal(gammaQ(df / 2, x / 2));
    }

    case "CHISQ.INV": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (p < 0 || p >= 1 || df < 1 || df > 1e10) {return errVal("#NUM!");}
      if (p === 0) {return numVal(0);}
      return numVal(2 * gammaPInv(p, df / 2));
    }

    case "CHISQ.INV.RT":
    case "CHIINV": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (p <= 0 || p > 1 || df < 1 || df > 1e10) {return errVal("#NUM!");}
      if (p === 1) {return numVal(0);}
      return numVal(2 * gammaQInv(p, df / 2));
    }

    case "CHISQ.TEST":
    case "CHITEST": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const actualMat = getMatrix(ctx, args[0]!);
      if (isErr(actualMat)) {return actualMat;}
      const expectedMat = getMatrix(ctx, args[1]!);
      if (isErr(expectedMat)) {return expectedMat;}
      if (actualMat.rows !== expectedMat.rows || actualMat.cols !== expectedMat.cols) {
        return errVal("#N/A");
      }
      const r = actualMat.rows;
      const c = actualMat.cols;
      if (r === 1 && c === 1) {return errVal("#N/A");}
      let chi2 = 0;
      let count = 0;
      for (let i = 0; i < r; i++) {
        for (let j = 0; j < c; j++) {
          const aCell = actualMat.get(i, j);
          const eCell = expectedMat.get(i, j);
          if (aCell.kind === "error") {return aCell;}
          if (eCell.kind === "error") {return eCell;}
          if (aCell.kind === "number" && eCell.kind === "number") {
            if (eCell.value === 0) {return errVal("#DIV/0!");}
            const diff = aCell.value - eCell.value;
            chi2 += (diff * diff) / eCell.value;
            count++;
          }
        }
      }
      if (count === 0) {return errVal("#DIV/0!");}
      const df = r > 1 && c > 1 ? (r - 1) * (c - 1) : Math.max(r, c) - 1;
      return numVal(gammaQ(df / 2, chi2 / 2));
    }

    // ------------------------------------------------------------------------
    // Student's t / F (17)
    // ------------------------------------------------------------------------
    case "T.DIST": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const cum = evalBoolArg(ctx, args[2]);
      if (isErr(cum)) {return cum;}
      const df = Math.trunc(dfRaw);
      if (df < 1) {return errVal("#NUM!");}
      if (cum) {
        const ib = betaI(df / (df + x * x), df / 2, 0.5);
        return numVal(x >= 0 ? 1 - 0.5 * ib : 0.5 * ib);
      }
      const pdf = Math.exp(
        lgamma((df + 1) / 2) -
          lgamma(df / 2) -
          0.5 * Math.log(df * Math.PI) -
          ((df + 1) / 2) * Math.log(1 + (x * x) / df),
      );
      return numVal(pdf);
    }

    case "T.DIST.2T": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (df < 1 || x < 0) {return errVal("#NUM!");}
      return numVal(betaI(df / (df + x * x), df / 2, 0.5));
    }

    case "T.DIST.RT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (df < 1) {return errVal("#NUM!");}
      const halfIb = 0.5 * betaI(df / (df + x * x), df / 2, 0.5);
      return numVal(x >= 0 ? halfIb : 1 - halfIb);
    }

    case "TDIST": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const tailsRaw = evalNumArg(ctx, args[2]);
      if (isErr(tailsRaw)) {return tailsRaw;}
      const df = Math.trunc(dfRaw);
      const tails = Math.trunc(tailsRaw);
      if (df < 1 || x < 0 || (tails !== 1 && tails !== 2)) {return errVal("#NUM!");}
      const p2 = betaI(df / (df + x * x), df / 2, 0.5);
      return numVal(tails === 2 ? p2 : 0.5 * p2);
    }

    case "T.INV": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (df < 1 || p <= 0 || p >= 1) {return errVal("#NUM!");}
      if (p === 0.5) {return numVal(0);}
      if (p < 0.5) {return numVal(-tInv2T(2 * p, df));}
      return numVal(tInv2T(2 * (1 - p), df));
    }

    case "T.INV.2T":
    case "TINV": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const dfRaw = evalNumArg(ctx, args[1]);
      if (isErr(dfRaw)) {return dfRaw;}
      const df = Math.trunc(dfRaw);
      if (df < 1 || p <= 0 || p > 1) {return errVal("#NUM!");}
      return numVal(tInv2T(p, df));
    }

    case "T.TEST":
    case "TTEST": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const tailsRaw = evalNumArg(ctx, args[2]);
      if (isErr(tailsRaw)) {return tailsRaw;}
      const typeRaw = evalNumArg(ctx, args[3]);
      if (isErr(typeRaw)) {return typeRaw;}
      const tails = Math.trunc(tailsRaw);
      const type = Math.trunc(typeRaw);
      if ((tails !== 1 && tails !== 2) || (type !== 1 && type !== 2 && type !== 3)) {
        return errVal("#NUM!");
      }

      let tStat: number;
      let df: number;

      if (type === 1) {
        const m1 = getMatrix(ctx, args[0]!);
        if (isErr(m1)) {return m1;}
        const m2 = getMatrix(ctx, args[1]!);
        if (isErr(m2)) {return m2;}
        const len1 = m1.rows * m1.cols;
        const len2 = m2.rows * m2.cols;
        if (len1 !== len2) {return errVal("#N/A");}
        const diffs: Array<number> = [];
        for (let i = 0; i < len1; i++) {
          const c1 = m1.get(Math.floor(i / m1.cols), i % m1.cols);
          const c2 = m2.get(Math.floor(i / m2.cols), i % m2.cols);
          if (c1.kind === "error") {return c1;}
          if (c2.kind === "error") {return c2;}
          if (c1.kind === "number" && c2.kind === "number") {
            diffs.push(c1.value - c2.value);
          }
        }
        const n = diffs.length;
        if (n < 2) {return errVal("#DIV/0!");}
        const { mean, ssd } = computeMeanAndSSD(diffs);
        const variance = ssd / (n - 1);
        if (variance === 0) {return errVal("#DIV/0!");}
        tStat = Math.abs(mean) / Math.sqrt(variance / n);
        df = n - 1;
      } else {
        const a1 = collectNumbers(ctx, [args[0]!]);
        if (isErr(a1)) {return a1;}
        const a2 = collectNumbers(ctx, [args[1]!]);
        if (isErr(a2)) {return a2;}
        const n1 = a1.length;
        const n2 = a2.length;
        if (type === 2) {
          if (n1 < 1 || n2 < 1 || n1 + n2 <= 2) {return errVal("#DIV/0!");}
          const s1 = computeMeanAndSSD(a1);
          const s2 = computeMeanAndSSD(a2);
          df = n1 + n2 - 2;
          const sp2 = (s1.ssd + s2.ssd) / df;
          if (sp2 === 0) {return errVal("#DIV/0!");}
          tStat = Math.abs(s1.mean - s2.mean) / Math.sqrt(sp2 * (1 / n1 + 1 / n2));
        } else {
          if (n1 < 2 || n2 < 2) {return errVal("#DIV/0!");}
          const s1 = computeMeanAndSSD(a1);
          const s2 = computeMeanAndSSD(a2);
          const v1 = s1.ssd / (n1 - 1);
          const v2 = s2.ssd / (n2 - 1);
          const e1 = v1 / n1;
          const e2 = v2 / n2;
          const se2 = e1 + e2;
          if (se2 === 0) {return errVal("#DIV/0!");}
          tStat = Math.abs(s1.mean - s2.mean) / Math.sqrt(se2);
          df = (se2 * se2) / ((e1 * e1) / (n1 - 1) + (e2 * e2) / (n2 - 1));
        }
      }

      const p2 = betaI(df / (df + tStat * tStat), df / 2, 0.5);
      return numVal(tails === 2 ? p2 : 0.5 * p2);
    }

    case "F.DIST": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const d1Raw = evalNumArg(ctx, args[1]);
      if (isErr(d1Raw)) {return d1Raw;}
      const d2Raw = evalNumArg(ctx, args[2]);
      if (isErr(d2Raw)) {return d2Raw;}
      const cum = evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      const d1 = Math.trunc(d1Raw);
      const d2 = Math.trunc(d2Raw);
      if (x < 0 || d1 < 1 || d2 < 1) {return errVal("#NUM!");}
      if (cum) {
        return numVal(x === 0 ? 0 : betaI((d1 * x) / (d1 * x + d2), d1 / 2, d2 / 2));
      }
      if (x === 0) {
        if (d1 === 2) {return numVal(1);}
        if (d1 > 2) {return numVal(0);}
        return errVal("#NUM!");
      }
      const pdf = Math.exp(
        lgamma((d1 + d2) / 2) -
          lgamma(d1 / 2) -
          lgamma(d2 / 2) +
          (d1 / 2) * Math.log(d1 / d2) +
          (d1 / 2 - 1) * Math.log(x) -
          ((d1 + d2) / 2) * Math.log(1 + (d1 * x) / d2),
      );
      return Number.isFinite(pdf) ? numVal(pdf) : errVal("#NUM!");
    }

    case "F.DIST.RT":
    case "FDIST": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const d1Raw = evalNumArg(ctx, args[1]);
      if (isErr(d1Raw)) {return d1Raw;}
      const d2Raw = evalNumArg(ctx, args[2]);
      if (isErr(d2Raw)) {return d2Raw;}
      const d1 = Math.trunc(d1Raw);
      const d2 = Math.trunc(d2Raw);
      if (x < 0 || d1 < 1 || d2 < 1) {return errVal("#NUM!");}
      return numVal(x === 0 ? 1 : betaI(d2 / (d2 + d1 * x), d2 / 2, d1 / 2));
    }

    case "F.INV": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const d1Raw = evalNumArg(ctx, args[1]);
      if (isErr(d1Raw)) {return d1Raw;}
      const d2Raw = evalNumArg(ctx, args[2]);
      if (isErr(d2Raw)) {return d2Raw;}
      const d1 = Math.trunc(d1Raw);
      const d2 = Math.trunc(d2Raw);
      if (p < 0 || p >= 1 || d1 < 1 || d2 < 1) {return errVal("#NUM!");}
      if (p === 0) {return numVal(0);}
      const u = betaInv(p, d1 / 2, d2 / 2);
      return numVal((d2 * u) / (d1 * (1 - u)));
    }

    case "F.INV.RT":
    case "FINV": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const d1Raw = evalNumArg(ctx, args[1]);
      if (isErr(d1Raw)) {return d1Raw;}
      const d2Raw = evalNumArg(ctx, args[2]);
      if (isErr(d2Raw)) {return d2Raw;}
      const d1 = Math.trunc(d1Raw);
      const d2 = Math.trunc(d2Raw);
      if (p <= 0 || p > 1 || d1 < 1 || d2 < 1) {return errVal("#NUM!");}
      if (p === 1) {return numVal(0);}
      const v = betaInv(p, d2 / 2, d1 / 2);
      return numVal((d2 * (1 - v)) / (d1 * v));
    }

    case "F.TEST":
    case "FTEST": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const a1 = collectNumbers(ctx, [args[0]!]);
      if (isErr(a1)) {return a1;}
      const a2 = collectNumbers(ctx, [args[1]!]);
      if (isErr(a2)) {return a2;}
      if (a1.length < 2 || a2.length < 2) {return errVal("#DIV/0!");}
      const v1 = computeMeanAndSSD(a1).ssd / (a1.length - 1);
      const v2 = computeMeanAndSSD(a2).ssd / (a2.length - 1);
      if (v1 === 0 || v2 === 0) {return errVal("#DIV/0!");}
      const f = v1 / v2;
      const d1 = a1.length - 1;
      const d2 = a2.length - 1;
      const pLeft = betaI((d1 * f) / (d1 * f + d2), d1 / 2, d2 / 2);
      const pRight = betaI(d2 / (d2 + d1 * f), d2 / 2, d1 / 2);
      return numVal(Math.min(1, 2 * Math.min(pLeft, pRight)));
    }

    // ------------------------------------------------------------------------
    // Discrete & Continuous Distributions (19)
    // ------------------------------------------------------------------------
    case "BINOM.DIST":
    case "BINOMDIST": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const kRaw = evalNumArg(ctx, args[0]);
      if (isErr(kRaw)) {return kRaw;}
      const nRaw = evalNumArg(ctx, args[1]);
      if (isErr(nRaw)) {return nRaw;}
      const p = evalNumArg(ctx, args[2]);
      if (isErr(p)) {return p;}
      const cum = evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      const k = Math.trunc(kRaw);
      const n = Math.trunc(nRaw);
      if (n < 0 || k < 0 || k > n || p < 0 || p > 1) {return errVal("#NUM!");}
      return numVal(cum ? binomCDF(k, n, p) : binomPMF(k, n, p));
    }

    case "BINOM.DIST.RANGE": {
      if (args.length < 3 || args.length > 4) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (isErr(nRaw)) {return nRaw;}
      const p = evalNumArg(ctx, args[1]);
      if (isErr(p)) {return p;}
      const s1Raw = evalNumArg(ctx, args[2]);
      if (isErr(s1Raw)) {return s1Raw;}
      const s2Raw =
        args[3] && !isOmittedEmpty(args[3]) ? evalNumArg(ctx, args[3]) : s1Raw;
      if (isErr(s2Raw)) {return s2Raw;}
      const n = Math.trunc(nRaw);
      const s1 = Math.trunc(s1Raw);
      const s2 = Math.trunc(s2Raw);
      if (n < 0 || p < 0 || p > 1 || s1 < 0 || s1 > n || s2 < s1 || s2 > n) {
        return errVal("#NUM!");
      }
      if (s2 - s1 <= 1000) {
        let sum = 0;
        for (let k = s1; k <= s2; k++) {sum += binomPMF(k, n, p);}
        return numVal(Math.min(1, sum));
      }
      const upper = binomCDF(s2, n, p);
      const lower = s1 > 0 ? binomCDF(s1 - 1, n, p) : 0;
      return numVal(Math.max(0, Math.min(1, upper - lower)));
    }

    case "BINOM.INV":
    case "CRITBINOM": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const nRaw = evalNumArg(ctx, args[0]);
      if (isErr(nRaw)) {return nRaw;}
      const p = evalNumArg(ctx, args[1]);
      if (isErr(p)) {return p;}
      const alpha = evalNumArg(ctx, args[2]);
      if (isErr(alpha)) {return alpha;}
      const n = Math.trunc(nRaw);
      if (n < 0 || p < 0 || p > 1 || alpha <= 0 || alpha >= 1) {return errVal("#NUM!");}
      if (p === 0) {return numVal(0);}
      if (p === 1) {return numVal(n);}
      let lo = 0;
      let hi = n;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (binomCDF(mid, n, p) >= alpha) {
          hi = mid;
        } else {
          lo = mid + 1;
        }
      }
      return numVal(lo);
    }

    case "NEGBINOM.DIST":
    case "NEGBINOMDIST": {
      const isLegacy = fnName === "NEGBINOMDIST";
      if (isLegacy ? args.length !== 3 : args.length !== 4) {return errVal("#VALUE!");}
      const fRaw = evalNumArg(ctx, args[0]);
      if (isErr(fRaw)) {return fRaw;}
      const sRaw = evalNumArg(ctx, args[1]);
      if (isErr(sRaw)) {return sRaw;}
      const p = evalNumArg(ctx, args[2]);
      if (isErr(p)) {return p;}
      const cum = isLegacy ? false : evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      const f = Math.trunc(fRaw);
      const s = Math.trunc(sRaw);
      if (f < 0 || s < 1 || p < 0 || p > 1) {return errVal("#NUM!");}
      if (cum) {
        if (p === 0) {return numVal(0);}
        if (p === 1) {return numVal(1);}
        return numVal(betaI(p, s, f + 1));
      }
      if (p === 0) {return numVal(0);}
      if (p === 1) {return numVal(f === 0 ? 1 : 0);}
      return numVal(Math.exp(logChoose(f + s - 1, s - 1) + s * Math.log(p) + f * Math.log(1 - p)));
    }

    case "HYPGEOM.DIST":
    case "HYPGEOMDIST": {
      const isLegacy = fnName === "HYPGEOMDIST";
      if (isLegacy ? args.length !== 4 : args.length !== 5) {return errVal("#VALUE!");}
      const kRaw = evalNumArg(ctx, args[0]);
      if (isErr(kRaw)) {return kRaw;}
      const nRaw = evalNumArg(ctx, args[1]);
      if (isErr(nRaw)) {return nRaw;}
      const popSRaw = evalNumArg(ctx, args[2]);
      if (isErr(popSRaw)) {return popSRaw;}
      const popNRaw = evalNumArg(ctx, args[3]);
      if (isErr(popNRaw)) {return popNRaw;}
      const cum = isLegacy ? false : evalBoolArg(ctx, args[4]);
      if (isErr(cum)) {return cum;}
      const k = Math.trunc(kRaw);
      const n = Math.trunc(nRaw);
      const popS = Math.trunc(popSRaw);
      const popN = Math.trunc(popNRaw);
      const minK = Math.max(0, n - popN + popS);
      if (
        popN <= 0 ||
        n <= 0 ||
        n > popN ||
        popS <= 0 ||
        popS > popN ||
        k < minK ||
        k > Math.min(n, popS)
      ) {
        return errVal("#NUM!");
      }
      if (!cum) {return numVal(hypgeomPMF(k, n, popS, popN));}
      let sum = 0;
      for (let i = minK; i <= k; i++) {sum += hypgeomPMF(i, n, popS, popN);}
      return numVal(Math.min(1, sum));
    }

    case "POISSON.DIST":
    case "POISSON": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const xRaw = evalNumArg(ctx, args[0]);
      if (isErr(xRaw)) {return xRaw;}
      const mean = evalNumArg(ctx, args[1]);
      if (isErr(mean)) {return mean;}
      const cum = evalBoolArg(ctx, args[2]);
      if (isErr(cum)) {return cum;}
      const k = Math.trunc(xRaw);
      if (k < 0 || mean < 0) {return errVal("#NUM!");}
      if (mean === 0) {return numVal(cum ? 1 : k === 0 ? 1 : 0);}
      if (cum) {return numVal(gammaQ(k + 1, mean));}
      return numVal(Math.exp(-mean + k * Math.log(mean) - lgamma(k + 1)));
    }

    case "EXPON.DIST":
    case "EXPONDIST": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const lambda = evalNumArg(ctx, args[1]);
      if (isErr(lambda)) {return lambda;}
      const cum = evalBoolArg(ctx, args[2]);
      if (isErr(cum)) {return cum;}
      if (x < 0 || lambda <= 0) {return errVal("#NUM!");}
      return numVal(cum ? -Math.expm1(-lambda * x) : lambda * Math.exp(-lambda * x));
    }

    case "WEIBULL.DIST":
    case "WEIBULL": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const alpha = evalNumArg(ctx, args[1]);
      if (isErr(alpha)) {return alpha;}
      const beta = evalNumArg(ctx, args[2]);
      if (isErr(beta)) {return beta;}
      const cum = evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      if (x < 0 || alpha <= 0 || beta <= 0) {return errVal("#NUM!");}
      if (cum) {return numVal(x === 0 ? 0 : -Math.expm1(-Math.pow(x / beta, alpha)));}
      if (x === 0) {
        if (alpha === 1) {return numVal(1 / beta);}
        if (alpha > 1) {return numVal(0);}
        return errVal("#NUM!");
      }
      const ratio = x / beta;
      return numVal((alpha / beta) * Math.pow(ratio, alpha - 1) * Math.exp(-Math.pow(ratio, alpha)));
    }

    case "LOGNORM.DIST":
    case "LOGNORMDIST": {
      const isLegacy = fnName === "LOGNORMDIST";
      if (isLegacy ? args.length !== 3 : args.length !== 4) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      const mean = evalNumArg(ctx, args[1]);
      if (isErr(mean)) {return mean;}
      const sd = evalNumArg(ctx, args[2]);
      if (isErr(sd)) {return sd;}
      const cum = isLegacy ? true : evalBoolArg(ctx, args[3]);
      if (isErr(cum)) {return cum;}
      if (x <= 0 || sd <= 0) {return errVal("#NUM!");}
      const z = (Math.log(x) - mean) / sd;
      return numVal(cum ? normSCDF(z) : normSPDF(z) / (x * sd));
    }

    case "LOGNORM.INV":
    case "LOGINV": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const p = evalNumArg(ctx, args[0]);
      if (isErr(p)) {return p;}
      const mean = evalNumArg(ctx, args[1]);
      if (isErr(mean)) {return mean;}
      const sd = evalNumArg(ctx, args[2]);
      if (isErr(sd)) {return sd;}
      if (p <= 0 || p >= 1 || sd <= 0) {return errVal("#NUM!");}
      return numVal(Math.exp(mean + sd * normSInv(p)));
    }

    // ------------------------------------------------------------------------
    // Normal Helpers & Inference (12)
    // ------------------------------------------------------------------------
    case "PHI": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      return numVal(normSPDF(x));
    }

    case "GAUSS": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const z = evalNumArg(ctx, args[0]);
      if (isErr(z)) {return z;}
      return numVal(normSCDF(z) - 0.5);
    }

    case "CONFIDENCE":
    case "CONFIDENCE.NORM": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const alpha = evalNumArg(ctx, args[0]);
      if (isErr(alpha)) {return alpha;}
      const sd = evalNumArg(ctx, args[1]);
      if (isErr(sd)) {return sd;}
      const sizeRaw = evalNumArg(ctx, args[2]);
      if (isErr(sizeRaw)) {return sizeRaw;}
      const n = Math.trunc(sizeRaw);
      if (alpha <= 0 || alpha >= 1 || sd <= 0 || n < 1) {return errVal("#NUM!");}
      return numVal((-normSInv(alpha / 2) * sd) / Math.sqrt(n));
    }

    case "CONFIDENCE.T": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const alpha = evalNumArg(ctx, args[0]);
      if (isErr(alpha)) {return alpha;}
      const sd = evalNumArg(ctx, args[1]);
      if (isErr(sd)) {return sd;}
      const sizeRaw = evalNumArg(ctx, args[2]);
      if (isErr(sizeRaw)) {return sizeRaw;}
      const n = Math.trunc(sizeRaw);
      if (alpha <= 0 || alpha >= 1 || sd <= 0 || n < 1) {return errVal("#NUM!");}
      if (n === 1) {return errVal("#DIV/0!");}
      return numVal((tInv2T(alpha, n - 1) * sd) / Math.sqrt(n));
    }

    case "FISHER": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const x = evalNumArg(ctx, args[0]);
      if (isErr(x)) {return x;}
      if (x <= -1 || x >= 1) {return errVal("#NUM!");}
      return numVal(Math.atanh(x));
    }

    case "FISHERINV": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const y = evalNumArg(ctx, args[0]);
      if (isErr(y)) {return y;}
      return numVal(Math.tanh(y));
    }

    case "Z.TEST":
    case "ZTEST": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const nums = collectNumbers(ctx, [args[0]!]);
      if (isErr(nums)) {return nums;}
      const x = evalNumArg(ctx, args[1]);
      if (isErr(x)) {return x;}
      const n = nums.length;
      if (n === 0) {return errVal("#N/A");}
      const { mean, ssd } = computeMeanAndSSD(nums);
      let s: number;
      if (args[2] && !isOmittedEmpty(args[2])) {
        const sigma = evalNumArg(ctx, args[2]);
        if (isErr(sigma)) {return sigma;}
        if (sigma === 0) {return errVal("#DIV/0!");}
        if (sigma < 0) {return errVal("#NUM!");}
        s = sigma;
      } else {
        if (n < 2) {return errVal("#DIV/0!");}
        s = Math.sqrt(ssd / (n - 1));
        if (s === 0) {return errVal("#DIV/0!");}
      }
      return numVal(normSCDF((x - mean) / (s / Math.sqrt(n))));
    }

    case "PROB": {
      if (args.length < 3 || args.length > 4) {return errVal("#VALUE!");}
      const xMat = getMatrix(ctx, args[0]!);
      if (isErr(xMat)) {return xMat;}
      const pMat = getMatrix(ctx, args[1]!);
      if (isErr(pMat)) {return pMat;}
      const xLen = xMat.rows * xMat.cols;
      const pLen = pMat.rows * pMat.cols;
      if (xLen !== pLen) {return errVal("#N/A");}
      const lo = evalNumArg(ctx, args[2]);
      if (isErr(lo)) {return lo;}
      const hi = args[3] && !isOmittedEmpty(args[3]) ? evalNumArg(ctx, args[3]) : lo;
      if (isErr(hi)) {return hi;}

      let sumP = 0;
      let totalProb = 0;
      for (let i = 0; i < xLen; i++) {
        const xc = xMat.get(Math.floor(i / xMat.cols), i % xMat.cols);
        const pc = pMat.get(Math.floor(i / pMat.cols), i % pMat.cols);
        if (xc.kind === "error") {return xc;}
        if (pc.kind === "error") {return pc;}
        if (xc.kind === "number" && pc.kind === "number") {
          if (pc.value < 0 || pc.value > 1) {return errVal("#NUM!");}
          sumP += pc.value;
          if (xc.value >= lo && xc.value <= hi) {
            totalProb += pc.value;
          }
        }
      }
      if (Math.abs(sumP - 1) > 1e-7) {return errVal("#NUM!");}
      return numVal(totalProb);
    }

    case "SKEW.P": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums = collectNumbers(ctx, args);
      if (isErr(nums)) {return nums;}
      const n = nums.length;
      if (n < 3) {return errVal("#DIV/0!");}
      const { mean, ssd } = computeMeanAndSSD(nums);
      const sd = Math.sqrt(ssd / n);
      if (sd === 0) {return errVal("#DIV/0!");}
      let sumCube = 0;
      for (const x of nums) {
        const z = (x - mean) / sd;
        sumCube += z * z * z;
      }
      return numVal(sumCube / n);
    }

    case "MODE.MULT": {
      if (args.length === 0) {return errVal("#VALUE!");}
      const nums = collectNumbers(ctx, args);
      if (isErr(nums)) {return nums;}
      const counts = new Map<number, number>();
      let maxCount = 0;
      for (const raw of nums) {
        const v = Object.is(raw, -0) ? 0 : raw;
        const c = (counts.get(v) ?? 0) + 1;
        counts.set(v, c);
        if (c > maxCount) {maxCount = c;}
      }
      if (maxCount < 2) {return errVal("#N/A");}
      const modes: Array<FormulaScalar> = [];
      for (const [val, c] of counts) {
        if (c === maxCount) {modes.push(numVal(val));}
      }
      return arrVal(modes.length, 1, modes);
    }

    // ------------------------------------------------------------------------
    // Regression & ETS (8)
    // ------------------------------------------------------------------------
    case "LINEST":
      return evalLinestOrLogest(ctx, args, false);

    case "LOGEST":
      return evalLinestOrLogest(ctx, args, true);

    case "TREND":
      return evalTrendOrGrowth(ctx, args, false);

    case "GROWTH":
      return evalTrendOrGrowth(ctx, args, true);

    case "FORECAST.ETS": {
      if (args.length < 3 || args.length > 6) {return errVal("#VALUE!");}
      const targetDate = evalNumArg(ctx, args[0]);
      if (isErr(targetDate)) {return targetDate;}
      const seasonality = evalOptNumArg(ctx, args[3], 1);
      if (isErr(seasonality)) {return seasonality;}
      const dataCompletion = evalOptNumArg(ctx, args[4], 1);
      if (isErr(dataCompletion)) {return dataCompletion;}
      const aggregation = evalOptNumArg(ctx, args[5], 1);
      if (isErr(aggregation)) {return aggregation;}

      const series = prepareETSSeries(ctx, args[1]!, args[2]!, dataCompletion, aggregation);
      if (isErr(series)) {return series;}
      if (targetDate < series.tLast) {return errVal("#NUM!");}

      const fit = fitETS(series.y, seasonality);
      if (isErr(fit)) {return fit;}

      const h = (targetDate - series.tLast) / series.step;
      let pred = fit.level + h * fit.trend;
      if (fit.seasonLen >= 2) {
        const sIdx = ((series.y.length - 1 + Math.round(h)) % fit.seasonLen + fit.seasonLen) % fit.seasonLen;
        pred += fit.seasonal[sIdx]!;
      }
      return numVal(pred);
    }

    case "FORECAST.ETS.CONFINT": {
      if (args.length < 3 || args.length > 7) {return errVal("#VALUE!");}
      const targetDate = evalNumArg(ctx, args[0]);
      if (isErr(targetDate)) {return targetDate;}
      const confLevel = evalOptNumArg(ctx, args[3], 0.95);
      if (isErr(confLevel)) {return confLevel;}
      if (confLevel <= 0 || confLevel >= 1) {return errVal("#NUM!");}
      const seasonality = evalOptNumArg(ctx, args[4], 1);
      if (isErr(seasonality)) {return seasonality;}
      const dataCompletion = evalOptNumArg(ctx, args[5], 1);
      if (isErr(dataCompletion)) {return dataCompletion;}
      const aggregation = evalOptNumArg(ctx, args[6], 1);
      if (isErr(aggregation)) {return aggregation;}

      const series = prepareETSSeries(ctx, args[1]!, args[2]!, dataCompletion, aggregation);
      if (isErr(series)) {return series;}
      if (targetDate < series.tLast) {return errVal("#NUM!");}

      const fit = fitETS(series.y, seasonality);
      if (isErr(fit)) {return fit;}

      const h = Math.max(1, Math.ceil((targetDate - series.tLast) / series.step));
      let sumC2 = 1;
      for (let j = 1; j < h; j++) {
        let cj = fit.alpha + fit.alpha * fit.beta * j;
        if (fit.seasonLen >= 2 && j % fit.seasonLen === 0) {
          cj += fit.gamma;
        }
        sumC2 += cj * cj;
      }
      const z = normSInv(0.5 + confLevel / 2);
      return numVal(z * fit.rmse * Math.sqrt(sumC2));
    }

    case "FORECAST.ETS.SEASONALITY": {
      if (args.length < 2 || args.length > 4) {return errVal("#VALUE!");}
      const dataCompletion = evalOptNumArg(ctx, args[2], 1);
      if (isErr(dataCompletion)) {return dataCompletion;}
      const aggregation = evalOptNumArg(ctx, args[3], 1);
      if (isErr(aggregation)) {return aggregation;}

      const series = prepareETSSeries(ctx, args[0]!, args[1]!, dataCompletion, aggregation);
      if (isErr(series)) {return series;}
      return numVal(detectSeasonality(series.y));
    }

    case "FORECAST.ETS.STAT": {
      if (args.length < 3 || args.length > 6) {return errVal("#VALUE!");}
      const statRaw = evalNumArg(ctx, args[2]);
      if (isErr(statRaw)) {return statRaw;}
      const statType = Math.trunc(statRaw);
      if (statType < 1 || statType > 8) {return errVal("#NUM!");}
      const seasonality = evalOptNumArg(ctx, args[3], 1);
      if (isErr(seasonality)) {return seasonality;}
      const dataCompletion = evalOptNumArg(ctx, args[4], 1);
      if (isErr(dataCompletion)) {return dataCompletion;}
      const aggregation = evalOptNumArg(ctx, args[5], 1);
      if (isErr(aggregation)) {return aggregation;}

      const series = prepareETSSeries(ctx, args[0]!, args[1]!, dataCompletion, aggregation);
      if (isErr(series)) {return series;}
      const fit = fitETS(series.y, seasonality);
      if (isErr(fit)) {return fit;}

      switch (statType) {
        case 1:
          return numVal(fit.alpha);
        case 2:
          return numVal(fit.beta);
        case 3:
          return numVal(fit.gamma);
        case 4:
          return numVal(fit.mase);
        case 5:
          return numVal(fit.smape);
        case 6:
          return numVal(fit.mae);
        case 7:
          return numVal(fit.rmse);
        case 8:
          return numVal(series.step);
        default:
          return errVal("#NUM!");
      }
    }

    default:
      return undefined;
  }
}
