import { serialToDate } from "../ooxml/dates";
import type { CellValue, XLSXColumnData, XLSXColumnarResult } from "../types";
import type { WasmScannerState } from "../xml/wasm-simd";

const asciiDecoder = new TextDecoder("latin1");

function materializeDateSerial(serial: number, date1904: boolean, datesMode: "date" | "iso" | "serial"): CellValue {
  if (datesMode === "serial" || !Number.isFinite(serial)) {return serial;}
  const d = serialToDate(serial, date1904);
  if (Number.isNaN(d.getTime())) {return serial;}
  return datesMode === "iso" ? d.toISOString() : d;
}

export interface ColumnProjection {
  readonly names: Array<string>;
  readonly sourceIndices: Int32Array;
  readonly keepMask: Uint8Array;
  readonly maxSourceIndex: number;
}

export function createColumnProjection(
  headers: ReadonlyArray<string>,
  columns: ReadonlyArray<string | number>,
): ColumnProjection {
  const headerIndex = new Map<string, number>();
  for (let i = 0; i < headers.length; i++) {
    headerIndex.set(headers[i]!, i);
  }

  const outLen = columns.length;
  const names: Array<string> = [];
  const sourceIndices = new Int32Array(outLen);
  const keepMask = new Uint8Array(Math.max(headers.length, 1));
  let maxSourceIndex = -1;

  for (let i = 0; i < outLen; i++) {
    const sel = columns[i]!;
    let idx: number | undefined;
    let name: string;
    if (typeof sel === "number") {
      idx = sel;
      name = idx >= 0 && idx < headers.length ? headers[idx]! : `col_${idx}`;
    } else {
      name = sel;
      idx = headerIndex.get(sel);
    }
    names.push(name);
    if (idx !== undefined && idx >= 0) {
      sourceIndices[i] = idx;
      if (idx < keepMask.length) {keepMask[idx] = 1;}
      if (idx > maxSourceIndex) {maxSourceIndex = idx;}
    } else {
      sourceIndices[i] = -1;
    }
  }

  return { names, sourceIndices, keepMask, maxSourceIndex };
}

export interface WasmBatchResult {
  skipped: number;
  emitted: number;
  stopped: boolean;
  consumedRows: number;
}

/** Materialize a single row `r` from a WASM `parseSheetRows` batch into `outCells`. Returns `rawMaxLen` or `-1` if empty. */
export function materializeWasmRow(
  wasm: WasmScannerState,
  r: number,
  sharedStrings: ReadonlyArray<string>,
  date1904: boolean,
  datesMode: "date" | "iso" | "serial",
  outCells: Array<CellValue>,
): number {
  const rb = r * 4;
  const lenAndFlag = wasm.rowDesc[rb + 3]!;
  if (lenAndFlag === 0) {return -1;}
  const cellStart = wasm.rowDesc[rb + 1]!;
  const cellCount = wasm.rowDesc[rb + 2]!;
  const rawMaxLen = lenAndFlag & 0xff_ff;
  if (outCells.length < rawMaxLen) {outCells.length = rawMaxLen;}
  for (let i = 0; i < rawMaxLen; i++) {outCells[i] = null;}
  const cellRecI32 = wasm.cellRecI32;
  const cellRecF64 = wasm.cellRecF64;
  const input = wasm.input;
  for (let k = cellStart; k < cellStart + cellCount; k++) {
    const cb = k * 4;
    const col = cellRecI32[cb]!;
    const tag = cellRecI32[cb + 1]!;
    if (tag === 0) {
      outCells[col] = cellRecF64[k * 2 + 1]!;
    } else if (tag === 3) {
      outCells[col] = materializeDateSerial(cellRecF64[k * 2 + 1]!, date1904, datesMode);
    } else if (tag === 1) {
      outCells[col] = sharedStrings[cellRecI32[cb + 2]!]!;
    } else if (tag === 2) {
      outCells[col] = cellRecI32[cb + 2]! !== 0;
    } else {
      const start = cellRecI32[cb + 2]!;
      outCells[col] = asciiDecoder.decode(input.subarray(start, start + cellRecI32[cb + 3]!));
    }
  }
  return rawMaxLen;
}

export interface RawColumnarPartition {
  vectors: Array<XLSXColumnData>;
  rowCount: number;
  names: Array<string> | null;
}

const MODE_UNSET = 0;
const MODE_F64 = 1;
const MODE_ARR = 2;
const INITIAL_COL_CAP = 32;

export class ColumnarCollector {
  private readonly hasHeaders: boolean;
  private names: Array<string> | null = null;
  sourceIndices: Int32Array | null = null;
  colCount = 0;
  private modes: Uint8Array = new Uint8Array(0);
  private f64Cols: Array<Float64Array | null> = [];
  private arrCols: Array<Array<CellValue> | null> = [];
  rowCount = 0;
  private initCap = INITIAL_COL_CAP;
  private scratchRow: Array<CellValue> = [];

  constructor(hasHeaders: boolean) {
    this.hasHeaders = hasHeaders;
  }

  initHeaders(headers: ReadonlyArray<string>, projection: ColumnProjection | null): void {
    if (projection) {
      this.names = projection.names;
      this.sourceIndices = projection.sourceIndices;
      this.ensureCols(projection.names.length);
    } else {
      this.names = headers.slice();
      this.sourceIndices = null;
      this.ensureCols(headers.length);
    }
  }

  private ensureCols(needed: number): void {
    if (needed <= this.colCount) {return;}
    const prev = this.colCount;
    const nextModes = new Uint8Array(needed);
    if (prev > 0) {nextModes.set(this.modes);}
    this.modes = nextModes;

    for (let c = prev; c < needed; c++) {
      if (this.rowCount === 0) {
        this.modes[c] = MODE_UNSET;
        this.f64Cols.push(null);
        this.arrCols.push(null);
      } else {
        this.modes[c] = MODE_ARR;
        this.f64Cols.push(null);
        const arr = new Array<CellValue>(this.rowCount);
        arr.fill(null);
        this.arrCols.push(arr);
      }
    }
    this.colCount = needed;
  }

  private promoteToArray(col: number, val: CellValue, rowIdx: number): void {
    const old = this.f64Cols[col]!;
    const arr = new Array<CellValue>(rowIdx + 1);
    for (let i = 0; i < rowIdx; i++) {arr[i] = old[i]!;}
    arr[rowIdx] = val;
    this.f64Cols[col] = null;
    this.arrCols[col] = arr;
    this.modes[col] = MODE_ARR;
  }

  private growF64(col: number, val: number, rowIdx: number): void {
    const old = this.f64Cols[col]!;
    const grown = new Float64Array(old.length * 2);
    grown.set(old);
    grown[rowIdx] = val;
    this.f64Cols[col] = grown;
  }

  pushRow(values: ReadonlyArray<CellValue>, len: number): void {
    const rowIdx = this.rowCount;
    const src = this.sourceIndices;
    if (!this.hasHeaders && src === null && len > this.colCount) {
      this.ensureCols(len);
    }
    const outCols = this.colCount;
    for (let c = 0; c < outCols; c++) {
      const index = src === null ? c : src[c]!;
      const val: CellValue = index >= 0 && index < len ? (values[index] ?? null) : null;
      const mode = this.modes[c]!;
      if (mode === MODE_ARR) {
        this.arrCols[c]![rowIdx] = val;
      } else if (mode === MODE_F64) {
        if (typeof val === "number") {
          const buf = this.f64Cols[c]!;
          if (rowIdx < buf.length) {buf[rowIdx] = val;}
          else {this.growF64(c, val, rowIdx);}
        } else {
          this.promoteToArray(c, val, rowIdx);
        }
      } else {
        if (typeof val === "number") {
          const buf = new Float64Array(rowIdx === 0 ? this.initCap : INITIAL_COL_CAP);
          buf[rowIdx] = val;
          this.f64Cols[c] = buf;
          this.modes[c] = MODE_F64;
        } else {
          const arr = new Array<CellValue>(rowIdx === 0 ? this.initCap : rowIdx + 1);
          arr[rowIdx] = val;
          this.arrCols[c] = arr;
          this.modes[c] = MODE_ARR;
        }
      }
    }
    this.rowCount = rowIdx + 1;
  }

  private ensureF64Cap(col: number, needed: number, batchHint: number): Float64Array {
    const cur = this.f64Cols[col]!;
    if (needed <= cur.length) {return cur;}
    const nextCap = Math.max(cur.length * 2, needed + batchHint);
    const grown = new Float64Array(nextCap);
    grown.set(cur);
    this.f64Cols[col] = grown;
    return grown;
  }

  resetBatch(nextInitCap?: number): void {
    this.rowCount = 0;
    if (nextInitCap !== undefined && nextInitCap > 0) {
      this.initCap = nextInitCap;
    }
    this.modes.fill(MODE_UNSET);
    for (let c = 0; c < this.colCount; c++) {
      this.f64Cols[c] = null;
      this.arrCols[c] = null;
    }
  }

  pushWasmBatch(
    wasm: WasmScannerState,
    numRows: number,
    sharedStrings: ReadonlyArray<string>,
    date1904: boolean,
    datesMode: "date" | "iso" | "serial",
    skipRemaining: number,
    limitRemaining: number,
    startRow = 0,
  ): WasmBatchResult {
    const rowDesc = wasm.rowDesc;
    const cellRecI32 = wasm.cellRecI32;
    const cellRecF64 = wasm.cellRecF64;
    const input = wasm.input;
    const src = this.sourceIndices;
    const datesAreSerial = datesMode === "serial";

    let skipped = 0;
    let emitted = 0;
    let skipLeft = skipRemaining;
    let stopped = false;

    let r = startRow;
    for (; r < numRows; r++) {
      const rb = r * 4;
      const lenAndFlag = rowDesc[rb + 3]!;
      if (lenAndFlag === 0) {continue;}

      if (skipLeft > 0) {
        skipLeft--;
        skipped++;
        continue;
      }
      if (emitted >= limitRemaining) {
        stopped = true;
        break;
      }

      const cellStart = rowDesc[rb + 1]!;
      const cellCount = rowDesc[rb + 2]!;
      const rawMaxLen = lenAndFlag & 0xff_ff;

      if (!this.hasHeaders && src === null && rawMaxLen > this.colCount) {
        this.ensureCols(rawMaxLen);
      }

      const outCols = this.colCount;
      // Dense non-projected row: cellCount === outCols && rawMaxLen === outCols implies exact 0..outCols-1 match
      if (src === null && cellCount === outCols && rawMaxLen === outCols && outCols > 0) {
        const rowIdx = this.rowCount;
        const batchHint = numRows - r;
        for (let c = 0; c < outCols; c++) {
          const recIdx = cellStart + c;
          const cb = recIdx * 4;
          const tag = cellRecI32[cb + 1]!;
          const mode = this.modes[c]!;
          if (tag === 0 || (tag === 3 && datesAreSerial)) {
            const num = cellRecF64[recIdx * 2 + 1]!;
            if (mode === MODE_F64) {
              let buf = this.f64Cols[c]!;
              if (rowIdx >= buf.length) {
                buf = this.ensureF64Cap(c, rowIdx + 1, batchHint);
              }
              buf[rowIdx] = num;
            } else if (mode === MODE_ARR) {
              this.arrCols[c]![rowIdx] = num;
            } else {
              const cap = rowIdx === 0 ? Math.max(this.initCap, batchHint) : Math.max(INITIAL_COL_CAP, rowIdx + batchHint);
              const buf = new Float64Array(cap);
              buf[rowIdx] = num;
              this.f64Cols[c] = buf;
              this.modes[c] = MODE_F64;
            }
          } else {
            const val: CellValue =
              tag === 3
                ? materializeDateSerial(cellRecF64[recIdx * 2 + 1]!, date1904, datesMode)
                : tag === 1
                  ? sharedStrings[cellRecI32[cb + 2]!]!
                  : tag === 2
                    ? cellRecI32[cb + 2]! !== 0
                    : asciiDecoder.decode(input.subarray(cellRecI32[cb + 2], cellRecI32[cb + 2]! + cellRecI32[cb + 3]!));
            if (mode === MODE_ARR) {
              const arr = this.arrCols[c]!;
              if (rowIdx >= arr.length) {
                arr.length = Math.max(arr.length * 2, rowIdx + batchHint);
              }
              arr[rowIdx] = val;
            } else if (mode === MODE_F64) {
              this.promoteToArray(c, val, rowIdx);
            } else {
              const cap = rowIdx === 0 ? Math.max(this.initCap, batchHint) : rowIdx + 1;
              const arr = new Array<CellValue>(cap);
              arr[rowIdx] = val;
              this.arrCols[c] = arr;
              this.modes[c] = MODE_ARR;
            }
          }
        }
        this.rowCount = rowIdx + 1;
      } else {
        const scratch = this.scratchRow;
        if (scratch.length < rawMaxLen) {scratch.length = rawMaxLen;}
        for (let i = 0; i < rawMaxLen; i++) {scratch[i] = null;}
        for (let k = cellStart; k < cellStart + cellCount; k++) {
          const cb = k * 4;
          const col = cellRecI32[cb]!;
          const tag = cellRecI32[cb + 1]!;
          if (tag === 0) {
            scratch[col] = cellRecF64[k * 2 + 1]!;
          } else if (tag === 3) {
            scratch[col] = materializeDateSerial(cellRecF64[k * 2 + 1]!, date1904, datesMode);
          } else if (tag === 1) {
            scratch[col] = sharedStrings[cellRecI32[cb + 2]!]!;
          } else if (tag === 2) {
            scratch[col] = cellRecI32[cb + 2]! !== 0;
          } else {
            const start = cellRecI32[cb + 2]!;
            scratch[col] = asciiDecoder.decode(input.subarray(start, start + cellRecI32[cb + 3]!));
          }
        }
        this.pushRow(scratch, rawMaxLen);
      }

      emitted++;
      if (emitted >= limitRemaining) {
        stopped = true;
        r++;
        break;
      }
    }

    return { skipped, emitted, stopped, consumedRows: r };
  }

  exportRawPartitions(): RawColumnarPartition {
    const rows = this.rowCount;
    const cols = this.colCount;
    const vectors = new Array<XLSXColumnData>(cols);
    for (let c = 0; c < cols; c++) {
      const mode = this.modes[c]!;
      if (mode === MODE_F64) {
        vectors[c] = this.f64Cols[c]!.subarray(0, rows);
      } else if (mode === MODE_ARR) {
        const arr = this.arrCols[c]!;
        if (arr.length !== rows) {arr.length = rows;}
        vectors[c] = arr;
      } else {
        const arr = new Array<CellValue>(rows);
        arr.fill(null);
        vectors[c] = arr;
      }
    }
    return { vectors, rowCount: rows, names: this.names };
  }

  finish(): XLSXColumnarResult | Array<XLSXColumnData> {
    const rows = this.rowCount;
    const cols = this.colCount;
    const vectors = new Array<XLSXColumnData>(cols);
    for (let c = 0; c < cols; c++) {
      const mode = this.modes[c]!;
      if (mode === MODE_F64) {
        vectors[c] = this.f64Cols[c]!.subarray(0, rows);
      } else if (mode === MODE_ARR) {
        const arr = this.arrCols[c]!;
        if (arr.length !== rows) {arr.length = rows;}
        vectors[c] = arr;
      } else {
        vectors[c] = [];
      }
    }
    if (!this.hasHeaders) {
      return vectors;
    }
    return Object.fromEntries((this.names ?? []).map((name, i) => [name, vectors[i]!]));
  }
}

export function mergeColumnarPartitions(
  parts: ReadonlyArray<{ vectors: Array<XLSXColumnData>; rowCount: number; names: Array<string> | null }>,
  hasHeaders: boolean,
  explicitNames: Array<string> | null,
): XLSXColumnarResult | Array<XLSXColumnData> {
  let totalRows = 0;
  let maxCols = explicitNames ? explicitNames.length : 0;
  for (const p of parts) {
    totalRows += p.rowCount;
    if (p.vectors.length > maxCols) {maxCols = p.vectors.length;}
  }

  const merged = new Array<XLSXColumnData>(maxCols);
  for (let c = 0; c < maxCols; c++) {
    let allF64 = totalRows > 0;
    for (const p of parts) {
      if (p.rowCount === 0) {continue;}
      if (c >= p.vectors.length || !(p.vectors[c] instanceof Float64Array)) {
        allF64 = false;
        break;
      }
    }
    if (allF64) {
      const out = new Float64Array(totalRows);
      let off = 0;
      for (const p of parts) {
        if (p.rowCount === 0) {continue;}
        out.set(p.vectors[c] as Float64Array, off);
        off += p.rowCount;
      }
      merged[c] = out;
    } else if (totalRows === 0) {
      merged[c] = [];
    } else {
      const out = new Array<CellValue>(totalRows);
      let off = 0;
      for (const p of parts) {
        if (p.rowCount === 0) {continue;}
        if (c < p.vectors.length) {
          const vec = p.vectors[c]!;
          if (vec instanceof Float64Array || Array.isArray(vec)) {
            for (let r = 0; r < p.rowCount; r++) {
              out[off + r] = vec[r] ?? null;
            }
          } else {
            for (let r = 0; r < p.rowCount; r++) {
              out[off + r] = null;
            }
          }
        } else {
          for (let r = 0; r < p.rowCount; r++) {
            out[off + r] = null;
          }
        }
        off += p.rowCount;
      }
      merged[c] = out;
    }
  }

  if (!hasHeaders) {
    return merged;
  }
  const names = explicitNames ?? parts[0]?.names ?? [];
  return Object.fromEntries(names.map((n, i) => [n, merged[i] ?? []]));
}
