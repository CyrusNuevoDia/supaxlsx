import {
  asScalar,
  coerceToBool,
  coerceToNumber,
  evalNumArg,
  forEachArgScalar,
  isOmittedEmpty,
  serialToYMD,
  ymdToSerial,
} from "./functions";
import type { EvalContext } from "./functions";
import { errVal, numVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaValue } from "./types";

export const BONDS_FN_NAMES: ReadonlyArray<string> = [
  // Treasury Bills & Discounted / Maturity Securities (10)
  "TBILLEQ",
  "TBILLPRICE",
  "TBILLYIELD",
  "DISC",
  "INTRATE",
  "RECEIVED",
  "PRICEDISC",
  "YIELDDISC",
  "PRICEMAT",
  "YIELDMAT",
  // Accrued Interest (2)
  "ACCRINT",
  "ACCRINTM",
  // Fractional Dollars, Rates & Schedules (6)
  "DOLLARDE",
  "DOLLARFR",
  "FVSCHEDULE",
  "ISPMT",
  "PDURATION",
  "RRI",
  // Variable & French Depreciation (3)
  "VDB",
  "AMORDEGRC",
  "AMORLINC",
  // Coupon Dates & Counts (6)
  "COUPDAYBS",
  "COUPDAYS",
  "COUPDAYSNC",
  "COUPNCD",
  "COUPNUM",
  "COUPPCD",
  // Bonds, Duration & Odd-Period Bonds (8)
  "PRICE",
  "YIELD",
  "DURATION",
  "MDURATION",
  "ODDFPRICE",
  "ODDFYIELD",
  "ODDLPRICE",
  "ODDLYIELD",
];

// ===========================================================================
// Date & Day-Count Basis Helpers
// ===========================================================================

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function isEndOfMonth(year: number, month: number, day: number): boolean {
  return day === daysInMonth(year, month);
}

function isLastDayOfFeb(year: number, month: number, day: number): boolean {
  return month === 2 && day === (isLeapYear(year) ? 29 : 28);
}

function addMonths(
  year: number,
  month: number,
  day: number,
  deltaMonths: number,
  eom: boolean,
  date1904: boolean,
): number | ErrorVal {
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
  const dim = daysInMonth(targetYear, targetMonth);
  const targetDay = eom ? dim : Math.min(day, dim);
  return ymdToSerial(targetYear, targetMonth, targetDay, date1904);
}

function daysBetween(s: number, e: number, basis: number, date1904: boolean): number {
  if (s === e) {
    return 0;
  }
  switch (basis) {
    case 0: {
      const p1 = serialToYMD(s, date1904);
      const p2 = serialToYMD(e, date1904);
      let d1 = p1.day;
      let d2 = p2.day;
      const startIsLastFeb = isLastDayOfFeb(p1.year, p1.month, d1);
      const endIsLastFeb = isLastDayOfFeb(p2.year, p2.month, d2);
      if (startIsLastFeb && endIsLastFeb) {
        d2 = 30;
      }
      if (startIsLastFeb) {
        d1 = 30;
      }
      if (d2 === 31 && (d1 === 30 || d1 === 31)) {
        d2 = 30;
      }
      if (d1 === 31) {
        d1 = 30;
      }
      return (p2.year - p1.year) * 360 + (p2.month - p1.month) * 30 + (d2 - d1);
    }
    case 1:
    case 2:
    case 3:
      return e - s;
    case 4: {
      const p1 = serialToYMD(s, date1904);
      const p2 = serialToYMD(e, date1904);
      const d1 = Math.min(p1.day, 30);
      const d2 = Math.min(p2.day, 30);
      return (p2.year - p1.year) * 360 + (p2.month - p1.month) * 30 + (d2 - d1);
    }
    default:
      return e - s;
  }
}

function annualBasis(s: number, e: number, basis: number, date1904: boolean): number {
  switch (basis) {
    case 0:
    case 2:
    case 4:
      return 360;
    case 3:
      return 365;
    case 1: {
      const p1 = serialToYMD(s, date1904);
      const p2 = serialToYMD(e, date1904);
      if (p1.year === p2.year) {
        return isLeapYear(p1.year) ? 366 : 365;
      }
      const withinOneYear =
        p2.year === p1.year + 1 &&
        (p2.month < p1.month || (p2.month === p1.month && p2.day <= p1.day));
      if (withinOneYear) {
        const hasFeb29 =
          (isLeapYear(p1.year) && (p1.month < 2 || (p1.month === 2 && p1.day <= 29))) ||
          (isLeapYear(p2.year) && (p2.month > 2 || (p2.month === 2 && p2.day === 29)));
        return hasFeb29 ? 366 : 365;
      }
      let totalYearDays = 0;
      for (let y = p1.year; y <= p2.year; y++) {
        totalYearDays += isLeapYear(y) ? 366 : 365;
      }
      return totalYearDays / (p2.year - p1.year + 1);
    }
    default:
      return 360;
  }
}

function yearFrac(s: number, e: number, basis: number, date1904: boolean): number {
  if (s === e) {
    return 0;
  }
  const lo = s <= e ? s : e;
  const hi = s <= e ? e : s;
  return daysBetween(lo, hi, basis, date1904) / annualBasis(lo, hi, basis, date1904);
}

function isValidFreq(freq: number): boolean {
  return freq === 1 || freq === 2 || freq === 4;
}

function isValidBasis(basis: number): boolean {
  return basis >= 0 && basis <= 4;
}

function evalDateArg(ctx: EvalContext, ast: FormulaAST | undefined): number | ErrorVal {
  const raw = evalNumArg(ctx, ast);
  if (typeof raw !== "number") {
    return raw;
  }
  const d = Math.trunc(raw);
  if (d < 0) {
    return errVal("#NUM!");
  }
  return d;
}

function evalBasisArg(ctx: EvalContext, ast: FormulaAST | undefined): number | ErrorVal {
  const raw = evalNumArg(ctx, ast, 0);
  if (typeof raw !== "number") {
    return raw;
  }
  const basis = Math.trunc(raw);
  if (!isValidBasis(basis)) {
    return errVal("#NUM!");
  }
  return basis;
}

function evalFreqArg(ctx: EvalContext, ast: FormulaAST | undefined): number | ErrorVal {
  const raw = evalNumArg(ctx, ast);
  if (typeof raw !== "number") {
    return raw;
  }
  const freq = Math.trunc(raw);
  if (!isValidFreq(freq)) {
    return errVal("#NUM!");
  }
  return freq;
}

// ===========================================================================
// Coupon Schedule Computation
// ===========================================================================

interface CouponSchedule {
  pcd: number;
  ncd: number;
  num: number;
  days: number;
  dayBS: number;
  daysNC: number;
}

function computeCouponSchedule(
  settlement: number,
  maturity: number,
  freq: number,
  basis: number,
  date1904: boolean,
): CouponSchedule | ErrorVal {
  if (settlement >= maturity) {
    return errVal("#NUM!");
  }
  const monthsPerCoupon = 12 / freq;
  const mYMD = serialToYMD(maturity, date1904);
  const sYMD = serialToYMD(settlement, date1904);
  const eom = isEndOfMonth(mYMD.year, mYMD.month, mYMD.day);

  const diffMonths = (mYMD.year - sYMD.year) * 12 + (mYMD.month - sYMD.month);
  let k = Math.max(0, Math.floor(diffMonths / monthsPerCoupon));

  // Ensure coupon at -k * monthsPerCoupon is strictly > settlement
  while (k > 0) {
    const d = addMonths(mYMD.year, mYMD.month, mYMD.day, -k * monthsPerCoupon, eom, date1904);
    if (typeof d !== "number") {
      return d;
    }
    if (d > settlement) {
      break;
    }
    k--;
  }

  let ncd = addMonths(mYMD.year, mYMD.month, mYMD.day, -k * monthsPerCoupon, eom, date1904);
  if (typeof ncd !== "number") {
    return ncd;
  }

  // Step backward until -(k + 1) * monthsPerCoupon is <= settlement
  let pcd: number;
  while (true) {
    const prev = addMonths(
      mYMD.year,
      mYMD.month,
      mYMD.day,
      -(k + 1) * monthsPerCoupon,
      eom,
      date1904,
    );
    if (typeof prev !== "number") {
      return prev;
    }
    if (prev <= settlement) {
      pcd = prev;
      break;
    }
    ncd = prev;
    k++;
  }

  const num = k + 1;
  const days =
    basis === 1 ? ncd - pcd : basis === 3 ? 365 / freq : 360 / freq;
  const dayBS =
    basis === 0 || basis === 4
      ? daysBetween(pcd, settlement, basis, date1904)
      : settlement - pcd;
  const daysNC =
    basis === 0 || basis === 4 ? days - dayBS : ncd - settlement;

  return { pcd, ncd, num, days, dayBS, daysNC };
}

function quasiPeriodLength(
  qStart: number,
  qEnd: number,
  freq: number,
  basis: number,
): number {
  if (basis === 1) {
    return qEnd - qStart;
  }
  if (basis === 3) {
    return 365 / freq;
  }
  return 360 / freq;
}

// ===========================================================================
// Bond Pricing & Root-Finding Helpers
// ===========================================================================

function calcRegularBondPrice(
  rate: number,
  yld: number,
  redemption: number,
  freq: number,
  sched: CouponSchedule,
): number {
  const coupon = (100 * rate) / freq;
  const accrued = coupon * (sched.dayBS / sched.days);
  const dscE = sched.daysNC / sched.days;
  if (sched.num === 1) {
    return (redemption + coupon) / (1 + (yld / freq) * dscE) - accrued;
  }
  const factor = 1 + yld / freq;
  const invFactor = 1 / factor;
  let disc = factor ** -dscE;
  let pv = 0;
  for (let k = 1; k <= sched.num; k++) {
    pv += coupon * disc;
    if (k === sched.num) {
      pv += redemption * disc;
    } else {
      disc *= invFactor;
    }
  }
  return pv - accrued;
}

function calcRegularBondPriceDeriv(
  rate: number,
  yld: number,
  redemption: number,
  freq: number,
  sched: CouponSchedule,
): number {
  const coupon = (100 * rate) / freq;
  const dscE = sched.daysNC / sched.days;
  const factor = 1 + yld / freq;
  const invFactor = 1 / factor;
  const invFreq = 1 / freq;
  let disc = factor ** -(dscE + 1);
  let dpv = 0;
  for (let k = 1; k <= sched.num; k++) {
    const expK = k - 1 + dscE;
    dpv -= expK * coupon * disc;
    if (k === sched.num) {
      dpv -= expK * redemption * disc;
    } else {
      disc *= invFactor;
    }
  }
  return dpv * invFreq;
}

/**
 * Safeguarded Newton-Raphson + bisection solver for a strictly decreasing
 * bond price function f(y) - targetPrice = 0 on domain y > -freq.
 */
function solveBondYield(
  evalPrice: (y: number) => number,
  evalDeriv: (y: number) => number,
  targetPrice: number,
  freq: number,
  initialGuess: number,
): number | ErrorVal {
  const f = (y: number): number => evalPrice(y) - targetPrice;

  // Bracket the root [lo, hi] where f(lo) >= 0 >= f(hi)
  let lo = 0;
  let fLo = f(lo);
  if (Math.abs(fLo) < 1e-12) {
    return lo;
  }

  let hi = Math.max(initialGuess, 0.1);
  if (fLo > 0) {
    // Root is positive: expand hi until f(hi) <= 0
    while (f(hi) > 0) {
      hi *= 2;
      if (hi > 1e6 || !Number.isFinite(hi)) {
        return errVal("#NUM!");
      }
    }
  } else {
    // Root is negative: move lo down toward -freq
    hi = 0;
    const minY = -freq + 1e-9;
    let step = 0.05;
    while (true) {
      lo = Math.max(minY, -step);
      fLo = f(lo);
      if (Number.isFinite(fLo) && fLo >= 0) {
        break;
      }
      if (lo <= minY) {
        return errVal("#NUM!");
      }
      step = step < freq * 0.5 ? step * 2 : (step + freq) / 2;
    }
  }

  if (Math.abs(f(hi)) < 1e-12) {
    return hi;
  }
  if (Math.abs(f(lo)) < 1e-12) {
    return lo;
  }

  let y = initialGuess > lo && initialGuess < hi ? initialGuess : (lo + hi) / 2;
  for (let iter = 0; iter < 100; iter++) {
    const fy = f(y);
    if (!Number.isFinite(fy)) {
      y = (lo + hi) / 2;
      continue;
    }
    if (Math.abs(fy) < 1e-12 || hi - lo < 1e-13) {
      return y;
    }
    if (fy > 0) {
      lo = y;
    } else {
      hi = y;
    }

    const dfy = evalDeriv(y);
    let next = Number.isFinite(dfy) && Math.abs(dfy) > 1e-15 ? y - fy / dfy : Number.NaN;
    if (!Number.isFinite(next) || next <= lo || next >= hi) {
      next = (lo + hi) / 2;
    }
    y = next;
  }
  return y;
}

// ===========================================================================
// Odd-First & Odd-Last Coupon Schedule Helpers
// ===========================================================================

interface OddFirstContext {
  n: number;
  nq: number;
  dscE: number;
  sumDC: number;
  sumA: number;
}

function computeOddFirstContext(
  settlement: number,
  maturity: number,
  issue: number,
  firstCoupon: number,
  freq: number,
  basis: number,
  date1904: boolean,
): OddFirstContext | ErrorVal {
  if (issue > settlement || settlement >= firstCoupon || firstCoupon >= maturity) {
    return errVal("#NUM!");
  }
  const monthsPerCoupon = 12 / freq;

  // Count total coupons N from settlement to maturity (firstCoupon + regular coupons to maturity)
  const regularSched = computeCouponSchedule(firstCoupon, maturity, freq, basis, date1904);
  if ("kind" in regularSched) {
    return regularSched;
  }
  const n = regularSched.num + 1;

  // Roll quasi-coupon dates backward from firstCoupon until <= issue
  const fcYMD = serialToYMD(firstCoupon, date1904);
  const eom = isEndOfMonth(fcYMD.year, fcYMD.month, fcYMD.day);
  const quasiDates: Array<number> = [firstCoupon];
  for (let step = 1; ; step++) {
    const q = addMonths(
      fcYMD.year,
      fcYMD.month,
      fcYMD.day,
      -step * monthsPerCoupon,
      eom,
      date1904,
    );
    if (typeof q !== "number") {
      return q;
    }
    quasiDates.push(q);
    if (q <= issue) {
      break;
    }
    if (step > 10_000) {
      return errVal("#NUM!");
    }
  }

  // quasiDates[0] = firstCoupon, quasiDates[nc] <= issue
  const nc = quasiDates.length - 1;
  let sumDC = 0;
  let sumA = 0;
  let nq = 0;
  let dscE = 0;

  for (let i = 0; i < nc; i++) {
    const qEnd = quasiDates[i]!;
    const qStart = quasiDates[i + 1]!;
    const nl = quasiPeriodLength(qStart, qEnd, freq, basis);
    const dcStart = Math.max(qStart, issue);
    const dc = daysBetween(dcStart, qEnd, basis, date1904);
    sumDC += dc / nl;

    if (settlement > qStart) {
      const aEnd = Math.min(qEnd, settlement);
      const a = daysBetween(dcStart, aEnd, basis, date1904);
      sumA += a / nl;
    }

    if (settlement >= qStart && settlement < qEnd) {
      nq = i;
      const dsc =
        basis === 0 || basis === 4
          ? nl - daysBetween(qStart, settlement, basis, date1904)
          : qEnd - settlement;
      dscE = dsc / nl;
    }
  }

  return { n, nq, dscE, sumDC, sumA };
}

function calcOddFirstPrice(
  ctx: OddFirstContext,
  rate: number,
  yld: number,
  redemption: number,
  freq: number,
): number {
  const coupon = (100 * rate) / freq;
  const factor = 1 + yld / freq;
  const invFactor = 1 / factor;
  const firstExp = ctx.nq + ctx.dscE;
  let disc = factor ** -firstExp;
  let pv = coupon * ctx.sumDC * disc;
  if (ctx.n === 1) {
    pv += redemption * disc;
  } else {
    for (let k = 2; k <= ctx.n; k++) {
      disc *= invFactor;
      pv += coupon * disc;
      if (k === ctx.n) {
        pv += redemption * disc;
      }
    }
  }
  return pv - coupon * ctx.sumA;
}

function calcOddFirstPriceDeriv(
  ctx: OddFirstContext,
  rate: number,
  yld: number,
  redemption: number,
  freq: number,
): number {
  const coupon = (100 * rate) / freq;
  const factor = 1 + yld / freq;
  const invFactor = 1 / factor;
  const firstExp = ctx.nq + ctx.dscE;
  let disc = factor ** -(firstExp + 1);
  let dpv = -firstExp * coupon * ctx.sumDC * disc;
  if (ctx.n === 1) {
    dpv -= firstExp * redemption * disc;
  } else {
    for (let k = 2; k <= ctx.n; k++) {
      disc *= invFactor;
      const expK = k - 1 + firstExp;
      dpv -= expK * coupon * disc;
      if (k === ctx.n) {
        dpv -= expK * redemption * disc;
      }
    }
  }
  return dpv / freq;
}

interface OddLastContext {
  dc: number;
  a: number;
  dsc: number;
}

function computeOddLastContext(
  settlement: number,
  maturity: number,
  lastInterest: number,
  freq: number,
  basis: number,
  date1904: boolean,
): OddLastContext | ErrorVal {
  if (lastInterest >= settlement || settlement >= maturity) {
    return errVal("#NUM!");
  }
  const monthsPerCoupon = 12 / freq;
  const liYMD = serialToYMD(lastInterest, date1904);
  const eom = isEndOfMonth(liYMD.year, liYMD.month, liYMD.day);

  const quasiDates: Array<number> = [lastInterest];
  for (let step = 1; ; step++) {
    const q = addMonths(
      liYMD.year,
      liYMD.month,
      liYMD.day,
      step * monthsPerCoupon,
      eom,
      date1904,
    );
    if (typeof q !== "number") {
      return q;
    }
    quasiDates.push(q);
    if (q >= maturity) {
      break;
    }
    if (step > 10_000) {
      return errVal("#NUM!");
    }
  }

  let dc = 0;
  let a = 0;
  let dsc = 0;
  for (let i = 0; i < quasiDates.length - 1; i++) {
    const qStart = quasiDates[i]!;
    const qEnd = quasiDates[i + 1]!;
    const nl = quasiPeriodLength(qStart, qEnd, freq, basis);

    const dcEnd = Math.min(qEnd, maturity);
    dc += daysBetween(qStart, dcEnd, basis, date1904) / nl;

    if (settlement > qStart) {
      const aEnd = Math.min(qEnd, settlement);
      a += daysBetween(qStart, aEnd, basis, date1904) / nl;
    }
    if (settlement < dcEnd) {
      const dscStart = Math.max(qStart, settlement);
      dsc += daysBetween(dscStart, dcEnd, basis, date1904) / nl;
    }
  }

  return { dc, a, dsc };
}

// ===========================================================================
// Main Dispatcher
// ===========================================================================

export function evalBondsFn(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | undefined {
  switch (fnName) {
    // -----------------------------------------------------------------------
    // 1. Treasury Bills & Discounted / Maturity Securities
    // -----------------------------------------------------------------------
    case "TBILLPRICE": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const discount = evalNumArg(ctx, args[2]);
      if (typeof discount !== "number") {
        return discount;
      }
      const dsm = maturity - settlement;
      if (dsm <= 0 || dsm > 365 || discount <= 0) {
        return errVal("#NUM!");
      }
      const pr = 100 * (1 - (discount * dsm) / 360);
      if (pr <= 0) {
        return errVal("#NUM!");
      }
      return numVal(pr);
    }

    case "TBILLYIELD": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const pr = evalNumArg(ctx, args[2]);
      if (typeof pr !== "number") {
        return pr;
      }
      const dsm = maturity - settlement;
      if (dsm <= 0 || dsm > 365 || pr <= 0) {
        return errVal("#NUM!");
      }
      return numVal(((100 - pr) / pr) * (360 / dsm));
    }

    case "TBILLEQ": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const discount = evalNumArg(ctx, args[2]);
      if (typeof discount !== "number") {
        return discount;
      }
      const dsm = maturity - settlement;
      if (dsm <= 0 || dsm > 365 || discount <= 0) {
        return errVal("#NUM!");
      }
      const p = 1 - (discount * dsm) / 360;
      if (p <= 0) {
        return errVal("#NUM!");
      }
      if (dsm <= 182) {
        return numVal((365 * discount) / (360 - discount * dsm));
      }
      const term = dsm / 365;
      const disc = term * term - (2 * term - 1) * (1 - 1 / p);
      if (disc < 0) {
        return errVal("#NUM!");
      }
      return numVal((-2 * term + 2 * Math.sqrt(disc)) / (2 * term - 1));
    }

    case "DISC": {
      if (args.length < 4 || args.length > 5) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const pr = evalNumArg(ctx, args[2]);
      if (typeof pr !== "number") {
        return pr;
      }
      const redemption = evalNumArg(ctx, args[3]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const basis = evalBasisArg(ctx, args[4]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || pr <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const dsm = daysBetween(settlement, maturity, basis, ctx.date1904);
      const b = annualBasis(settlement, maturity, basis, ctx.date1904);
      if (dsm <= 0) {
        return errVal("#NUM!");
      }
      return numVal(((redemption - pr) / redemption) * (b / dsm));
    }

    case "PRICEDISC": {
      if (args.length < 4 || args.length > 5) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const discount = evalNumArg(ctx, args[2]);
      if (typeof discount !== "number") {
        return discount;
      }
      const redemption = evalNumArg(ctx, args[3]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const basis = evalBasisArg(ctx, args[4]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || discount <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const dsm = daysBetween(settlement, maturity, basis, ctx.date1904);
      const b = annualBasis(settlement, maturity, basis, ctx.date1904);
      return numVal(redemption - discount * redemption * (dsm / b));
    }

    case "YIELDDISC": {
      if (args.length < 4 || args.length > 5) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const pr = evalNumArg(ctx, args[2]);
      if (typeof pr !== "number") {
        return pr;
      }
      const redemption = evalNumArg(ctx, args[3]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const basis = evalBasisArg(ctx, args[4]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || pr <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const dsm = daysBetween(settlement, maturity, basis, ctx.date1904);
      const b = annualBasis(settlement, maturity, basis, ctx.date1904);
      if (dsm <= 0) {
        return errVal("#NUM!");
      }
      return numVal(((redemption - pr) / pr) * (b / dsm));
    }

    case "INTRATE": {
      if (args.length < 4 || args.length > 5) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const investment = evalNumArg(ctx, args[2]);
      if (typeof investment !== "number") {
        return investment;
      }
      const redemption = evalNumArg(ctx, args[3]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const basis = evalBasisArg(ctx, args[4]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || investment <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const dsm = daysBetween(settlement, maturity, basis, ctx.date1904);
      const b = annualBasis(settlement, maturity, basis, ctx.date1904);
      if (dsm <= 0) {
        return errVal("#NUM!");
      }
      return numVal(((redemption - investment) / investment) * (b / dsm));
    }

    case "RECEIVED": {
      if (args.length < 4 || args.length > 5) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const investment = evalNumArg(ctx, args[2]);
      if (typeof investment !== "number") {
        return investment;
      }
      const discount = evalNumArg(ctx, args[3]);
      if (typeof discount !== "number") {
        return discount;
      }
      const basis = evalBasisArg(ctx, args[4]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || investment <= 0 || discount <= 0) {
        return errVal("#NUM!");
      }
      const dsm = daysBetween(settlement, maturity, basis, ctx.date1904);
      const b = annualBasis(settlement, maturity, basis, ctx.date1904);
      const denom = 1 - (discount * dsm) / b;
      if (denom <= 0) {
        return errVal("#NUM!");
      }
      return numVal(investment / denom);
    }

    case "PRICEMAT": {
      if (args.length < 5 || args.length > 6) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const issue = evalDateArg(ctx, args[2]);
      if (typeof issue !== "number") {
        return issue;
      }
      const rate = evalNumArg(ctx, args[3]);
      if (typeof rate !== "number") {
        return rate;
      }
      const yld = evalNumArg(ctx, args[4]);
      if (typeof yld !== "number") {
        return yld;
      }
      const basis = evalBasisArg(ctx, args[5]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || issue > settlement || rate < 0 || yld < 0) {
        return errVal("#NUM!");
      }
      const dsmFrac = yearFrac(settlement, maturity, basis, ctx.date1904);
      const dimFrac = yearFrac(issue, maturity, basis, ctx.date1904);
      const aFrac = yearFrac(issue, settlement, basis, ctx.date1904);
      return numVal(
        (100 + dimFrac * rate * 100) / (1 + dsmFrac * yld) - aFrac * rate * 100,
      );
    }

    case "YIELDMAT": {
      if (args.length < 5 || args.length > 6) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const issue = evalDateArg(ctx, args[2]);
      if (typeof issue !== "number") {
        return issue;
      }
      const rate = evalNumArg(ctx, args[3]);
      if (typeof rate !== "number") {
        return rate;
      }
      const pr = evalNumArg(ctx, args[4]);
      if (typeof pr !== "number") {
        return pr;
      }
      const basis = evalBasisArg(ctx, args[5]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (settlement >= maturity || issue > settlement || rate < 0 || pr <= 0) {
        return errVal("#NUM!");
      }
      const dsmFrac = yearFrac(settlement, maturity, basis, ctx.date1904);
      const dimFrac = yearFrac(issue, maturity, basis, ctx.date1904);
      const aFrac = yearFrac(issue, settlement, basis, ctx.date1904);
      if (dsmFrac <= 0) {
        return errVal("#NUM!");
      }
      return numVal(
        ((100 + dimFrac * rate * 100) / (pr + aFrac * rate * 100) - 1) / dsmFrac,
      );
    }

    // -----------------------------------------------------------------------
    // 2. Accrued Interest
    // -----------------------------------------------------------------------
    case "ACCRINTM": {
      if (args.length < 3 || args.length > 5) {
        return errVal("#VALUE!");
      }
      const issue = evalDateArg(ctx, args[0]);
      if (typeof issue !== "number") {
        return issue;
      }
      const settlement = evalDateArg(ctx, args[1]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const rate = evalNumArg(ctx, args[2]);
      if (typeof rate !== "number") {
        return rate;
      }
      const par = evalNumArg(ctx, args[3], 1000);
      if (typeof par !== "number") {
        return par;
      }
      const basis = evalBasisArg(ctx, args[4]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (issue >= settlement || rate <= 0 || par <= 0) {
        return errVal("#NUM!");
      }
      return numVal(par * rate * yearFrac(issue, settlement, basis, ctx.date1904));
    }

    case "ACCRINT": {
      if (args.length < 6 || args.length > 8) {
        return errVal("#VALUE!");
      }
      const issue = evalDateArg(ctx, args[0]);
      if (typeof issue !== "number") {
        return issue;
      }
      const firstInterest = evalDateArg(ctx, args[1]);
      if (typeof firstInterest !== "number") {
        return firstInterest;
      }
      const settlement = evalDateArg(ctx, args[2]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const rate = evalNumArg(ctx, args[3]);
      if (typeof rate !== "number") {
        return rate;
      }
      const par = evalNumArg(ctx, args[4], 1000);
      if (typeof par !== "number") {
        return par;
      }
      const freq = evalFreqArg(ctx, args[5]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[6]);
      if (typeof basis !== "number") {
        return basis;
      }
      let calcMethod = true;
      if (args[7] && !isOmittedEmpty(args[7])) {
        const b = coerceToBool(asScalar(ctx.evalExpr(args[7])));
        if (typeof b !== "boolean") {
          return b;
        }
        calcMethod = b;
      }
      if (issue >= settlement || rate <= 0 || par <= 0) {
        return errVal("#NUM!");
      }

      const start = !calcMethod && settlement > firstInterest ? firstInterest : issue;
      if (basis !== 1) {
        return numVal(par * rate * yearFrac(start, settlement, basis, ctx.date1904));
      }

      // Basis 1 (Actual/Actual): sum A_i / NL_i across quasi-coupon periods anchored at firstInterest
      const monthsPerCoupon = 12 / freq;
      const fiYMD = serialToYMD(firstInterest, ctx.date1904);
      const eom = isEndOfMonth(fiYMD.year, fiYMD.month, fiYMD.day);

      // Find largest step kStart such that firstInterest + kStart * monthsPerCoupon <= start
      let kStart = 0;
      let dStart = firstInterest;
      while (dStart > start) {
        kStart--;
        const nextD = addMonths(
          fiYMD.year,
          fiYMD.month,
          fiYMD.day,
          kStart * monthsPerCoupon,
          eom,
          ctx.date1904,
        );
        if (typeof nextD !== "number") {
          return nextD;
        }
        dStart = nextD;
      }
      while (true) {
        const nextD = addMonths(
          fiYMD.year,
          fiYMD.month,
          fiYMD.day,
          (kStart + 1) * monthsPerCoupon,
          eom,
          ctx.date1904,
        );
        if (typeof nextD !== "number") {
          return nextD;
        }
        if (nextD > start) {
          break;
        }
        dStart = nextD;
        kStart++;
      }

      let sumFrac = 0;
      let qStart = dStart;
      for (let k = kStart; ; k++) {
        const qEnd = addMonths(
          fiYMD.year,
          fiYMD.month,
          fiYMD.day,
          (k + 1) * monthsPerCoupon,
          eom,
          ctx.date1904,
        );
        if (typeof qEnd !== "number") {
          return qEnd;
        }
        const segStart = Math.max(qStart, start);
        const segEnd = Math.min(qEnd, settlement);
        if (segEnd > segStart) {
          sumFrac += (segEnd - segStart) / (qEnd - qStart);
        }
        if (qEnd >= settlement) {
          break;
        }
        qStart = qEnd;
      }
      return numVal(par * (rate / freq) * sumFrac);
    }

    // -----------------------------------------------------------------------
    // 3. Fractional Dollars, Rates & Schedules
    // -----------------------------------------------------------------------
    case "DOLLARDE": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const dollar = evalNumArg(ctx, args[0]);
      if (typeof dollar !== "number") {
        return dollar;
      }
      const fracRaw = evalNumArg(ctx, args[1]);
      if (typeof fracRaw !== "number") {
        return fracRaw;
      }
      if (fracRaw < 0) {
        return errVal("#NUM!");
      }
      const frac = Math.trunc(fracRaw);
      if (frac === 0) {
        return errVal("#DIV/0!");
      }
      const sign = dollar < 0 ? -1 : 1;
      const absVal = Math.abs(dollar);
      const intPart = Math.trunc(absVal);
      const decPart = absVal - intPart;
      const power = 10 ** Math.ceil(Math.log10(frac));
      return numVal(sign * (intPart + (decPart * power) / frac));
    }

    case "DOLLARFR": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const dollar = evalNumArg(ctx, args[0]);
      if (typeof dollar !== "number") {
        return dollar;
      }
      const fracRaw = evalNumArg(ctx, args[1]);
      if (typeof fracRaw !== "number") {
        return fracRaw;
      }
      if (fracRaw < 0) {
        return errVal("#NUM!");
      }
      const frac = Math.trunc(fracRaw);
      if (frac === 0) {
        return errVal("#DIV/0!");
      }
      const sign = dollar < 0 ? -1 : 1;
      const absVal = Math.abs(dollar);
      const intPart = Math.trunc(absVal);
      const decPart = absVal - intPart;
      const power = 10 ** Math.ceil(Math.log10(frac));
      return numVal(sign * (intPart + (decPart * frac) / power));
    }

    case "FVSCHEDULE": {
      if (args.length !== 2) {
        return errVal("#VALUE!");
      }
      const principal = evalNumArg(ctx, args[0]);
      if (typeof principal !== "number") {
        return principal;
      }
      let result = principal;
      const err = forEachArgScalar(ctx, args[1]!, (v, fromRange) => {
        if (v.kind === "empty") {
          return;
        }
        if (v.kind === "number") {
          result *= 1 + v.value;
          return;
        }
        if (!fromRange) {
          const n = coerceToNumber(v);
          if (typeof n !== "number") {
            return n;
          }
          result *= 1 + n;
          return;
        }
        return errVal("#VALUE!");
      });
      if (err) {
        return err;
      }
      return numVal(result);
    }

    case "ISPMT": {
      if (args.length !== 4) {
        return errVal("#VALUE!");
      }
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {
        return rate;
      }
      const per = evalNumArg(ctx, args[1]);
      if (typeof per !== "number") {
        return per;
      }
      const nper = evalNumArg(ctx, args[2]);
      if (typeof nper !== "number") {
        return nper;
      }
      const pv = evalNumArg(ctx, args[3]);
      if (typeof pv !== "number") {
        return pv;
      }
      if (nper === 0) {
        return errVal("#DIV/0!");
      }
      return numVal(pv * rate * (per / nper - 1));
    }

    case "PDURATION": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {
        return rate;
      }
      const pv = evalNumArg(ctx, args[1]);
      if (typeof pv !== "number") {
        return pv;
      }
      const fv = evalNumArg(ctx, args[2]);
      if (typeof fv !== "number") {
        return fv;
      }
      if (rate <= 0 || pv <= 0 || fv <= 0) {
        return errVal("#NUM!");
      }
      return numVal((Math.log(fv) - Math.log(pv)) / Math.log(1 + rate));
    }

    case "RRI": {
      if (args.length !== 3) {
        return errVal("#VALUE!");
      }
      const nper = evalNumArg(ctx, args[0]);
      if (typeof nper !== "number") {
        return nper;
      }
      const pv = evalNumArg(ctx, args[1]);
      if (typeof pv !== "number") {
        return pv;
      }
      const fv = evalNumArg(ctx, args[2]);
      if (typeof fv !== "number") {
        return fv;
      }
      if (nper <= 0 || pv === 0 || (pv < 0 && fv > 0) || (pv > 0 && fv < 0)) {
        return errVal("#NUM!");
      }
      if (fv === 0) {
        return numVal(-1);
      }
      return numVal((fv / pv) ** (1 / nper) - 1);
    }

    // -----------------------------------------------------------------------
    // 4. Variable & French Depreciation
    // -----------------------------------------------------------------------
    case "VDB": {
      if (args.length < 5 || args.length > 7) {
        return errVal("#VALUE!");
      }
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {
        return cost;
      }
      const salvage = evalNumArg(ctx, args[1]);
      if (typeof salvage !== "number") {
        return salvage;
      }
      const life = evalNumArg(ctx, args[2]);
      if (typeof life !== "number") {
        return life;
      }
      const startPeriod = evalNumArg(ctx, args[3]);
      if (typeof startPeriod !== "number") {
        return startPeriod;
      }
      const endPeriod = evalNumArg(ctx, args[4]);
      if (typeof endPeriod !== "number") {
        return endPeriod;
      }
      const factor = evalNumArg(ctx, args[5], 2);
      if (typeof factor !== "number") {
        return factor;
      }
      let noSwitch = false;
      if (args[6] && !isOmittedEmpty(args[6])) {
        const b = coerceToBool(asScalar(ctx.evalExpr(args[6])));
        if (typeof b !== "boolean") {
          return b;
        }
        noSwitch = b;
      }
      if (
        cost < 0 ||
        salvage < 0 ||
        life <= 0 ||
        startPeriod < 0 ||
        endPeriod < startPeriod ||
        endPeriod > life ||
        factor <= 0
      ) {
        return errVal("#NUM!");
      }
      if (cost === 0 || salvage >= cost || startPeriod === endPeriod) {
        return numVal(0);
      }

      const intEnd = Math.ceil(endPeriod);
      const ddbRate = Math.min(factor / life, 1);
      let bookValue = cost;
      let totalDepr = 0;
      let switched = false;
      let slDepr = 0;

      for (let p = 0; p < intEnd; p++) {
        const rem = bookValue - salvage;
        let periodDepr = 0;
        if (rem > 0) {
          const ddb = Math.min(bookValue * ddbRate, rem);
          if (!noSwitch) {
            const sl = rem / (life - p);
            if (switched || sl >= ddb) {
              if (!switched) {
                switched = true;
                slDepr = sl;
              }
              periodDepr = Math.min(slDepr, rem);
            } else {
              periodDepr = ddb;
            }
          } else {
            periodDepr = ddb;
          }
        }
        const overlapStart = Math.max(p, startPeriod);
        const overlapEnd = Math.min(p + 1, endPeriod);
        if (overlapEnd > overlapStart) {
          totalDepr += periodDepr * (overlapEnd - overlapStart);
        }
        bookValue -= periodDepr;
      }
      return numVal(totalDepr);
    }

    case "AMORLINC": {
      if (args.length < 6 || args.length > 7) {
        return errVal("#VALUE!");
      }
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {
        return cost;
      }
      const datePurchased = evalDateArg(ctx, args[1]);
      if (typeof datePurchased !== "number") {
        return datePurchased;
      }
      const firstPeriod = evalDateArg(ctx, args[2]);
      if (typeof firstPeriod !== "number") {
        return firstPeriod;
      }
      const salvage = evalNumArg(ctx, args[3]);
      if (typeof salvage !== "number") {
        return salvage;
      }
      const periodRaw = evalNumArg(ctx, args[4]);
      if (typeof periodRaw !== "number") {
        return periodRaw;
      }
      const rate = evalNumArg(ctx, args[5]);
      if (typeof rate !== "number") {
        return rate;
      }
      const basis = evalBasisArg(ctx, args[6]);
      if (typeof basis !== "number") {
        return basis;
      }
      const period = Math.trunc(periodRaw);
      if (
        cost <= 0 ||
        salvage < 0 ||
        salvage > cost ||
        period < 0 ||
        rate <= 0 ||
        datePurchased > firstPeriod ||
        basis === 2
      ) {
        return errVal("#NUM!");
      }
      const costDelta = cost - salvage;
      if (costDelta === 0) {
        return numVal(0);
      }
      const oneRate = cost * rate;
      const zeroRate = yearFrac(datePurchased, firstPeriod, basis, ctx.date1904) * rate * cost;
      if (period === 0) {
        return numVal(Math.min(zeroRate, costDelta));
      }
      const fullPeriods = Math.trunc((costDelta - zeroRate) / oneRate);
      if (period <= fullPeriods) {
        return numVal(oneRate);
      }
      if (period === fullPeriods + 1) {
        return numVal(Math.max(0, costDelta - zeroRate - fullPeriods * oneRate));
      }
      return numVal(0);
    }

    case "AMORDEGRC": {
      if (args.length < 6 || args.length > 7) {
        return errVal("#VALUE!");
      }
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {
        return cost;
      }
      const datePurchased = evalDateArg(ctx, args[1]);
      if (typeof datePurchased !== "number") {
        return datePurchased;
      }
      const firstPeriod = evalDateArg(ctx, args[2]);
      if (typeof firstPeriod !== "number") {
        return firstPeriod;
      }
      const salvage = evalNumArg(ctx, args[3]);
      if (typeof salvage !== "number") {
        return salvage;
      }
      const periodRaw = evalNumArg(ctx, args[4]);
      if (typeof periodRaw !== "number") {
        return periodRaw;
      }
      const rate = evalNumArg(ctx, args[5]);
      if (typeof rate !== "number") {
        return rate;
      }
      const basis = evalBasisArg(ctx, args[6]);
      if (typeof basis !== "number") {
        return basis;
      }
      const period = Math.trunc(periodRaw);
      if (
        cost <= 0 ||
        salvage < 0 ||
        salvage > cost ||
        period < 0 ||
        rate <= 0 ||
        datePurchased > firstPeriod ||
        basis === 2
      ) {
        return errVal("#NUM!");
      }

      const usePer = 1 / rate;
      let coeff: number;
      if (usePer > 6) {
        coeff = 2.5;
      } else if (usePer >= 5) {
        coeff = 2.0;
      } else if (usePer >= 3) {
        coeff = 1.5;
      } else {
        coeff = 1.0;
      }

      const effRate = rate * coeff;
      let depr = Math.round(
        yearFrac(datePurchased, firstPeriod, basis, ctx.date1904) * effRate * cost,
      );
      if (depr > cost - salvage) {
        depr = Math.round(cost - salvage);
      }
      if (period === 0) {
        return numVal(depr);
      }

      let rest = cost - depr;
      const totalPeriods = Math.trunc(usePer);
      for (let p = 1; p <= period; p++) {
        const remPeriods = totalPeriods - p;
        if (remPeriods === 1) {
          depr = Math.round(rest * 0.5);
        } else if (remPeriods === 0) {
          depr = Math.round(rest);
        } else if (remPeriods < 0) {
          depr = 0;
        } else {
          depr = Math.round(effRate * rest);
        }
        if (rest - depr < salvage) {
          depr = Math.max(0, Math.round(rest - salvage));
        }
        rest -= depr;
      }
      return numVal(depr);
    }

    // -----------------------------------------------------------------------
    // 5. Coupon Dates & Counts
    // -----------------------------------------------------------------------
    case "COUPDAYBS":
    case "COUPDAYS":
    case "COUPDAYSNC":
    case "COUPNCD":
    case "COUPNUM":
    case "COUPPCD": {
      if (args.length < 3 || args.length > 4) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const freq = evalFreqArg(ctx, args[2]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[3]);
      if (typeof basis !== "number") {
        return basis;
      }
      const sched = computeCouponSchedule(settlement, maturity, freq, basis, ctx.date1904);
      if ("kind" in sched) {
        return sched;
      }
      switch (fnName) {
        case "COUPDAYBS":
          return numVal(sched.dayBS);
        case "COUPDAYS":
          return numVal(sched.days);
        case "COUPDAYSNC":
          return numVal(sched.daysNC);
        case "COUPNCD":
          return numVal(sched.ncd);
        case "COUPNUM":
          return numVal(sched.num);
        case "COUPPCD":
          return numVal(sched.pcd);
      }
      return undefined;
    }

    // -----------------------------------------------------------------------
    // 6. Bonds, Duration & Odd-Period Bonds
    // -----------------------------------------------------------------------
    case "PRICE": {
      if (args.length < 6 || args.length > 7) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const rate = evalNumArg(ctx, args[2]);
      if (typeof rate !== "number") {
        return rate;
      }
      const yld = evalNumArg(ctx, args[3]);
      if (typeof yld !== "number") {
        return yld;
      }
      const redemption = evalNumArg(ctx, args[4]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const freq = evalFreqArg(ctx, args[5]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[6]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (rate < 0 || yld < 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const sched = computeCouponSchedule(settlement, maturity, freq, basis, ctx.date1904);
      if ("kind" in sched) {
        return sched;
      }
      return numVal(calcRegularBondPrice(rate, yld, redemption, freq, sched));
    }

    case "YIELD": {
      if (args.length < 6 || args.length > 7) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const rate = evalNumArg(ctx, args[2]);
      if (typeof rate !== "number") {
        return rate;
      }
      const pr = evalNumArg(ctx, args[3]);
      if (typeof pr !== "number") {
        return pr;
      }
      const redemption = evalNumArg(ctx, args[4]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const freq = evalFreqArg(ctx, args[5]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[6]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (rate < 0 || pr <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const sched = computeCouponSchedule(settlement, maturity, freq, basis, ctx.date1904);
      if ("kind" in sched) {
        return sched;
      }
      if (sched.num === 1) {
        const coupon = (100 * rate) / freq;
        const dirtyPrice = pr + coupon * (sched.dayBS / sched.days);
        const matVal = redemption + coupon;
        return numVal(((matVal - dirtyPrice) / dirtyPrice) * freq * (sched.days / sched.daysNC));
      }
      const solved = solveBondYield(
        (y) => calcRegularBondPrice(rate, y, redemption, freq, sched),
        (y) => calcRegularBondPriceDeriv(rate, y, redemption, freq, sched),
        pr,
        freq,
        rate > 0 ? rate : 0.05,
      );
      if (typeof solved !== "number") {
        return solved;
      }
      return numVal(solved);
    }

    case "DURATION":
    case "MDURATION": {
      if (args.length < 5 || args.length > 6) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const couponRate = evalNumArg(ctx, args[2]);
      if (typeof couponRate !== "number") {
        return couponRate;
      }
      const yld = evalNumArg(ctx, args[3]);
      if (typeof yld !== "number") {
        return yld;
      }
      const freq = evalFreqArg(ctx, args[4]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[5]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (couponRate < 0 || yld < 0) {
        return errVal("#NUM!");
      }
      const sched = computeCouponSchedule(settlement, maturity, freq, basis, ctx.date1904);
      if ("kind" in sched) {
        return sched;
      }

      const dscE = sched.daysNC / sched.days;
      const coupon = (100 * couponRate) / freq;
      const factor = 1 + yld / freq;
      const invFactor = 1 / factor;
      let disc = factor ** -dscE;
      let pvSum = 0;
      let weightedSum = 0;
      for (let k = 1; k <= sched.num; k++) {
        const t = k - 1 + dscE;
        const cf = k === sched.num ? 100 + coupon : coupon;
        const pv = cf * disc;
        pvSum += pv;
        weightedSum += t * pv;
        disc *= invFactor;
      }
      const macDuration = weightedSum / pvSum / freq;
      return numVal(fnName === "MDURATION" ? macDuration / factor : macDuration);
    }

    case "ODDFPRICE": {
      if (args.length < 8 || args.length > 9) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const issue = evalDateArg(ctx, args[2]);
      if (typeof issue !== "number") {
        return issue;
      }
      const firstCoupon = evalDateArg(ctx, args[3]);
      if (typeof firstCoupon !== "number") {
        return firstCoupon;
      }
      const rate = evalNumArg(ctx, args[4]);
      if (typeof rate !== "number") {
        return rate;
      }
      const yld = evalNumArg(ctx, args[5]);
      if (typeof yld !== "number") {
        return yld;
      }
      const redemption = evalNumArg(ctx, args[6]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const freq = evalFreqArg(ctx, args[7]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[8]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (rate < 0 || yld < 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const oddCtx = computeOddFirstContext(
        settlement,
        maturity,
        issue,
        firstCoupon,
        freq,
        basis,
        ctx.date1904,
      );
      if ("kind" in oddCtx) {
        return oddCtx;
      }
      return numVal(calcOddFirstPrice(oddCtx, rate, yld, redemption, freq));
    }

    case "ODDFYIELD": {
      if (args.length < 8 || args.length > 9) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const issue = evalDateArg(ctx, args[2]);
      if (typeof issue !== "number") {
        return issue;
      }
      const firstCoupon = evalDateArg(ctx, args[3]);
      if (typeof firstCoupon !== "number") {
        return firstCoupon;
      }
      const rate = evalNumArg(ctx, args[4]);
      if (typeof rate !== "number") {
        return rate;
      }
      const pr = evalNumArg(ctx, args[5]);
      if (typeof pr !== "number") {
        return pr;
      }
      const redemption = evalNumArg(ctx, args[6]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const freq = evalFreqArg(ctx, args[7]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[8]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (rate < 0 || pr <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const oddCtx = computeOddFirstContext(
        settlement,
        maturity,
        issue,
        firstCoupon,
        freq,
        basis,
        ctx.date1904,
      );
      if ("kind" in oddCtx) {
        return oddCtx;
      }
      const solved = solveBondYield(
        (y) => calcOddFirstPrice(oddCtx, rate, y, redemption, freq),
        (y) => calcOddFirstPriceDeriv(oddCtx, rate, y, redemption, freq),
        pr,
        freq,
        rate > 0 ? rate : 0.05,
      );
      if (typeof solved !== "number") {
        return solved;
      }
      return numVal(solved);
    }

    case "ODDLPRICE": {
      if (args.length < 7 || args.length > 8) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const lastInterest = evalDateArg(ctx, args[2]);
      if (typeof lastInterest !== "number") {
        return lastInterest;
      }
      const rate = evalNumArg(ctx, args[3]);
      if (typeof rate !== "number") {
        return rate;
      }
      const yld = evalNumArg(ctx, args[4]);
      if (typeof yld !== "number") {
        return yld;
      }
      const redemption = evalNumArg(ctx, args[5]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const freq = evalFreqArg(ctx, args[6]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[7]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (rate < 0 || yld < 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const oddCtx = computeOddLastContext(
        settlement,
        maturity,
        lastInterest,
        freq,
        basis,
        ctx.date1904,
      );
      if ("kind" in oddCtx) {
        return oddCtx;
      }
      const coupon = (100 * rate) / freq;
      const denom = 1 + (yld / freq) * oddCtx.dsc;
      if (denom <= 0) {
        return errVal("#NUM!");
      }
      return numVal((redemption + coupon * oddCtx.dc) / denom - coupon * oddCtx.a);
    }

    case "ODDLYIELD": {
      if (args.length < 7 || args.length > 8) {
        return errVal("#VALUE!");
      }
      const settlement = evalDateArg(ctx, args[0]);
      if (typeof settlement !== "number") {
        return settlement;
      }
      const maturity = evalDateArg(ctx, args[1]);
      if (typeof maturity !== "number") {
        return maturity;
      }
      const lastInterest = evalDateArg(ctx, args[2]);
      if (typeof lastInterest !== "number") {
        return lastInterest;
      }
      const rate = evalNumArg(ctx, args[3]);
      if (typeof rate !== "number") {
        return rate;
      }
      const pr = evalNumArg(ctx, args[4]);
      if (typeof pr !== "number") {
        return pr;
      }
      const redemption = evalNumArg(ctx, args[5]);
      if (typeof redemption !== "number") {
        return redemption;
      }
      const freq = evalFreqArg(ctx, args[6]);
      if (typeof freq !== "number") {
        return freq;
      }
      const basis = evalBasisArg(ctx, args[7]);
      if (typeof basis !== "number") {
        return basis;
      }
      if (rate < 0 || pr <= 0 || redemption <= 0) {
        return errVal("#NUM!");
      }
      const oddCtx = computeOddLastContext(
        settlement,
        maturity,
        lastInterest,
        freq,
        basis,
        ctx.date1904,
      );
      if ("kind" in oddCtx) {
        return oddCtx;
      }
      if (oddCtx.dsc <= 0) {
        return errVal("#NUM!");
      }
      const coupon = (100 * rate) / freq;
      const dirtyPrice = pr + coupon * oddCtx.a;
      const matVal = redemption + coupon * oddCtx.dc;
      return numVal(((matVal - dirtyPrice) / dirtyPrice) * (freq / oddCtx.dsc));
    }

    default:
      return undefined;
  }
}
