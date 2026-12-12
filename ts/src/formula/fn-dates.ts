import {
  asScalar,
  coerceToBool,
  coerceToNumber,
  collectHolidaySet,
  evalNumArg,
  evalStrArg,
  isOmittedEmpty,
  serialToYMD,
  ymdToSerial,
} from "./functions";
import type { EvalContext } from "./functions";
import { errVal, numVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaValue } from "./types";

const MS_PER_DAY = 86_400_000;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isLastDayOfFeb(year: number, month: number, day: number): boolean {
  return month === 2 && day === (isLeapYear(year) ? 29 : 28);
}

function isoWeekNum(serial: number, date1904: boolean): number {
  const { year, month, day } = serialToYMD(Math.floor(serial), date1904);
  const dt = new Date(Date.UTC(year, month - 1, day));
  const mon0 = (dt.getUTCDay() + 6) % 7;
  const thu = new Date(Date.UTC(year, month - 1, day + (3 - mon0)));
  const isoYear = thu.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  return Math.floor((thu.getTime() - jan1) / MS_PER_DAY / 7) + 1;
}

const WEEKEND_CODE_MASKS = new Map<number, string>([
  [1, "0000011"],
  [2, "1000001"],
  [3, "1100000"],
  [4, "0110000"],
  [5, "0011000"],
  [6, "0001100"],
  [7, "0000110"],
  [11, "0000001"],
  [12, "1000000"],
  [13, "0100000"],
  [14, "0010000"],
  [15, "0001000"],
  [16, "0000100"],
  [17, "0000010"],
]);

function parseWeekendMask(ctx: EvalContext, ast: FormulaAST | undefined): Uint8Array | ErrorVal {
  if (!ast || isOmittedEmpty(ast)) {
    return new Uint8Array([0, 0, 0, 0, 0, 1, 1]);
  }
  const sc = asScalar(ctx.evalExpr(ast));
  if (sc.kind === "error") {return sc;}
  if (sc.kind === "empty") {
    return new Uint8Array([0, 0, 0, 0, 0, 1, 1]);
  }
  if (sc.kind === "string") {
    const s = sc.value;
    if (s.length !== 7) {return errVal("#VALUE!");}
    const mask = new Uint8Array(7);
    let ones = 0;
    for (let i = 0; i < 7; i++) {
      const ch = s[i]!;
      if (ch === "1") {
        mask[i] = 1;
        ones++;
      } else if (ch !== "0") {
        return errVal("#VALUE!");
      }
    }
    if (ones === 7) {return errVal("#VALUE!");}
    return mask;
  }
  const num = coerceToNumber(sc);
  if (typeof num !== "number") {return num;}
  const code = Math.trunc(num);
  const str = WEEKEND_CODE_MASKS.get(code);
  if (!str) {return errVal("#NUM!");}
  const mask = new Uint8Array(7);
  for (let i = 0; i < 7; i++) {
    mask[i] = str[i] === "1" ? 1 : 0;
  }
  return mask;
}

function isWeekendByMask(serial: number, mask: Uint8Array, date1904: boolean): boolean {
  const dow = serialToYMD(serial, date1904).dow;
  const mon0 = (dow + 6) % 7;
  return mask[mon0] === 1;
}

function parseTimeValueString(raw: string): number | ErrorVal {
  const s = raw.trim();
  if (s.length === 0) {return errVal("#VALUE!");}
  // Extract time part if preceded by a date
  const timeMatch = /(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?\s*(AM|PM)?$/i.exec(s);
  if (!timeMatch) {return errVal("#VALUE!");}
  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;
  const ampm = timeMatch[4]?.toUpperCase();

  if (minute < 0 || minute >= 60 || second < 0 || second >= 60) {
    return errVal("#VALUE!");
  }
  if (ampm) {
    if (hour < 1 || hour > 12) {return errVal("#VALUE!");}
    if (ampm === "AM") {
      if (hour === 12) {hour = 0;}
    } else if (hour !== 12) {
      hour += 12;
    }
  } else if (hour < 0 || hour >= 24) {
    return errVal("#VALUE!");
  }
  return (hour * 3600 + minute * 60 + second) / 86_400;
}

export function evalDateFunction(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | null {
  switch (fnName) {
    case "TODAY": {
      if (args.length !== 0) {return errVal("#VALUE!");}
      const now = new Date();
      const serial = ymdToSerial(now.getFullYear(), now.getMonth() + 1, now.getDate(), ctx.date1904);
      return typeof serial === "number" ? numVal(serial) : serial;
    }

    case "NOW": {
      if (args.length !== 0) {return errVal("#VALUE!");}
      const now = new Date();
      const serial = ymdToSerial(now.getFullYear(), now.getMonth() + 1, now.getDate(), ctx.date1904);
      if (typeof serial !== "number") {return serial;}
      const frac = (now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()) / 86_400;
      return numVal(serial + frac);
    }

    case "TIMEVALUE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const txt = evalStrArg(ctx, args[0]);
      if (typeof txt !== "string") {return txt;}
      const tv = parseTimeValueString(txt);
      return typeof tv === "number" ? numVal(tv) : tv;
    }

    case "DAYS360": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const startRaw = evalNumArg(ctx, args[0]);
      if (typeof startRaw !== "number") {return startRaw;}
      const endRaw = evalNumArg(ctx, args[1]);
      if (typeof endRaw !== "number") {return endRaw;}
      let euro = false;
      if (args.length >= 3 && !isOmittedEmpty(args[2]!)) {
        const b = coerceToBool(asScalar(ctx.evalExpr(args[2]!)));
        if (typeof b !== "boolean") {return b;}
        euro = b;
      }
      const p1 = serialToYMD(Math.floor(startRaw), ctx.date1904);
      const p2 = serialToYMD(Math.floor(endRaw), ctx.date1904);
      let d1 = p1.day;
      let d2 = p2.day;
      if (euro) {
        if (d1 === 31) {d1 = 30;}
        if (d2 === 31) {d2 = 30;}
      } else {
        const startIsLastFeb = isLastDayOfFeb(p1.year, p1.month, d1);
        const endIsLastFeb = isLastDayOfFeb(p2.year, p2.month, d2);
        const origD1Ge30 = d1 >= 30;
        if (startIsLastFeb) {
          d1 = 30;
          if (endIsLastFeb) {d2 = 30;}
        } else if (d1 === 31) {
          d1 = 30;
        }
        if (d2 === 31 && origD1Ge30) {
          d2 = 30;
        }
      }
      return numVal((p2.year - p1.year) * 360 + (p2.month - p1.month) * 30 + (d2 - d1));
    }

    case "YEARFRAC": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const startRaw = evalNumArg(ctx, args[0]);
      if (typeof startRaw !== "number") {return startRaw;}
      const endRaw = evalNumArg(ctx, args[1]);
      if (typeof endRaw !== "number") {return endRaw;}
      const basisRaw = evalNumArg(ctx, args[2], 0);
      if (typeof basisRaw !== "number") {return basisRaw;}
      const basis = Math.trunc(basisRaw);
      if (basis < 0 || basis > 4) {return errVal("#NUM!");}

      let s = Math.floor(startRaw);
      let e = Math.floor(endRaw);
      if (s < 0 || e < 0) {return errVal("#NUM!");}
      if (s > e) {
        const tmp = s;
        s = e;
        e = tmp;
      }
      if (s === e) {return numVal(0);}

      const p1 = serialToYMD(s, ctx.date1904);
      const p2 = serialToYMD(e, ctx.date1904);
      const actualDays = e - s;

      switch (basis) {
        case 0: {
          let d1 = p1.day;
          let d2 = p2.day;
          const startIsLastFeb = isLastDayOfFeb(p1.year, p1.month, d1);
          const endIsLastFeb = isLastDayOfFeb(p2.year, p2.month, d2);
          if (startIsLastFeb && endIsLastFeb) {d2 = 30;}
          if (startIsLastFeb) {d1 = 30;}
          if (d2 === 31 && (d1 === 30 || d1 === 31)) {d2 = 30;}
          if (d1 === 31) {d1 = 30;}
          const days360 = (p2.year - p1.year) * 360 + (p2.month - p1.month) * 30 + (d2 - d1);
          return numVal(days360 / 360);
        }
        case 1: {
          if (p1.year === p2.year) {
            return numVal(actualDays / (isLeapYear(p1.year) ? 366 : 365));
          }
          const withinOneYear =
            p2.year === p1.year + 1 &&
            (p2.month < p1.month || (p2.month === p1.month && p2.day <= p1.day));
          if (withinOneYear) {
            const hasFeb29 =
              (isLeapYear(p1.year) && (p1.month < 2 || (p1.month === 2 && p1.day <= 29))) ||
              (isLeapYear(p2.year) && (p2.month > 2 || (p2.month === 2 && p2.day === 29)));
            return numVal(actualDays / (hasFeb29 ? 366 : 365));
          }
          let totalYearDays = 0;
          for (let y = p1.year; y <= p2.year; y++) {
            totalYearDays += isLeapYear(y) ? 366 : 365;
          }
          const avgYear = totalYearDays / (p2.year - p1.year + 1);
          return numVal(actualDays / avgYear);
        }
        case 2:
          return numVal(actualDays / 360);
        case 3:
          return numVal(actualDays / 365);
        case 4: {
          const d1 = Math.min(p1.day, 30);
          const d2 = Math.min(p2.day, 30);
          const days360 = (p2.year - p1.year) * 360 + (p2.month - p1.month) * 30 + (d2 - d1);
          return numVal(days360 / 360);
        }
        default:
          return errVal("#NUM!");
      }
    }

    case "ISOWEEKNUM": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const serial = evalNumArg(ctx, args[0]);
      if (typeof serial !== "number") {return serial;}
      if (serial < 0) {return errVal("#NUM!");}
      return numVal(isoWeekNum(serial, ctx.date1904));
    }

    case "WEEKNUM": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const serial = evalNumArg(ctx, args[0]);
      if (typeof serial !== "number") {return serial;}
      if (serial < 0) {return errVal("#NUM!");}
      const retRaw = evalNumArg(ctx, args[1], 1);
      if (typeof retRaw !== "number") {return retRaw;}
      const ret = Math.trunc(retRaw);
      if (ret === 21) {
        return numVal(isoWeekNum(serial, ctx.date1904));
      }
      let startDow: number;
      switch (ret) {
        case 1:
        case 17:
          startDow = 0;
          break;
        case 2:
        case 11:
          startDow = 1;
          break;
        case 12:
          startDow = 2;
          break;
        case 13:
          startDow = 3;
          break;
        case 14:
          startDow = 4;
          break;
        case 15:
          startDow = 5;
          break;
        case 16:
          startDow = 6;
          break;
        default:
          return errVal("#NUM!");
      }
      const { year, month, day } = serialToYMD(Math.floor(serial), ctx.date1904);
      const jan1Ms = Date.UTC(year, 0, 1);
      const jan1Dow = new Date(jan1Ms).getUTCDay();
      const dayOfYear = Math.floor((Date.UTC(year, month - 1, day) - jan1Ms) / MS_PER_DAY);
      const offset = (jan1Dow - startDow + 7) % 7;
      return numVal(Math.floor((dayOfYear + offset) / 7) + 1);
    }

    case "NETWORKDAYS.INTL": {
      if (args.length < 2 || args.length > 4) {return errVal("#VALUE!");}
      const startRaw = evalNumArg(ctx, args[0]);
      if (typeof startRaw !== "number") {return startRaw;}
      const endRaw = evalNumArg(ctx, args[1]);
      if (typeof endRaw !== "number") {return endRaw;}
      const mask = parseWeekendMask(ctx, args[2]);
      if ("kind" in mask) {return mask;}
      const holidays = collectHolidaySet(ctx, args[3]);
      if (!(holidays instanceof Set)) {return holidays;}

      const s = Math.floor(startRaw);
      const e = Math.floor(endRaw);
      const sign = s <= e ? 1 : -1;
      const lo = Math.min(s, e);
      const hi = Math.max(s, e);
      let count = 0;
      for (let d = lo; d <= hi; d++) {
        if (!isWeekendByMask(d, mask, ctx.date1904) && !holidays.has(d)) {
          count++;
        }
      }
      return numVal(count * sign);
    }

    case "WORKDAY.INTL": {
      if (args.length < 2 || args.length > 4) {return errVal("#VALUE!");}
      const startRaw = evalNumArg(ctx, args[0]);
      if (typeof startRaw !== "number") {return startRaw;}
      const daysRaw = evalNumArg(ctx, args[1]);
      if (typeof daysRaw !== "number") {return daysRaw;}
      const mask = parseWeekendMask(ctx, args[2]);
      if ("kind" in mask) {return mask;}
      const holidays = collectHolidaySet(ctx, args[3]);
      if (!(holidays instanceof Set)) {return holidays;}

      let cur = Math.floor(startRaw);
      let rem = Math.trunc(daysRaw);
      if (rem === 0) {return numVal(cur);}
      const step = rem > 0 ? 1 : -1;
      rem = Math.abs(rem);
      while (rem > 0) {
        cur += step;
        if (!isWeekendByMask(cur, mask, ctx.date1904) && !holidays.has(cur)) {
          rem--;
        }
      }
      return numVal(cur);
    }

    default:
      return null;
  }
}
