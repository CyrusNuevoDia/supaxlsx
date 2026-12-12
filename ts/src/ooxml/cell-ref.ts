import { XLSXFormatError } from "../errors";
import type { MergeRange } from "../types";

const COL_CACHE = new Array<string>(16_384);
for (let c = 0; c < 1024; c++) {
  COL_CACHE[c] = colIndexToLettersUncached(c);
}

function colIndexToLettersUncached(col: number): string {
  let n = col + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colIndexToLetters(col: number): string {
  if (col >= 0 && col < 16_384) {
    let s = COL_CACHE[col];
    if (s === undefined) {
      s = colIndexToLettersUncached(col);
      COL_CACHE[col] = s;
    }
    return s;
  }
  return colIndexToLettersUncached(col);
}

export function lettersToColIndex(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    const c = letters.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
    } else {
      throw new XLSXFormatError(`Invalid column reference: ${letters}`);
    }
  }
  return col - 1;
}

export interface CellPosition {
  row: number;
  col: number;
}

/** Parse A1 cell reference into 0-based { row, col }. */
export function parseCellRef(ref: string): CellPosition {
  let i = 0;
  const len = ref.length;
  let col = 0;
  while (i < len) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
      i++;
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
      i++;
    } else {
      break;
    }
  }
  if (i === 0 || i >= len) {
    throw new XLSXFormatError(`Invalid cell reference: ${ref}`);
  }
  let row = 0;
  while (i < len) {
    const d = ref.charCodeAt(i) - 48;
    if (d < 0 || d > 9) {
      throw new XLSXFormatError(`Invalid cell reference: ${ref}`);
    }
    row = row * 10 + d;
    i++;
  }
  return { row: row - 1, col: col - 1 };
}

/** Fast byte-slice parser for A1 cell ref -> { row (0-based), col (0-based) }. */
export function parseCellRefBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): CellPosition {
  let i = start;
  let col = 0;
  while (i < end) {
    const c = buf[i]!;
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
      i++;
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
      i++;
    } else {
      break;
    }
  }
  let row = 0;
  while (i < end) {
    const d = buf[i]! - 48;
    if (d < 0 || d > 9) {break;}
    row = row * 10 + d;
    i++;
  }
  return { row: row > 0 ? row - 1 : 0, col: col > 0 ? col - 1 : 0 };
}

/** Zero-allocation byte-slice helper returning only 0-based column index. */
export function parseColFromCellRefBytes(
  buf: Uint8Array,
  start: number,
  end: number,
): number {
  let i = start;
  let col = 0;
  while (i < end) {
    const c = buf[i]!;
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
      i++;
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
      i++;
    } else {
      break;
    }
  }
  return col > 0 ? col - 1 : 0;
}

export function formatCellRef(row: number, col: number): string {
  return `${colIndexToLetters(col)}${row + 1}`;
}

export function parseRangeRef(ref: string): MergeRange {
  const clean = ref.replaceAll("$", "");
  const colon = clean.indexOf(":");
  if (colon === -1) {
    const p = parseCellRef(clean);
    return {
      startRow: p.row,
      startCol: p.col,
      endRow: p.row,
      endCol: p.col,
      ref: clean,
    };
  }
  const a = parseCellRef(clean.slice(0, colon));
  const b = parseCellRef(clean.slice(colon + 1));
  return {
    startRow: Math.min(a.row, b.row),
    startCol: Math.min(a.col, b.col),
    endRow: Math.max(a.row, b.row),
    endCol: Math.max(a.col, b.col),
    ref: clean,
  };
}
