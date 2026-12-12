import {
  asScalar,
  coerceToNumber,
  evalNumArg,
  forEachArgScalar,
} from "./functions";
import type { EvalContext } from "./functions";
import { errVal, numVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaValue } from "./types";

function calcPMT(rate: number, nper: number, pv: number, fv: number, type: number): number {
  if (rate === 0) {
    return -(pv + fv) / nper;
  }
  const pvif = (1 + rate) ** nper;
  let pmt = (rate / (pvif - 1)) * -(pv * pvif + fv);
  if (type !== 0) {
    pmt /= 1 + rate;
  }
  return pmt;
}

function calcFV(rate: number, nper: number, pmt: number, pv: number, type: number): number {
  if (rate === 0) {
    return -(pv + pmt * nper);
  }
  const factor = (1 + rate) ** nper;
  return -(pv * factor + pmt * (1 + rate * type) * ((factor - 1) / rate));
}

function calcIPMT(
  rate: number,
  per: number,
  nper: number,
  pv: number,
  fv: number,
  type: number,
): number {
  if (type !== 0 && per === 1) {
    return 0;
  }
  if (rate === 0) {
    return 0;
  }
  const pmt = calcPMT(rate, nper, pv, fv, type);
  if (type !== 0) {
    return (calcFV(rate, per - 1, pmt, pv, 1) / (1 + rate)) * rate;
  }
  return calcFV(rate, per - 1, pmt, pv, 0) * rate;
}

function collectNumericSeries(ctx: EvalContext, ast: FormulaAST): Array<number> | ErrorVal {
  const out: Array<number> = [];
  const err = forEachArgScalar(ctx, ast, (v, fromRange) => {
    if (v.kind === "empty" && fromRange) {return;}
    if (v.kind === "number") {
      out.push(v.value);
    } else if (!fromRange) {
      const n = coerceToNumber(v);
      if (typeof n !== "number") {return n;}
      out.push(n);
    }
  });
  return err ?? out;
}

function xnpvEval(rate: number, values: ReadonlyArray<number>, exps: ReadonlyArray<number>): number {
  const base = 1 + rate;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]! / base ** exps[i]!;
  }
  return sum;
}

function xnpvDeriv(rate: number, values: ReadonlyArray<number>, exps: ReadonlyArray<number>): number {
  const base = 1 + rate;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const e = exps[i]!;
    if (e !== 0) {
      sum -= (e * values[i]!) / base ** (e + 1);
    }
  }
  return sum;
}

function solveXIRR(values: ReadonlyArray<number>, exps: ReadonlyArray<number>, guess: number): number | null {
  // 1. Try Newton-Raphson from initial guess
  let r = guess > -1 ? guess : 0.1;
  for (let iter = 0; iter < 100; iter++) {
    const f = xnpvEval(r, values, exps);
    if (Math.abs(f) < 1e-10) {return r;}
    const df = xnpvDeriv(r, values, exps);
    if (!Number.isFinite(df) || Math.abs(df) < 1e-15) {break;}
    let next = r - f / df;
    if (next <= -1) {
      next = (r - 1) / 2;
    }
    if (!Number.isFinite(next)) {break;}
    if (Math.abs(next - r) < 1e-10 && Math.abs(xnpvEval(next, values, exps)) < 1e-7) {
      return next;
    }
    r = next;
  }

  // 2. Fallback: scan brackets over (-1, +inf) and refine via bisection + Newton
  const probes = [
    -0.999999, -0.999, -0.99, -0.95, -0.9, -0.8, -0.6, -0.4, -0.2, -0.05,
    0, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 500, 2000, 10_000,
  ];
  let prevX = probes[0]!;
  let prevF = xnpvEval(prevX, values, exps);
  for (let i = 1; i < probes.length; i++) {
    const curX = probes[i]!;
    const curF = xnpvEval(curX, values, exps);
    if (Math.abs(curF) < 1e-10) {return curX;}
    if (Number.isFinite(prevF) && Number.isFinite(curF) && prevF * curF < 0) {
      let lo = prevX;
      let hi = curX;
      let fLo = prevF;
      for (let step = 0; step < 120; step++) {
        const mid = (lo + hi) / 2;
        const fMid = xnpvEval(mid, values, exps);
        if (Math.abs(fMid) < 1e-11 || Math.abs(hi - lo) < 1e-12) {
          return mid;
        }
        if (fLo * fMid <= 0) {
          hi = mid;
        } else {
          lo = mid;
          fLo = fMid;
        }
      }
      return (lo + hi) / 2;
    }
    prevX = curX;
    prevF = curF;
  }
  return null;
}

export function evalFinanceFunction(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | null {
  switch (fnName) {
    case "XNPV": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      if (rate <= -1) {return errVal("#NUM!");}
      const values = collectNumericSeries(ctx, args[1]!);
      if (!Array.isArray(values)) {return values;}
      const dates = collectNumericSeries(ctx, args[2]!);
      if (!Array.isArray(dates)) {return dates;}
      if (values.length === 0 || values.length !== dates.length) {return errVal("#NUM!");}
      const d0 = Math.floor(dates[0]!);
      if (rate === 0) {
        let sum = 0;
        for (let i = 0; i < values.length; i++) {
          if (Math.floor(dates[i]!) < d0) {return errVal("#NUM!");}
          sum += values[i]!;
        }
        return numVal(sum);
      }
      let npv = 0;
      const base = 1 + rate;
      for (let i = 0; i < values.length; i++) {
        const di = Math.floor(dates[i]!);
        if (di < d0) {return errVal("#NUM!");}
        npv += values[i]! / base ** ((di - d0) / 365);
      }
      return Number.isFinite(npv) ? numVal(npv) : errVal("#NUM!");
    }

    case "XIRR": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const values = collectNumericSeries(ctx, args[0]!);
      if (!Array.isArray(values)) {return values;}
      const dates = collectNumericSeries(ctx, args[1]!);
      if (!Array.isArray(dates)) {return dates;}
      const guess = evalNumArg(ctx, args[2], 0.1);
      if (typeof guess !== "number") {return guess;}
      if (values.length < 2 || values.length !== dates.length) {return errVal("#NUM!");}
      let hasPos = false;
      let hasNeg = false;
      for (const v of values) {
        if (v > 0) {hasPos = true;}
        if (v < 0) {hasNeg = true;}
      }
      if (!hasPos || !hasNeg) {return errVal("#NUM!");}
      const d0 = Math.floor(dates[0]!);
      const exps = new Array<number>(dates.length);
      for (let i = 0; i < dates.length; i++) {
        const di = Math.floor(dates[i]!);
        if (di < d0) {return errVal("#NUM!");}
        exps[i] = (di - d0) / 365;
      }
      const root = solveXIRR(values, exps, guess);
      return root !== null && Number.isFinite(root) ? numVal(root) : errVal("#NUM!");
    }

    case "MIRR": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const values = collectNumericSeries(ctx, args[0]!);
      if (!Array.isArray(values)) {return values;}
      const finRate = evalNumArg(ctx, args[1]);
      if (typeof finRate !== "number") {return finRate;}
      const reinvRate = evalNumArg(ctx, args[2]);
      if (typeof reinvRate !== "number") {return reinvRate;}
      const n = values.length;
      if (n < 2 || finRate === -1 || reinvRate === -1) {return errVal("#DIV/0!");}
      let fvPos = 0;
      let pvNeg = 0;
      let hasPos = false;
      let hasNeg = false;
      for (let i = 0; i < n; i++) {
        const v = values[i]!;
        if (v > 0) {
          hasPos = true;
          fvPos += v * (1 + reinvRate) ** (n - 1 - i);
        } else if (v < 0) {
          hasNeg = true;
          pvNeg += v / (1 + finRate) ** i;
        }
      }
      if (!hasPos || !hasNeg || pvNeg === 0 || fvPos === 0) {return errVal("#DIV/0!");}
      const ratio = fvPos / -pvNeg;
      if (ratio < 0) {return errVal("#NUM!");}
      const res = ratio ** (1 / (n - 1)) - 1;
      return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
    }

    case "IPMT":
    case "PPMT": {
      if (args.length < 4 || args.length > 6) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      const per = evalNumArg(ctx, args[1]);
      if (typeof per !== "number") {return per;}
      const nper = evalNumArg(ctx, args[2]);
      if (typeof nper !== "number") {return nper;}
      const pv = evalNumArg(ctx, args[3]);
      if (typeof pv !== "number") {return pv;}
      const fv = evalNumArg(ctx, args[4], 0);
      if (typeof fv !== "number") {return fv;}
      const typeRaw = evalNumArg(ctx, args[5], 0);
      if (typeof typeRaw !== "number") {return typeRaw;}
      const type = typeRaw !== 0 ? 1 : 0;
      if (nper <= 0 || per < 1 || per > nper) {return errVal("#NUM!");}
      const ipmt = calcIPMT(rate, per, nper, pv, fv, type);
      if (fnName === "IPMT") {
        return Number.isFinite(ipmt) ? numVal(ipmt) : errVal("#NUM!");
      }
      const pmt = calcPMT(rate, nper, pv, fv, type);
      const ppmt = pmt - ipmt;
      return Number.isFinite(ppmt) ? numVal(ppmt) : errVal("#NUM!");
    }

    case "CUMIPMT":
    case "CUMPRINC": {
      if (args.length !== 6) {return errVal("#VALUE!");}
      const rate = evalNumArg(ctx, args[0]);
      if (typeof rate !== "number") {return rate;}
      const nper = evalNumArg(ctx, args[1]);
      if (typeof nper !== "number") {return nper;}
      const pv = evalNumArg(ctx, args[2]);
      if (typeof pv !== "number") {return pv;}
      const startRaw = evalNumArg(ctx, args[3]);
      if (typeof startRaw !== "number") {return startRaw;}
      const endRaw = evalNumArg(ctx, args[4]);
      if (typeof endRaw !== "number") {return endRaw;}
      const typeRaw = evalNumArg(ctx, args[5]);
      if (typeof typeRaw !== "number") {return typeRaw;}
      const start = Math.trunc(startRaw);
      const end = Math.trunc(endRaw);
      if (
        rate <= 0 ||
        nper <= 0 ||
        pv <= 0 ||
        start < 1 ||
        end < 1 ||
        start > end ||
        end > nper ||
        (typeRaw !== 0 && typeRaw !== 1)
      ) {
        return errVal("#NUM!");
      }
      const pmt = calcPMT(rate, nper, pv, 0, typeRaw);
      let total = 0;
      for (let p = start; p <= end; p++) {
        const ipmt = calcIPMT(rate, p, nper, pv, 0, typeRaw);
        total += fnName === "CUMIPMT" ? ipmt : pmt - ipmt;
      }
      return Number.isFinite(total) ? numVal(total) : errVal("#NUM!");
    }

    case "SLN": {
      if (args.length !== 3) {return errVal("#VALUE!");}
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {return cost;}
      const salvage = evalNumArg(ctx, args[1]);
      if (typeof salvage !== "number") {return salvage;}
      const life = evalNumArg(ctx, args[2]);
      if (typeof life !== "number") {return life;}
      if (life === 0) {return errVal("#DIV/0!");}
      return numVal((cost - salvage) / life);
    }

    case "SYD": {
      if (args.length !== 4) {return errVal("#VALUE!");}
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {return cost;}
      const salvage = evalNumArg(ctx, args[1]);
      if (typeof salvage !== "number") {return salvage;}
      const life = evalNumArg(ctx, args[2]);
      if (typeof life !== "number") {return life;}
      const per = evalNumArg(ctx, args[3]);
      if (typeof per !== "number") {return per;}
      if (life <= 0 || per <= 0 || per > life) {return errVal("#NUM!");}
      return numVal(((cost - salvage) * (life - per + 1) * 2) / (life * (life + 1)));
    }

    case "DB": {
      if (args.length < 4 || args.length > 5) {return errVal("#VALUE!");}
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {return cost;}
      const salvage = evalNumArg(ctx, args[1]);
      if (typeof salvage !== "number") {return salvage;}
      const life = evalNumArg(ctx, args[2]);
      if (typeof life !== "number") {return life;}
      const periodRaw = evalNumArg(ctx, args[3]);
      if (typeof periodRaw !== "number") {return periodRaw;}
      const monthRaw = evalNumArg(ctx, args[4], 12);
      if (typeof monthRaw !== "number") {return monthRaw;}
      const period = Math.trunc(periodRaw);
      const month = Math.trunc(monthRaw);
      if (
        cost < 0 ||
        salvage < 0 ||
        life <= 0 ||
        period <= 0 ||
        month < 1 ||
        month > 12 ||
        (month === 12 ? period > life : period > life + 1)
      ) {
        return errVal("#NUM!");
      }
      if (cost === 0) {return numVal(0);}
      const rate = Math.round((1 - (salvage / cost) ** (1 / life)) * 1000) / 1000;
      const firstDep = (cost * rate * month) / 12;
      if (period === 1) {return numVal(firstDep);}
      let totalDep = firstDep;
      const maxRegular = Math.min(period, Math.trunc(life));
      for (let p = 2; p <= maxRegular; p++) {
        const dep = (cost - totalDep) * rate;
        totalDep += dep;
        if (p === period) {return numVal(dep);}
      }
      // Final partial year (period === life + 1 with month < 12)
      return numVal(((cost - totalDep) * rate * (12 - month)) / 12);
    }

    case "DDB": {
      if (args.length < 4 || args.length > 5) {return errVal("#VALUE!");}
      const cost = evalNumArg(ctx, args[0]);
      if (typeof cost !== "number") {return cost;}
      const salvage = evalNumArg(ctx, args[1]);
      if (typeof salvage !== "number") {return salvage;}
      const life = evalNumArg(ctx, args[2]);
      if (typeof life !== "number") {return life;}
      const period = evalNumArg(ctx, args[3]);
      if (typeof period !== "number") {return period;}
      const factor = evalNumArg(ctx, args[4], 2);
      if (typeof factor !== "number") {return factor;}
      if (cost < 0 || salvage < 0 || life <= 0 || period <= 0 || factor <= 0 || period > life) {
        return errVal("#NUM!");
      }
      let book = cost;
      let dep = 0;
      const rate = Math.min(factor / life, 1);
      const fullPeriods = Math.floor(period);
      for (let p = 1; p <= fullPeriods; p++) {
        dep = Math.min(book * rate, Math.max(0, book - salvage));
        book -= dep;
      }
      const frac = period - fullPeriods;
      if (frac > 0) {
        const nextDep = Math.min(book * rate, Math.max(0, book - salvage));
        dep = nextDep * frac;
      }
      return numVal(dep);
    }

    case "EFFECT": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const nominal = evalNumArg(ctx, args[0]);
      if (typeof nominal !== "number") {return nominal;}
      const nperyRaw = evalNumArg(ctx, args[1]);
      if (typeof nperyRaw !== "number") {return nperyRaw;}
      const npery = Math.trunc(nperyRaw);
      if (nominal <= 0 || npery < 1) {return errVal("#NUM!");}
      return numVal((1 + nominal / npery) ** npery - 1);
    }

    case "NOMINAL": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const effect = evalNumArg(ctx, args[0]);
      if (typeof effect !== "number") {return effect;}
      const nperyRaw = evalNumArg(ctx, args[1]);
      if (typeof nperyRaw !== "number") {return nperyRaw;}
      const npery = Math.trunc(nperyRaw);
      if (effect <= 0 || npery < 1) {return errVal("#NUM!");}
      return numVal(npery * ((1 + effect) ** (1 / npery) - 1));
    }

    default:
      return null;
  }
}

export { asScalar };
