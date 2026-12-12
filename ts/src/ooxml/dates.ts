/**
 * ECMA-376 date/time format detection and Excel serial <-> JS Date conversion.
 * Supports both 1900 (including Lotus 1-2-3 leap-year serial 60 quirk) and 1904 epochs.
 */

const BUILTIN_DATE_IDS = new Set<number>([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
  71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
]);

export function isBuiltinDateNumFmtId(id: number): boolean {
  return BUILTIN_DATE_IDS.has(id);
}

/**
 * Determine whether an Excel custom number format string represents a date or time.
 * Strips quoted literals ("..."), backslash escapes (\x), spacing (_x), fill (*x),
 * and non-elapsed bracket tokens ([Red], [$-409], [>100]), while keeping [h]/[m]/[s].
 */
export function isDateFormatCode(fmt: string): boolean {
  if (!fmt) {return false;}
  // Inspect first section (positive numbers); ignore text/literal-only formats
  const len = fmt.length;
  let inQuotes = false;
  let i = 0;

  while (i < len) {
    const ch = fmt.charCodeAt(i);
    if (inQuotes) {
      if (ch === 34) {inQuotes = false;} // '"'
      i++;
      continue;
    }
    if (ch === 34) {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === 92 || ch === 95 || ch === 42) {
      // '\' escape, '_' spacing, '*' repeat: skip next char
      i += 2;
      continue;
    }
    if (ch === 59) {
      // ';' section separator: if first section had no date tokens, check next section too?
      // Usually date format is in first section, continue scanning remaining sections just in case.
      i++;
      continue;
    }
    if (ch === 91) {
      // '[' bracket token
      const close = fmt.indexOf("]", i + 1);
      if (close === -1) {break;}
      const inner = fmt.slice(i + 1, close).toLowerCase();
      if (
        inner === "h" ||
        inner === "hh" ||
        inner === "m" ||
        inner === "mm" ||
        inner === "s" ||
        inner === "ss"
      ) {
        return true;
      }
      i = close + 1;
      continue;
    }
    // Date/time token characters (case-insensitive): y, d, h, s, m (when not preceded by E/0/#/%)
    // Note: in Excel, standalone 'm' without 'y'/'d'/'h'/'s' is still month in valid date formats,
    // whereas scientific notation uses 'E+' / 'E-' and numeric formats never contain bare y/d/h/s/m.
    const low = ch >= 65 && ch <= 90 ? ch + 32 : ch;
    if (low === 121) {
      // 'y' only represents year when repeated ('yy' or 'yyyy')
      if (i + 1 < len && (fmt.charCodeAt(i + 1) | 32) === 121) {
        return true;
      }
      i++;
      continue;
    }
    if (low === 100 || low === 104 || low === 115 || low === 109) {
      // 'd', 'h', 's', 'm'
      return true;
    }
    if (low === 97) {
      // Check am/pm or a/p
      const sub = fmt.slice(i, i + 5).toLowerCase();
      if (sub.startsWith("am/pm") || sub.startsWith("a/p")) {return true;}
    }
    i++;
  }
  return false;
}

const MS_PER_DAY = 86_400_000;
// UTC epoch offset for 1900 system: Excel day 0 = 1899-12-30 (accounts for non-existent 1900-02-29 after day 60).
// Note: 1899-12-30T00:00:00Z is -2209161600000 ms.
const EPOCH_1900_MS = Date.UTC(1899, 11, 30);
// For 1900 serials < 60 (1900-01-01 = 1 .. 1900-02-28 = 59), Excel had no Feb 29 yet so day 0 is 1899-12-31.
const EPOCH_1900_PRE60_MS = Date.UTC(1899, 11, 31);
// For 1904 system: Excel day 0 = 1904-01-01T00:00:00Z.
const EPOCH_1904_MS = Date.UTC(1904, 0, 1);

export function serialToDate(serial: number, date1904: boolean): Date {
  if (date1904) {
    const ms = Math.round(serial * MS_PER_DAY);
    return new Date(EPOCH_1904_MS + ms);
  }
  // Lotus 1-2-3 quirk: serial 60 is the non-existent 1900-02-29; clamp to 1900-02-28 (like calamine/openpyxl/SheetJS)
  const whole = Math.trunc(serial);
  const frac = serial - whole;
  if (whole === 60) {
    return new Date(Date.UTC(1900, 1, 28) + Math.round(frac * MS_PER_DAY));
  }
  const base = whole < 60 ? EPOCH_1900_PRE60_MS : EPOCH_1900_MS;
  return new Date(base + Math.round(serial * MS_PER_DAY));
}

export function dateToSerial(date: Date, date1904: boolean): number {
  const t = date.getTime();
  if (date1904) {
    return (t - EPOCH_1904_MS) / MS_PER_DAY;
  }
  const diffFromPre60 = (t - EPOCH_1900_PRE60_MS) / MS_PER_DAY;
  if (diffFromPre60 < 60) {
    return diffFromPre60;
  }
  return (t - EPOCH_1900_MS) / MS_PER_DAY;
}

export function parseISODateString(s: string): Date | null {
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}
