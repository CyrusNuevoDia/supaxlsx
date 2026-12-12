import {
  asScalar,
  evalNumArg,
  evalStrArg,
  forEachArgScalar,
  isOmittedEmpty,
} from "./functions";
import type { EvalContext } from "./functions";
import { errVal, numVal, strVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaScalar, FormulaValue } from "./types";

export const ENGINEERING_FN_NAMES: ReadonlyArray<string> = [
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
// 1. COMPLEX NUMBERS
// ============================================================================

type ComplexSuffix = "i" | "j";

interface ComplexNum {
  re: number;
  im: number;
  suffix: ComplexSuffix | null;
}

const PURE_REAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const PURE_IMAG_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([ij])$/;
const FULL_COMPLEX_RE =
  /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([+-](?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)?)([ij])$/;

function parseComplexScalar(sc: FormulaScalar): ComplexNum | ErrorVal {
  switch (sc.kind) {
    case "error":
      return sc;
    case "bool":
      return errVal("#VALUE!");
    case "empty":
      return { re: 0, im: 0, suffix: null };
    case "number":
      return Number.isFinite(sc.value)
        ? { re: sc.value, im: 0, suffix: null }
        : errVal("#NUM!");
    case "string": {
      const s = sc.value.trim();
      if (s.length === 0) {
        return errVal("#NUM!");
      }
      if (s === "i" || s === "+i") {
        return { re: 0, im: 1, suffix: "i" };
      }
      if (s === "-i") {
        return { re: 0, im: -1, suffix: "i" };
      }
      if (s === "j" || s === "+j") {
        return { re: 0, im: 1, suffix: "j" };
      }
      if (s === "-j") {
        return { re: 0, im: -1, suffix: "j" };
      }
      if (PURE_REAL_RE.test(s)) {
        const re = Number(s);
        return Number.isFinite(re) ? { re, im: 0, suffix: null } : errVal("#NUM!");
      }
      const imagMatch = PURE_IMAG_RE.exec(s);
      if (imagMatch) {
        const im = Number(imagMatch[1]);
        const suffix = imagMatch[2] as ComplexSuffix;
        return Number.isFinite(im) ? { re: 0, im, suffix } : errVal("#NUM!");
      }
      const fullMatch = FULL_COMPLEX_RE.exec(s);
      if (fullMatch) {
        const re = Number(fullMatch[1]);
        const imPart = fullMatch[2]!;
        const im = imPart === "+" ? 1 : imPart === "-" ? -1 : Number(imPart);
        const suffix = fullMatch[3] as ComplexSuffix;
        return Number.isFinite(re) && Number.isFinite(im)
          ? { re, im, suffix }
          : errVal("#NUM!");
      }
      return errVal("#NUM!");
    }
  }
}

function evalComplexArg(ctx: EvalContext, ast: FormulaAST | undefined): ComplexNum | ErrorVal {
  if (!ast) {
    return errVal("#VALUE!");
  }
  return parseComplexScalar(asScalar(ctx.evalExpr(ast)));
}

function mergeSuffix(
  a: ComplexSuffix | null,
  b: ComplexSuffix | null,
): ComplexSuffix | null | ErrorVal {
  if (a !== null && b !== null && a !== b) {
    return errVal("#VALUE!");
  }
  return a ?? b;
}

function cleanComplexPart(x: number): number {
  if (x === 0) {
    return 0;
  }
  const rounded = Number(x.toPrecision(15));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatComplex(re: number, im: number, suffix: ComplexSuffix = "i"): FormulaValue {
  if (!Number.isFinite(re) || !Number.isFinite(im)) {
    return errVal("#NUM!");
  }
  const r = cleanComplexPart(re);
  const m = cleanComplexPart(im);
  if (m === 0) {
    return strVal(String(r));
  }
  if (r === 0) {
    if (m === 1) {
      return strVal(suffix);
    }
    if (m === -1) {
      return strVal(`-${suffix}`);
    }
    return strVal(`${m}${suffix}`);
  }
  if (m === 1) {
    return strVal(`${r}+${suffix}`);
  }
  if (m === -1) {
    return strVal(`${r}-${suffix}`);
  }
  if (m > 0) {
    return strVal(`${r}+${m}${suffix}`);
  }
  return strVal(`${r}${m}${suffix}`);
}

/** Smith's algorithm for complex division (ar + i*ai) / (br + i*bi) to avoid overflow. */
function complexDiv(
  ar: number,
  ai: number,
  br: number,
  bi: number,
): [number, number] | ErrorVal {
  if (br === 0 && bi === 0) {
    return errVal("#NUM!");
  }
  let re: number;
  let im: number;
  if (Math.abs(br) >= Math.abs(bi)) {
    const r = bi / br;
    const denom = br + bi * r;
    if (denom === 0) {
      return errVal("#NUM!");
    }
    re = (ar + ai * r) / denom;
    im = (ai - ar * r) / denom;
  } else {
    const r = br / bi;
    const denom = bi + br * r;
    if (denom === 0) {
      return errVal("#NUM!");
    }
    re = (ar * r + ai) / denom;
    im = (ai * r - ar) / denom;
  }
  if (!Number.isFinite(re) || !Number.isFinite(im)) {
    return errVal("#NUM!");
  }
  return [re, im];
}

// ============================================================================
// 2. BESSEL FUNCTIONS
// ============================================================================

const EULER_GAMMA = 0.5772156649015329;
const SQRT_PI = Math.sqrt(Math.PI);

/** Hankel P_n(x) and Q_n(x) asymptotic series for large x. */
function hankelPQ(x: number, n: number): [number, number] {
  const mu = 4 * n * n;
  const inv2x = 1 / (2 * x);
  let p = 1;
  let q = 0;
  let term = 1;
  let prevAbs = Number.POSITIVE_INFINITY;
  for (let k = 1; k <= 40; k++) {
    const factor = (mu - (2 * k - 1) * (2 * k - 1)) / (4 * k) * inv2x;
    const nextTerm = term * factor;
    const absNext = Math.abs(nextTerm);
    if (absNext > prevAbs && k > 4) {
      break;
    }
    term = nextTerm;
    prevAbs = absNext;
    if (k % 2 === 1) {
      q += k % 4 === 1 ? term : -term;
    } else {
      p += k % 4 === 0 ? term : -term;
    }
    if (absNext < 1e-16) {
      break;
    }
  }
  return [p, q];
}

const LOG_FACTORIAL_TABLE: Float64Array = (() => {
  const t = new Float64Array(171);
  let s = 0;
  for (let i = 2; i <= 170; i++) {
    s += Math.log(i);
    t[i] = s;
  }
  return t;
})();

function logFactorial(n: number): number {
  if (n <= 170) {
    return LOG_FACTORIAL_TABLE[n]!;
  }
  let s = LOG_FACTORIAL_TABLE[170]!;
  for (let i = 171; i <= n; i++) {
    s += Math.log(i);
  }
  return s;
}

function besselJSeries(x: number, n: number): number {
  const halfX = x / 2;
  const negHalfX2 = -halfX * halfX;
  let term = n === 0 ? 1 : Math.exp(n * Math.log(halfX) - logFactorial(n));
  if (!Number.isFinite(term)) {
    return 0;
  }
  let sum = term;
  for (let k = 1; k <= 200; k++) {
    term *= negHalfX2 / (k * (n + k));
    sum += term;
    if (Math.abs(term) <= Math.abs(sum) * 1e-16) {
      break;
    }
  }
  return sum;
}

function besselJ(x: number, n: number): number {
  if (x === 0) {
    return n === 0 ? 1 : 0;
  }
  if (x < 0) {
    return (n % 2 === 0 ? 1 : -1) * besselJ(-x, n);
  }
  if (x <= 0.1 || (x < n && x < 2)) {
    return besselJSeries(x, n);
  }
  if (x > 100 && x > 2 * n + 20) {
    const [p, q] = hankelPQ(x, n);
    const chi = x - (n * 0.5 + 0.25) * Math.PI;
    return Math.sqrt(2 / (Math.PI * x)) * (p * Math.cos(chi) - q * Math.sin(chi));
  }
  // Miller's downward recurrence with Neumann normalization: J_0 + 2*J_2 + 2*J_4 + ... = 1
  const base = Math.max(n, Math.ceil(x));
  const m = 2 * Math.floor((base + Math.ceil(Math.sqrt(40 * Math.max(base, 10))) + 20) / 2);
  let jp = 0;
  let jc = 1;
  let normSum = 0;
  let ans = 0;
  const twoOverX = 2 / x;
  for (let k = m; k >= 1; k--) {
    const jm = k * twoOverX * jc - jp;
    jp = jc;
    jc = jm;
    const idx = k - 1;
    if (idx === n) {
      ans = jc;
    }
    if (idx % 2 === 0) {
      normSum += idx === 0 ? jc : 2 * jc;
    }
    if (Math.abs(jc) > 1e100) {
      jp *= 1e-100;
      jc *= 1e-100;
      normSum *= 1e-100;
      ans *= 1e-100;
    }
  }
  return ans / normSum;
}

function besselI(x: number, n: number): number {
  if (x === 0) {
    return n === 0 ? 1 : 0;
  }
  if (x < 0) {
    return (n % 2 === 0 ? 1 : -1) * besselI(-x, n);
  }
  if (x > 700) {
    return Number.POSITIVE_INFINITY;
  }
  if (x > 50 && x > n * n * 0.5 + 20) {
    // Asymptotic expansion: I_n(x) ~ e^x / sqrt(2*pi*x) * sum (-1)^k a_k(n) / (2x)^k
    const mu = 4 * n * n;
    const inv2x = 1 / (2 * x);
    let sum = 1;
    let term = 1;
    let prevAbs = Number.POSITIVE_INFINITY;
    for (let k = 1; k <= 40; k++) {
      const nextTerm = -term * ((mu - (2 * k - 1) * (2 * k - 1)) / (4 * k)) * inv2x;
      const absNext = Math.abs(nextTerm);
      if (absNext > prevAbs && k > 4) {
        break;
      }
      term = nextTerm;
      prevAbs = absNext;
      sum += term;
      if (absNext < 1e-16) {
        break;
      }
    }
    return (Math.exp(x) / Math.sqrt(2 * Math.PI * x)) * sum;
  }
  // Power series (all positive terms -> zero cancellation)
  const halfX = x / 2;
  const halfX2 = halfX * halfX;
  let term = n === 0 ? 1 : Math.exp(n * Math.log(halfX) - logFactorial(n));
  if (!Number.isFinite(term) || term === 0) {
    return term;
  }
  let sum = term;
  for (let k = 1; k <= 500; k++) {
    term *= halfX2 / (k * (n + k));
    sum += term;
    if (term <= sum * 1e-16) {
      break;
    }
  }
  return sum;
}

function besselY01(x: number): [number, number] {
  if (x > 14) {
    const [p0, q0] = hankelPQ(x, 0);
    const [p1, q1] = hankelPQ(x, 1);
    const s = Math.sqrt(2 / (Math.PI * x));
    const chi0 = x - 0.25 * Math.PI;
    const chi1 = x - 0.75 * Math.PI;
    return [
      s * (p0 * Math.sin(chi0) + q0 * Math.cos(chi0)),
      s * (p1 * Math.sin(chi1) + q1 * Math.cos(chi1)),
    ];
  }
  const halfX = x / 2;
  const negHalfX2 = -halfX * halfX;
  const lnFactor = (2 / Math.PI) * (Math.log(halfX) + EULER_GAMMA);

  // Y_0 series
  let term0 = 1;
  let h = 0;
  let sum0 = 0;
  for (let k = 1; k <= 120; k++) {
    term0 *= negHalfX2 / (k * k);
    h += 1 / k;
    const contrib = term0 * h;
    sum0 += contrib;
    if (Math.abs(contrib) <= Math.abs(sum0) * 1e-16 && k > 4) {
      break;
    }
  }
  const y0 = lnFactor * besselJ(x, 0) - (2 / Math.PI) * sum0;

  // Y_1 series: -(2/(pi*x)) + (2/pi)*(ln(x/2)+gamma)*J_1(x)
  //             - (x/(2*pi)) * sum_{k=0}^inf (-1)^k (H_k + H_{k+1}) (x^2/4)^k / (k!(k+1)!)
  let term1 = 1;
  let hk1 = 1;
  let sum1 = 1; // k = 0: term1 = 1, H_0 + H_1 = 1
  for (let k = 1; k <= 120; k++) {
    term1 *= negHalfX2 / (k * (k + 1));
    const hk = hk1;
    hk1 += 1 / (k + 1);
    const contrib = term1 * (hk + hk1);
    sum1 += contrib;
    if (Math.abs(contrib) <= Math.abs(sum1) * 1e-16 && k > 4) {
      break;
    }
  }
  const y1 = -2 / (Math.PI * x) + lnFactor * besselJ(x, 1) - (x / (2 * Math.PI)) * sum1;
  return [y0, y1];
}

function besselY(x: number, n: number): number {
  const [y0, y1] = besselY01(x);
  if (n === 0) {
    return y0;
  }
  if (n === 1) {
    return y1;
  }
  let ym = y0;
  let yc = y1;
  for (let k = 1; k < n; k++) {
    const yp = ((2 * k) / x) * yc - ym;
    ym = yc;
    yc = yp;
    if (!Number.isFinite(yc)) {
      return yc;
    }
  }
  return yc;
}

function besselK01(x: number): [number, number] {
  if (x > 745) {
    return [0, 0];
  }
  if (x <= 2) {
    const halfX = x / 2;
    const halfX2 = halfX * halfX;
    const lnGamma = Math.log(halfX) + EULER_GAMMA;

    let term0 = 1;
    let h = 0;
    let sum0 = 0;
    for (let k = 1; k <= 60; k++) {
      term0 *= halfX2 / (k * k);
      h += 1 / k;
      const contrib = term0 * h;
      sum0 += contrib;
      if (contrib <= sum0 * 1e-16) {
        break;
      }
    }
    const k0 = -lnGamma * besselI(x, 0) + sum0;

    let term1 = 1;
    let hk1 = 1;
    let sum1 = 1;
    for (let k = 1; k <= 60; k++) {
      term1 *= halfX2 / (k * (k + 1));
      const hk = hk1;
      hk1 += 1 / (k + 1);
      const contrib = term1 * (hk + hk1);
      sum1 += contrib;
      if (contrib <= sum1 * 1e-16) {
        break;
      }
    }
    const k1 = 1 / x + lnGamma * besselI(x, 1) - (x / 4) * sum1;
    return [k0, k1];
  }

  // Trapezoidal integration of K_v(x) = int_0^inf exp(-x*cosh(t))*cosh(v*t) dt.
  // Doubly-exponential decay gives ~1e-15 accuracy in ~20-30 steps for x > 2.
  const step = 0.2;
  const f0 = Math.exp(-x);
  let sum0 = 0.5 * f0;
  let sum1 = 0.5 * f0;
  for (let i = 1; i <= 60; i++) {
    const t = i * step;
    const ct = Math.cosh(t);
    const val = Math.exp(-x * ct);
    if (val === 0) {
      break;
    }
    sum0 += val;
    sum1 += val * ct;
    if (val * ct <= sum1 * 1e-16) {
      break;
    }
  }
  return [sum0 * step, sum1 * step];
}

function besselK(x: number, n: number): number {
  const [k0, k1] = besselK01(x);
  if (n === 0) {
    return k0;
  }
  if (n === 1) {
    return k1;
  }
  let km = k0;
  let kc = k1;
  for (let k = 1; k < n; k++) {
    const kp = ((2 * k) / x) * kc + km;
    km = kc;
    kc = kp;
    if (!Number.isFinite(kc)) {
      return kc;
    }
  }
  return kc;
}

// ============================================================================
// 3. ERROR FUNCTIONS (ERF / ERFC)
// ============================================================================

/** Full double-precision erfc(z) for z >= 0 using series (z <= 2.5) and Laplace CF (z > 2.5). */
function erfcNonNeg(z: number): number {
  if (z === 0) {
    return 1;
  }
  if (z > 27.5) {
    return 0;
  }
  if (z <= 2.5) {
    // erf(z) = (2/sqrt(pi)) * z * exp(-z^2) * sum_{k=0}^inf (2*z^2)^k / (1*3*...*(2k+1))
    const twoZ2 = 2 * z * z;
    let term = 1;
    let sum = 1;
    for (let k = 1; k <= 100; k++) {
      term *= twoZ2 / (2 * k + 1);
      sum += term;
      if (term <= sum * 1e-16) {
        break;
      }
    }
    const erfVal = (2 / SQRT_PI) * z * Math.exp(-z * z) * sum;
    return Math.max(0, 1 - erfVal);
  }
  // Laplace continued fraction via modified Lentz's algorithm:
  // erfc(z) = (exp(-z^2) / sqrt(pi)) * (1 / (z + (1/2)/(z + (2/2)/(z + ...))))
  const tiny = 1e-30;
  let f = z;
  let c = f;
  let d = 0;
  for (let k = 1; k <= 100; k++) {
    const a = k * 0.5;
    d = z + a * d;
    if (Math.abs(d) < tiny) {
      d = tiny;
    }
    c = z + a / c;
    if (Math.abs(c) < tiny) {
      c = tiny;
    }
    d = 1 / d;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-15) {
      break;
    }
  }
  return Math.exp(-z * z) / (SQRT_PI * f);
}

function erfImpl(x: number): number {
  if (x === 0) {
    return 0;
  }
  const ax = Math.abs(x);
  let res: number;
  if (ax <= 2.5) {
    const twoX2 = 2 * ax * ax;
    let term = 1;
    let sum = 1;
    for (let k = 1; k <= 100; k++) {
      term *= twoX2 / (2 * k + 1);
      sum += term;
      if (term <= sum * 1e-16) {
        break;
      }
    }
    res = (2 / SQRT_PI) * ax * Math.exp(-ax * ax) * sum;
  } else {
    res = 1 - erfcNonNeg(ax);
  }
  return x < 0 ? -res : res;
}

function erfcImpl(x: number): number {
  if (x >= 0) {
    return erfcNonNeg(x);
  }
  return 2 - erfcNonNeg(-x);
}

// ============================================================================
// 4. CROSS-BASE CONVERSIONS (EXACT BIGINT TWO'S-COMPLEMENT)
// ============================================================================

interface BaseSpec {
  radix: number;
  min: bigint;
  max: bigint;
  half: bigint;
  mod: bigint;
}

const BIN_SPEC: BaseSpec = {
  radix: 2,
  min: -512n,
  max: 511n,
  half: 512n,
  mod: 1024n,
};

const OCT_SPEC: BaseSpec = {
  radix: 8,
  min: -536_870_912n,
  max: 536_870_911n,
  half: 536_870_912n,
  mod: 1_073_741_824n,
};

const HEX_SPEC: BaseSpec = {
  radix: 16,
  min: -549_755_813_888n,
  max: 549_755_813_887n,
  half: 549_755_813_888n,
  mod: 1_099_511_627_776n,
};

function convertBase(
  ctx: EvalContext,
  args: ReadonlyArray<FormulaAST>,
  from: BaseSpec,
  to: BaseSpec,
): FormulaValue {
  if (args.length < 1 || args.length > 2) {
    return errVal("#VALUE!");
  }
  const sc = asScalar(ctx.evalExpr(args[0]!));
  if (sc.kind === "error") {
    return sc;
  }
  if (sc.kind === "bool") {
    return errVal("#VALUE!");
  }
  let raw: string;
  if (sc.kind === "empty") {
    raw = "0";
  } else if (sc.kind === "number") {
    if (!Number.isFinite(sc.value)) {
      return errVal("#NUM!");
    }
    raw = Object.is(sc.value, -0) ? "0" : String(sc.value);
  } else {
    raw = sc.value.trim().toUpperCase();
  }

  if (raw.length === 0 || raw.length > 10) {
    return errVal("#NUM!");
  }

  const radixBig = BigInt(from.radix);
  let val = 0n;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    let d: number;
    if (ch >= 48 && ch <= 57) {
      d = ch - 48;
    } else if (ch >= 65 && ch <= 70) {
      d = ch - 55;
    } else {
      return errVal("#NUM!");
    }
    if (d >= from.radix) {
      return errVal("#NUM!");
    }
    val = val * radixBig + BigInt(d);
  }

  if (raw.length === 10 && val >= from.half) {
    val -= from.mod;
  }

  let places: number | undefined;
  if (args.length === 2 && !isOmittedEmpty(args[1]!)) {
    const pRaw = evalNumArg(ctx, args[1]);
    if (typeof pRaw !== "number") {
      return pRaw;
    }
    places = Math.trunc(pRaw);
    if (places <= 0 || places > 10) {
      return errVal("#NUM!");
    }
  }

  if (val < to.min || val > to.max) {
    return errVal("#NUM!");
  }

  if (val < 0n) {
    return strVal((val + to.mod).toString(to.radix).toUpperCase());
  }

  const out = val.toString(to.radix).toUpperCase();
  if (places !== undefined) {
    if (places < out.length) {
      return errVal("#NUM!");
    }
    return strVal(out.padStart(places, "0"));
  }
  return strVal(out);
}

// ============================================================================
// 5. UNIT CONVERSION (CONVERT)
// ============================================================================

type UnitCategory =
  | "mass"
  | "distance"
  | "time"
  | "pressure"
  | "force"
  | "energy"
  | "power"
  | "magnetism"
  | "temperature"
  | "volume"
  | "area"
  | "information"
  | "speed";

interface LinearUnitDef {
  cat: Exclude<UnitCategory, "temperature">;
  factor: number; // multiplies unit -> SI base
  si?: boolean;
  bin?: boolean;
  power?: 1 | 2 | 3;
}

interface TempUnitDef {
  cat: "temperature";
  toK: (v: number) => number;
  fromK: (k: number) => number;
  si?: boolean;
}

type UnitDef = LinearUnitDef | TempUnitDef;

const SI_PREFIXES: ReadonlyMap<string, number> = new Map([
  ["Y", 1e24],
  ["Z", 1e21],
  ["E", 1e18],
  ["P", 1e15],
  ["T", 1e12],
  ["G", 1e9],
  ["M", 1e6],
  ["k", 1e3],
  ["h", 1e2],
  ["e", 1e1],
  ["da", 1e1],
  ["d", 1e-1],
  ["c", 1e-2],
  ["m", 1e-3],
  ["u", 1e-6],
  ["n", 1e-9],
  ["p", 1e-12],
  ["f", 1e-15],
  ["a", 1e-18],
  ["z", 1e-21],
  ["y", 1e-24],
]);

const BIN_PREFIXES: ReadonlyMap<string, number> = new Map([
  ["Yi", 2 ** 80],
  ["Zi", 2 ** 70],
  ["Ei", 2 ** 60],
  ["Pi", 2 ** 50],
  ["Ti", 2 ** 40],
  ["Gi", 2 ** 30],
  ["Mi", 2 ** 20],
  ["ki", 2 ** 10],
  ["Ki", 2 ** 10],
]);

const INCH = 0.0254;
const FOOT = 0.3048;
const YARD = 0.9144;
const MILE = 1609.344;
const NMI = 1852;
const LIGHT_YEAR = 9_460_730_472_580_800;
const LBM_G = 453.59237;
const LBF_N = 0.45359237 * 9.80665;
const US_GAL_M3 = 231 * INCH ** 3; // 0.003785411784
const UK_GAL_M3 = 0.00454609;
const PICA_PT = INCH / 72;

const UNITS: ReadonlyMap<string, UnitDef> = (() => {
  const m = new Map<string, UnitDef>();
  const add = (names: ReadonlyArray<string>, def: UnitDef): void => {
    for (const name of names) {
      m.set(name, def);
    }
  };

  // 1. Weight & Mass (base: g)
  add(["g"], { cat: "mass", factor: 1, si: true });
  add(["sg"], { cat: "mass", factor: (LBF_N / FOOT) * 1000 });
  add(["lbm"], { cat: "mass", factor: LBM_G });
  add(["u"], { cat: "mass", factor: 1.660538782e-24, si: true });
  add(["ozm"], { cat: "mass", factor: LBM_G / 16 });
  add(["grain"], { cat: "mass", factor: LBM_G / 7000 });
  add(["cwt", "shweight"], { cat: "mass", factor: LBM_G * 100 });
  add(["uk_cwt", "lcwt", "hweight"], { cat: "mass", factor: LBM_G * 112 });
  add(["stone"], { cat: "mass", factor: LBM_G * 14 });
  add(["ton"], { cat: "mass", factor: LBM_G * 2000 });
  add(["uk_ton", "LTON", "brton"], { cat: "mass", factor: LBM_G * 2240 });

  // 2. Distance (base: m)
  add(["m"], { cat: "distance", factor: 1, si: true });
  add(["mi"], { cat: "distance", factor: MILE });
  add(["Nmi"], { cat: "distance", factor: NMI });
  add(["in"], { cat: "distance", factor: INCH });
  add(["ft"], { cat: "distance", factor: FOOT });
  add(["yd"], { cat: "distance", factor: YARD });
  add(["ang"], { cat: "distance", factor: 1e-10, si: true });
  add(["ell"], { cat: "distance", factor: 45 * INCH });
  add(["ly"], { cat: "distance", factor: LIGHT_YEAR, si: true });
  add(["parsec"], { cat: "distance", factor: (648_000 / Math.PI) * 149_597_870_700, si: true });
  add(["Picapt", "Pica"], { cat: "distance", factor: PICA_PT, si: true });
  add(["pica"], { cat: "distance", factor: INCH / 6, si: true });
  add(["survey_mi"], { cat: "distance", factor: (5280 * 1200) / 3937 });

  // 3. Time (base: sec)
  add(["sec"], { cat: "time", factor: 1, si: true });
  add(["mn"], { cat: "time", factor: 60 });
  add(["hr"], { cat: "time", factor: 3600 });
  add(["day"], { cat: "time", factor: 86_400 });
  add(["yr"], { cat: "time", factor: 365.25 * 86_400 });

  // 4. Pressure (base: Pa)
  add(["Pa", "p"], { cat: "pressure", factor: 1, si: true });
  add(["atm", "at"], { cat: "pressure", factor: 101_325, si: true });
  add(["mmHg"], { cat: "pressure", factor: 101_325 / 760, si: true });
  add(["PSI"], { cat: "pressure", factor: LBF_N / (INCH * INCH) });
  add(["Torr"], { cat: "pressure", factor: 101_325 / 760, si: true });

  // 5. Force (base: N)
  add(["N"], { cat: "force", factor: 1, si: true });
  add(["dyn", "dy"], { cat: "force", factor: 1e-5, si: true });
  add(["lbf"], { cat: "force", factor: LBF_N });
  add(["pond"], { cat: "force", factor: 0.00980665, si: true });

  // 6. Energy (base: J)
  add(["J"], { cat: "energy", factor: 1, si: true });
  add(["e"], { cat: "energy", factor: 1e-7, si: true });
  add(["c"], { cat: "energy", factor: 4.184, si: true });
  add(["cal"], { cat: "energy", factor: 4.1868, si: true });
  add(["eV", "ev"], { cat: "energy", factor: 1.602176634e-19, si: true });
  add(["HPh", "hh"], { cat: "energy", factor: 550 * LBF_N * FOOT * 3600 });
  add(["Wh", "wh"], { cat: "energy", factor: 3600, si: true });
  add(["flb"], { cat: "energy", factor: LBF_N * FOOT });
  add(["BTU", "btu"], { cat: "energy", factor: 1055.05585262 });

  // 7. Power (base: W)
  add(["W", "w"], { cat: "power", factor: 1, si: true });
  add(["HP", "h"], { cat: "power", factor: 550 * LBF_N * FOOT });
  add(["PS"], { cat: "power", factor: 75 * 9.80665, si: true });

  // 8. Magnetism (base: T)
  add(["T"], { cat: "magnetism", factor: 1, si: true });
  add(["ga"], { cat: "magnetism", factor: 1e-4, si: true });

  // 9. Temperature (affine, base: K)
  add(["K", "kel"], { cat: "temperature", toK: (v) => v, fromK: (k) => k, si: true });
  add(["C", "cel"], {
    cat: "temperature",
    toK: (v) => v + 273.15,
    fromK: (k) => k - 273.15,
  });
  add(["F", "fah"], {
    cat: "temperature",
    toK: (v) => ((v - 32) * 5) / 9 + 273.15,
    fromK: (k) => ((k - 273.15) * 9) / 5 + 32,
  });
  add(["Rank"], {
    cat: "temperature",
    toK: (v) => (v * 5) / 9,
    fromK: (k) => (k * 9) / 5,
  });
  add(["Reau"], {
    cat: "temperature",
    toK: (v) => v * 1.25 + 273.15,
    fromK: (k) => (k - 273.15) * 0.8,
  });

  // 10. Volume (base: m3)
  add(["m3"], { cat: "volume", factor: 1, si: true, power: 3 });
  add(["l", "L", "lt"], { cat: "volume", factor: 1e-3, si: true });
  add(["gal"], { cat: "volume", factor: US_GAL_M3 });
  add(["qt"], { cat: "volume", factor: US_GAL_M3 / 4 });
  add(["pt", "us_pt"], { cat: "volume", factor: US_GAL_M3 / 8 });
  add(["cup"], { cat: "volume", factor: US_GAL_M3 / 16 });
  add(["oz"], { cat: "volume", factor: US_GAL_M3 / 128 });
  add(["tbs"], { cat: "volume", factor: US_GAL_M3 / 256 });
  add(["tsp"], { cat: "volume", factor: US_GAL_M3 / 768 });
  add(["tspm"], { cat: "volume", factor: 5e-6 });
  add(["uk_gal"], { cat: "volume", factor: UK_GAL_M3 });
  add(["uk_qt"], { cat: "volume", factor: UK_GAL_M3 / 4 });
  add(["uk_pt"], { cat: "volume", factor: UK_GAL_M3 / 8 });
  add(["ang3"], { cat: "volume", factor: 1e-30, si: true, power: 3 });
  add(["barrel"], { cat: "volume", factor: 42 * US_GAL_M3 });
  add(["bushel"], { cat: "volume", factor: 2150.42 * INCH ** 3 });
  add(["ft3"], { cat: "volume", factor: FOOT ** 3 });
  add(["in3"], { cat: "volume", factor: INCH ** 3 });
  add(["yd3"], { cat: "volume", factor: YARD ** 3 });
  add(["mi3"], { cat: "volume", factor: MILE ** 3 });
  add(["Nmi3"], { cat: "volume", factor: NMI ** 3 });
  add(["ly3"], { cat: "volume", factor: LIGHT_YEAR ** 3, si: true, power: 3 });
  add(["Picapt3", "Pica3"], { cat: "volume", factor: PICA_PT ** 3, si: true, power: 3 });
  add(["GRT", "regton"], { cat: "volume", factor: 100 * FOOT ** 3 });
  add(["MTON"], { cat: "volume", factor: 40 * FOOT ** 3 });

  // 11. Area (base: m2)
  add(["m2"], { cat: "area", factor: 1, si: true, power: 2 });
  add(["ar"], { cat: "area", factor: 100, si: true });
  add(["ha"], { cat: "area", factor: 10_000, si: true });
  add(["uk_acre", "acre"], { cat: "area", factor: 43_560 * FOOT ** 2 });
  add(["us_acre"], { cat: "area", factor: 43_560 * (1200 / 3937) ** 2 });
  add(["ang2"], { cat: "area", factor: 1e-20, si: true, power: 2 });
  add(["ft2"], { cat: "area", factor: FOOT ** 2 });
  add(["in2"], { cat: "area", factor: INCH ** 2 });
  add(["yd2"], { cat: "area", factor: YARD ** 2 });
  add(["mi2"], { cat: "area", factor: MILE ** 2 });
  add(["Nmi2"], { cat: "area", factor: NMI ** 2 });
  add(["ly2"], { cat: "area", factor: LIGHT_YEAR ** 2, si: true, power: 2 });
  add(["Morgen"], { cat: "area", factor: 2500 });
  add(["Picapt2", "Pica2"], { cat: "area", factor: PICA_PT ** 2, si: true, power: 2 });

  // 12. Information (base: bit)
  add(["bit"], { cat: "information", factor: 1, si: true, bin: true });
  add(["byte"], { cat: "information", factor: 8, si: true, bin: true });

  // 13. Speed (base: m/s)
  add(["m/s", "m/sec"], { cat: "speed", factor: 1, si: true });
  add(["m/h", "m/hr"], { cat: "speed", factor: 1 / 3600, si: true });
  add(["mph"], { cat: "speed", factor: MILE / 3600 });
  add(["kn"], { cat: "speed", factor: NMI / 3600 });
  add(["admkn"], { cat: "speed", factor: (6080 * FOOT) / 3600 });

  return m;
})();

interface ResolvedUnit {
  readonly def: UnitDef;
  readonly prefixScale: number;
  readonly effFactor: number;
}

const RESOLVED_UNITS: Map<string, ResolvedUnit> = (() => {
  const m = new Map<string, ResolvedUnit>();
  for (const [name, def] of UNITS) {
    m.set(name, {
      def,
      prefixScale: 1,
      effFactor: def.cat === "temperature" ? 1 : def.factor,
    });
  }
  return m;
})();

function resolveUnit(raw: string): ResolvedUnit | null {
  const cached = RESOLVED_UNITS.get(raw);
  if (cached !== undefined) {
    return cached;
  }
  if (raw.length >= 3) {
    const p2 = raw.slice(0, 2);
    const rest2 = raw.slice(2);
    const binScale = BIN_PREFIXES.get(p2);
    if (binScale !== undefined) {
      const base = UNITS.get(rest2);
      if (base && base.cat !== "temperature" && base.bin) {
        const res: ResolvedUnit = {
          def: base,
          prefixScale: binScale,
          effFactor: base.factor * binScale,
        };
        RESOLVED_UNITS.set(raw, res);
        return res;
      }
    }
    if (p2 === "da") {
      const base = UNITS.get(rest2);
      if (base && base.si) {
        const pow = base.cat === "temperature" ? 1 : (base.power ?? 1);
        const prefixScale = pow === 1 ? 10 : pow === 2 ? 100 : 1000;
        const res: ResolvedUnit = {
          def: base,
          prefixScale,
          effFactor: base.cat === "temperature" ? 1 : base.factor * prefixScale,
        };
        RESOLVED_UNITS.set(raw, res);
        return res;
      }
    }
  }
  if (raw.length >= 2) {
    const p1 = raw.slice(0, 1);
    const rest1 = raw.slice(1);
    const siScale = SI_PREFIXES.get(p1);
    if (siScale !== undefined) {
      const base = UNITS.get(rest1);
      if (base && base.si) {
        const pow = base.cat === "temperature" ? 1 : (base.power ?? 1);
        const prefixScale =
          pow === 1 ? siScale : pow === 2 ? siScale * siScale : siScale * siScale * siScale;
        const res: ResolvedUnit = {
          def: base,
          prefixScale,
          effFactor: base.cat === "temperature" ? 1 : base.factor * prefixScale,
        };
        RESOLVED_UNITS.set(raw, res);
        return res;
      }
    }
  }
  return null;
}

// ============================================================================
// MAIN DISPATCHER
// ============================================================================

export function evalEngineeringFn(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | undefined {
  switch (fnName) {
    // ---- Complex numbers ----
    case "COMPLEX": {
      if (args.length < 2 || args.length > 3) {
        return errVal("#VALUE!");
      }
      const re = evalNumArg(ctx, args[0]);
      if (typeof re !== "number") {
        return re;
      }
      const im = evalNumArg(ctx, args[1]);
      if (typeof im !== "number") {
        return im;
      }
      let suffix: ComplexSuffix = "i";
      if (args.length === 3 && !isOmittedEmpty(args[2]!)) {
        const s = evalStrArg(ctx, args[2]);
        if (typeof s !== "string") {
          return s;
        }
        if (s !== "i" && s !== "j") {
          return errVal("#VALUE!");
        }
        suffix = s;
      }
      return formatComplex(re, im, suffix);
    }

    case "IMREAL": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return numVal(z.re);
    }

    case "IMAGINARY": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return numVal(z.im);
    }

    case "IMABS": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      const r = Math.hypot(z.re, z.im);
      return Number.isFinite(r) ? numVal(r) : errVal("#NUM!");
    }

    case "IMARGUMENT": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      if (z.re === 0 && z.im === 0) {
        return errVal("#DIV/0!");
      }
      return numVal(Math.atan2(z.im, z.re));
    }

    case "IMCONJUGATE": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return formatComplex(z.re, -z.im, z.suffix ?? "i");
    }

    case "IMSUM": {
      if (args.length < 1) {
        return errVal("#VALUE!");
      }
      let sumRe = 0;
      let sumIm = 0;
      let suffix: ComplexSuffix | null = null;
      for (const arg of args) {
        const err = forEachArgScalar(ctx, arg, (sc, fromRange) => {
          if (fromRange && sc.kind === "empty") {
            return;
          }
          const c = parseComplexScalar(sc);
          if ("kind" in c) {
            return c;
          }
          const merged = mergeSuffix(suffix, c.suffix);
          if (merged !== null && typeof merged !== "string") {
            return merged;
          }
          suffix = merged;
          sumRe += c.re;
          sumIm += c.im;
        });
        if (err) {
          return err;
        }
      }
      return formatComplex(sumRe, sumIm, suffix ?? "i");
    }

    case "IMSUB": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const z1 = evalComplexArg(ctx, args[0]);
      if ("kind" in z1) {
        return z1;
      }
      const z2 = evalComplexArg(ctx, args[1]);
      if ("kind" in z2) {
        return z2;
      }
      const suffix = mergeSuffix(z1.suffix, z2.suffix);
      if (suffix !== null && typeof suffix !== "string") {
        return suffix;
      }
      return formatComplex(z1.re - z2.re, z1.im - z2.im, suffix ?? "i");
    }

    case "IMPRODUCT": {
      if (args.length < 1) {
        return errVal("#VALUE!");
      }
      let prodRe = 1;
      let prodIm = 0;
      let count = 0;
      let suffix: ComplexSuffix | null = null;
      for (const arg of args) {
        const err = forEachArgScalar(ctx, arg, (sc, fromRange) => {
          if (fromRange && sc.kind === "empty") {
            return;
          }
          const c = parseComplexScalar(sc);
          if ("kind" in c) {
            return c;
          }
          const merged = mergeSuffix(suffix, c.suffix);
          if (merged !== null && typeof merged !== "string") {
            return merged;
          }
          suffix = merged;
          const nextRe = prodRe * c.re - prodIm * c.im;
          const nextIm = prodRe * c.im + prodIm * c.re;
          prodRe = nextRe;
          prodIm = nextIm;
          count++;
        });
        if (err) {
          return err;
        }
      }
      if (count === 0) {
        return formatComplex(0, 0, "i");
      }
      return formatComplex(prodRe, prodIm, suffix ?? "i");
    }

    case "IMDIV": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const z1 = evalComplexArg(ctx, args[0]);
      if ("kind" in z1) {
        return z1;
      }
      const z2 = evalComplexArg(ctx, args[1]);
      if ("kind" in z2) {
        return z2;
      }
      const suffix = mergeSuffix(z1.suffix, z2.suffix);
      if (suffix !== null && typeof suffix !== "string") {
        return suffix;
      }
      const q = complexDiv(z1.re, z1.im, z2.re, z2.im);
      if (!Array.isArray(q)) {
        return q;
      }
      return formatComplex(q[0], q[1], suffix ?? "i");
    }

    case "IMEXP": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      const e = Math.exp(z.re);
      return formatComplex(e * Math.cos(z.im), e * Math.sin(z.im), z.suffix ?? "i");
    }

    case "IMLN":
    case "IMLOG10":
    case "IMLOG2": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      if (z.re === 0 && z.im === 0) {
        return errVal("#NUM!");
      }
      const scale =
        fnName === "IMLOG10" ? Math.LOG10E : fnName === "IMLOG2" ? Math.LOG2E : 1;
      const re = Math.log(Math.hypot(z.re, z.im)) * scale;
      const im = Math.atan2(z.im, z.re) * scale;
      return formatComplex(re, im, z.suffix ?? "i");
    }

    case "IMPOWER": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      const n = evalNumArg(ctx, args[1]);
      if (typeof n !== "number") {
        return n;
      }
      if (z.re === 0 && z.im === 0) {
        if (n <= 0) {
          return errVal("#NUM!");
        }
        return formatComplex(0, 0, z.suffix ?? "i");
      }
      const r = Math.hypot(z.re, z.im);
      const theta = Math.atan2(z.im, z.re);
      const rn = r ** n;
      const nt = n * theta;
      return formatComplex(rn * Math.cos(nt), rn * Math.sin(nt), z.suffix ?? "i");
    }

    case "IMSQRT": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      const r = Math.hypot(z.re, z.im);
      const re = Math.sqrt(Math.max(0, (r + z.re) * 0.5));
      const imMag = Math.sqrt(Math.max(0, (r - z.re) * 0.5));
      return formatComplex(re, z.im < 0 ? -imMag : imMag, z.suffix ?? "i");
    }

    case "IMSIN": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return formatComplex(
        Math.sin(z.re) * Math.cosh(z.im),
        Math.cos(z.re) * Math.sinh(z.im),
        z.suffix ?? "i",
      );
    }

    case "IMCOS": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return formatComplex(
        Math.cos(z.re) * Math.cosh(z.im),
        -Math.sin(z.re) * Math.sinh(z.im),
        z.suffix ?? "i",
      );
    }

    case "IMTAN":
    case "IMCOT":
    case "IMSEC":
    case "IMCSC": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      const sr = Math.sin(z.re) * Math.cosh(z.im);
      const si = Math.cos(z.re) * Math.sinh(z.im);
      const cr = Math.cos(z.re) * Math.cosh(z.im);
      const ci = -Math.sin(z.re) * Math.sinh(z.im);
      const q =
        fnName === "IMTAN"
          ? complexDiv(sr, si, cr, ci)
          : fnName === "IMCOT"
            ? complexDiv(cr, ci, sr, si)
            : fnName === "IMSEC"
              ? complexDiv(1, 0, cr, ci)
              : complexDiv(1, 0, sr, si);
      if (!Array.isArray(q)) {
        return q;
      }
      return formatComplex(q[0], q[1], z.suffix ?? "i");
    }

    case "IMSINH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return formatComplex(
        Math.sinh(z.re) * Math.cos(z.im),
        Math.cosh(z.re) * Math.sin(z.im),
        z.suffix ?? "i",
      );
    }

    case "IMCOSH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      return formatComplex(
        Math.cosh(z.re) * Math.cos(z.im),
        Math.sinh(z.re) * Math.sin(z.im),
        z.suffix ?? "i",
      );
    }

    case "IMSECH":
    case "IMCSCH": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const z = evalComplexArg(ctx, args[0]);
      if ("kind" in z) {
        return z;
      }
      const dr =
        fnName === "IMSECH"
          ? Math.cosh(z.re) * Math.cos(z.im)
          : Math.sinh(z.re) * Math.cos(z.im);
      const di =
        fnName === "IMSECH"
          ? Math.sinh(z.re) * Math.sin(z.im)
          : Math.cosh(z.re) * Math.sin(z.im);
      const q = complexDiv(1, 0, dr, di);
      if (!Array.isArray(q)) {
        return q;
      }
      return formatComplex(q[0], q[1], z.suffix ?? "i");
    }

    // ---- Bessel functions ----
    case "BESSELI":
    case "BESSELJ":
    case "BESSELK":
    case "BESSELY": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      const nRaw = evalNumArg(ctx, args[1]);
      if (typeof nRaw !== "number") {
        return nRaw;
      }
      const n = Math.trunc(nRaw);
      if (n < 0) {
        return errVal("#NUM!");
      }
      if ((fnName === "BESSELK" || fnName === "BESSELY") && x <= 0) {
        return errVal("#NUM!");
      }
      const res =
        fnName === "BESSELI"
          ? besselI(x, n)
          : fnName === "BESSELJ"
            ? besselJ(x, n)
            : fnName === "BESSELK"
              ? besselK(x, n)
              : besselY(x, n);
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }

    // ---- Error functions ----
    case "ERF": {
      if (args.length < 1 || args.length > 2) {
        return errVal("#VALUE!");
      }
      const lower = evalNumArg(ctx, args[0]);
      if (typeof lower !== "number") {
        return lower;
      }
      if (args.length === 1 || isOmittedEmpty(args[1]!)) {
        return numVal(erfImpl(lower));
      }
      const upper = evalNumArg(ctx, args[1]);
      if (typeof upper !== "number") {
        return upper;
      }
      return numVal(erfImpl(upper) - erfImpl(lower));
    }

    case "ERF.PRECISE": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      return numVal(erfImpl(x));
    }

    case "ERFC":
    case "ERFC.PRECISE": {
      if (args.length !== 1) {
        return errVal("#VALUE!");
      }
      const x = evalNumArg(ctx, args[0]);
      if (typeof x !== "number") {
        return x;
      }
      return numVal(erfcImpl(x));
    }

    // ---- Cross-base conversions ----
    case "BIN2HEX":
      return convertBase(ctx, args, BIN_SPEC, HEX_SPEC);
    case "BIN2OCT":
      return convertBase(ctx, args, BIN_SPEC, OCT_SPEC);
    case "HEX2BIN":
      return convertBase(ctx, args, HEX_SPEC, BIN_SPEC);
    case "HEX2OCT":
      return convertBase(ctx, args, HEX_SPEC, OCT_SPEC);
    case "OCT2BIN":
      return convertBase(ctx, args, OCT_SPEC, BIN_SPEC);
    case "OCT2HEX":
      return convertBase(ctx, args, OCT_SPEC, HEX_SPEC);

    // ---- Unit conversion ----
    case "CONVERT": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const val = evalNumArg(ctx, args[0]);
      if (typeof val !== "number") {
        return val;
      }
      const fromStr = evalStrArg(ctx, args[1]);
      if (typeof fromStr !== "string") {
        return fromStr;
      }
      const toStr = evalStrArg(ctx, args[2]);
      if (typeof toStr !== "string") {
        return toStr;
      }
      const fromU = resolveUnit(fromStr);
      const toU = resolveUnit(toStr);
      if (!fromU || !toU || fromU.def.cat !== toU.def.cat) {
        return errVal("#N/A");
      }
      let out: number;
      if (fromU.def.cat === "temperature" && toU.def.cat === "temperature") {
        const k = fromU.def.toK(val * fromU.prefixScale);
        out = toU.def.fromK(k) / toU.prefixScale;
      } else if (fromU.def.cat !== "temperature" && toU.def.cat !== "temperature") {
        out = (val * fromU.effFactor) / toU.effFactor;
      } else {
        return errVal("#N/A");
      }
      return Number.isFinite(out) ? numVal(out) : errVal("#NUM!");
    }

    default:
      return undefined;
  }
}
