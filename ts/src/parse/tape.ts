import { serialToDate } from "../ooxml/dates";
import type {
  CellValue,
  ParseOptions,
  XLSXObjectRow,
  XLSXRow,
} from "../types";
import type { WasmScannerState } from "../xml/wasm-simd";
import { createColumnProjection } from "./analytics";
import type { ColumnProjection } from "./analytics";
import { createRowBuilder } from "./row-builder";
import type { RowObjectBuilder } from "./row-builder";

const utf8Decoder = new TextDecoder("utf-8");
const utf8Encoder = new TextEncoder();

export const TAPE_TAG_F64 = 0;
export const TAPE_TAG_SST = 1;
export const TAPE_TAG_BOOL_FALSE = 2;
export const TAPE_TAG_BOOL_TRUE = 3;
export const TAPE_TAG_DATE_SERIAL = 4;
export const TAPE_TAG_STR = 5;
export const TAPE_TAG_ERR = 6;
export const TAPE_TAG_DATE_MS = 7;

export interface CellTapeData {
  rowEnds: Uint32Array;
  rowMaxLens: Uint16Array;
  rowCount: number;
  colAndTag: Uint32Array;
  payloadU32: Uint32Array;
  cellCount: number;
  f64Pool: Float64Array;
  f64Count: number;
  strBytes: Uint8Array;
  strEnds: Uint32Array;
  strCount: number;
}

export interface TransferableCellTape {
  tape: CellTapeData;
  transfers: Array<ArrayBuffer>;
}

/**
 * Compact flat typed-array builder for zero-copy worker-to-main-thread transfer.
 * Eliminates JS object structured-cloning across `postMessage` in multi-sheet `workbook.parse`.
 */
export class CellTapeBuilder {
  private rowEnds: Uint32Array;
  private rowMaxLens: Uint16Array;
  private rowCount = 0;
  private colAndTag: Uint32Array;
  private payloadU32: Uint32Array;
  private cellCount = 0;
  private f64Pool: Float64Array;
  private f64Count = 0;
  private strBytes: Uint8Array;
  private strByteLen = 0;
  private strEnds: Uint32Array;
  private strCount = 0;

  constructor(estRows = 4096, estCells = 32_768) {
    this.rowEnds = new Uint32Array(estRows);
    this.rowMaxLens = new Uint16Array(estRows);
    this.colAndTag = new Uint32Array(estCells);
    this.payloadU32 = new Uint32Array(estCells);
    this.f64Pool = new Float64Array(estCells);
    this.strBytes = new Uint8Array(4096);
    this.strEnds = new Uint32Array(256);
  }

  private ensureRows(extra: number): void {
    const need = this.rowCount + extra;
    if (need <= this.rowEnds.length) {return;}
    let cap = this.rowEnds.length * 2;
    while (cap < need) {cap *= 2;}
    const nextEnds = new Uint32Array(cap);
    nextEnds.set(this.rowEnds.subarray(0, this.rowCount));
    this.rowEnds = nextEnds;
    const nextLens = new Uint16Array(cap);
    nextLens.set(this.rowMaxLens.subarray(0, this.rowCount));
    this.rowMaxLens = nextLens;
  }

  private ensureCells(extra: number): void {
    const need = this.cellCount + extra;
    if (need <= this.colAndTag.length) {return;}
    let cap = this.colAndTag.length * 2;
    while (cap < need) {cap *= 2;}
    const nextCT = new Uint32Array(cap);
    nextCT.set(this.colAndTag.subarray(0, this.cellCount));
    this.colAndTag = nextCT;
    const nextP = new Uint32Array(cap);
    nextP.set(this.payloadU32.subarray(0, this.cellCount));
    this.payloadU32 = nextP;
  }

  private ensureF64(extra: number): void {
    const need = this.f64Count + extra;
    if (need <= this.f64Pool.length) {return;}
    let cap = this.f64Pool.length * 2;
    while (cap < need) {cap *= 2;}
    const next = new Float64Array(cap);
    next.set(this.f64Pool.subarray(0, this.f64Count));
    this.f64Pool = next;
  }

  private pushStrBytes(bytes: Uint8Array): number {
    const needBytes = this.strByteLen + bytes.length;
    if (needBytes > this.strBytes.length) {
      let cap = this.strBytes.length * 2;
      while (cap < needBytes) {cap *= 2;}
      const next = new Uint8Array(cap);
      next.set(this.strBytes.subarray(0, this.strByteLen));
      this.strBytes = next;
    }
    this.strBytes.set(bytes, this.strByteLen);
    this.strByteLen += bytes.length;

    if (this.strCount >= this.strEnds.length) {
      const nextEnds = new Uint32Array(this.strEnds.length * 2);
      nextEnds.set(this.strEnds.subarray(0, this.strCount));
      this.strEnds = nextEnds;
    }
    const idx = this.strCount++;
    this.strEnds[idx] = this.strByteLen;
    return idx;
  }

  private pushString(s: string): number {
    const encoded = utf8Encoder.encode(s);
    return this.pushStrBytes(encoded);
  }

  pushWasmBatch(wasm: WasmScannerState, numRows: number, datesAreSerial: boolean): void {
    if (numRows <= 0) {return;}
    const rowDesc = wasm.rowDesc;
    const cellRecI32 = wasm.cellRecI32;
    const cellRecF64 = wasm.cellRecF64;
    const input = wasm.input;

    this.ensureRows(numRows);
    let totalNewCells = 0;
    for (let r = 0; r < numRows; r++) {
      const rb = r * 4;
      if (rowDesc[rb + 3]! !== 0) {
        totalNewCells += rowDesc[rb + 2]!;
      }
    }
    this.ensureCells(totalNewCells);
    this.ensureF64(totalNewCells);

    for (let r = 0; r < numRows; r++) {
      const rb = r * 4;
      const lenAndFlag = rowDesc[rb + 3]!;
      if (lenAndFlag === 0) {continue;}
      const cellStart = rowDesc[rb + 1]!;
      const cellCount = rowDesc[rb + 2]!;
      const rawMaxLen = lenAndFlag & 0xff_ff;

      for (let k = cellStart; k < cellStart + cellCount; k++) {
        const cb = k * 4;
        const col = cellRecI32[cb]!;
        const tag = cellRecI32[cb + 1]!;
        const ci = this.cellCount++;
        if (tag === 0 || (tag === 3 && datesAreSerial)) {
          const fi = this.f64Count++;
          this.f64Pool[fi] = cellRecF64[k * 2 + 1]!;
          this.colAndTag[ci] = (col << 4) | TAPE_TAG_F64;
          this.payloadU32[ci] = fi;
        } else if (tag === 3) {
          const fi = this.f64Count++;
          this.f64Pool[fi] = cellRecF64[k * 2 + 1]!;
          this.colAndTag[ci] = (col << 4) | TAPE_TAG_DATE_SERIAL;
          this.payloadU32[ci] = fi;
        } else if (tag === 1) {
          this.colAndTag[ci] = (col << 4) | TAPE_TAG_SST;
          this.payloadU32[ci] = cellRecI32[cb + 2]! >>> 0;
        } else if (tag === 2) {
          this.colAndTag[ci] =
            (col << 4) | (cellRecI32[cb + 2]! !== 0 ? TAPE_TAG_BOOL_TRUE : TAPE_TAG_BOOL_FALSE);
          this.payloadU32[ci] = 0;
        } else {
          const start = cellRecI32[cb + 2]!;
          const len = cellRecI32[cb + 3]!;
          const sIdx = this.pushStrBytes(input.subarray(start, start + len));
          this.colAndTag[ci] = (col << 4) | TAPE_TAG_STR;
          this.payloadU32[ci] = sIdx;
        }
      }
      const ri = this.rowCount++;
      this.rowEnds[ri] = this.cellCount;
      this.rowMaxLens[ri] = rawMaxLen;
    }
  }

  pushRow(cells: ReadonlyArray<CellValue>, rowLen: number, sstCount: number): void {
    void sstCount;
    this.ensureRows(1);
    this.ensureCells(rowLen);
    this.ensureF64(rowLen);

    for (let col = 0; col < rowLen; col++) {
      const val = cells[col];
      if (val === null || val === undefined) {continue;}
      const ci = this.cellCount++;
      if (typeof val === "number") {
        const fi = this.f64Count++;
        this.f64Pool[fi] = val;
        this.colAndTag[ci] = (col << 4) | TAPE_TAG_F64;
        this.payloadU32[ci] = fi;
      } else if (typeof val === "boolean") {
        this.colAndTag[ci] = (col << 4) | (val ? TAPE_TAG_BOOL_TRUE : TAPE_TAG_BOOL_FALSE);
        this.payloadU32[ci] = 0;
      } else if (typeof val === "string") {
        const sIdx = this.pushString(val);
        this.colAndTag[ci] = (col << 4) | TAPE_TAG_STR;
        this.payloadU32[ci] = sIdx;
      } else if (val instanceof Date) {
        const fi = this.f64Count++;
        this.f64Pool[fi] = val.getTime();
        this.colAndTag[ci] = (col << 4) | TAPE_TAG_DATE_MS;
        this.payloadU32[ci] = fi;
      } else if (typeof val === "object" && "type" in val && val.type === "error") {
        const sIdx = this.pushString(val.value);
        this.colAndTag[ci] = (col << 4) | TAPE_TAG_ERR;
        this.payloadU32[ci] = sIdx;
      } else {
        const sIdx = this.pushString(String(val));
        this.colAndTag[ci] = (col << 4) | TAPE_TAG_STR;
        this.payloadU32[ci] = sIdx;
      }
    }

    const ri = this.rowCount++;
    this.rowEnds[ri] = this.cellCount;
    this.rowMaxLens[ri] = rowLen;
  }

  exportTransferable(): TransferableCellTape {
    const rowEnds = this.rowEnds.subarray(0, this.rowCount);
    const rowMaxLens = this.rowMaxLens.subarray(0, this.rowCount);
    const colAndTag = this.colAndTag.subarray(0, this.cellCount);
    const payloadU32 = this.payloadU32.subarray(0, this.cellCount);
    const f64Pool = this.f64Pool.subarray(0, this.f64Count);
    const strBytes = this.strBytes.subarray(0, this.strByteLen);
    const strEnds = this.strEnds.subarray(0, this.strCount);

    const transfers: Array<ArrayBuffer> = [
      rowEnds.buffer as ArrayBuffer,
      rowMaxLens.buffer as ArrayBuffer,
      colAndTag.buffer as ArrayBuffer,
      payloadU32.buffer as ArrayBuffer,
      f64Pool.buffer as ArrayBuffer,
      strBytes.buffer as ArrayBuffer,
      strEnds.buffer as ArrayBuffer,
    ];
    return {
      tape: {
        rowEnds,
        rowMaxLens,
        rowCount: this.rowCount,
        colAndTag,
        payloadU32,
        cellCount: this.cellCount,
        f64Pool,
        f64Count: this.f64Count,
        strBytes,
        strEnds,
        strCount: this.strCount,
      },
      transfers,
    };
  }
}

function decodeTapeString(tape: CellTapeData, idx: number): string {
  const start = idx === 0 ? 0 : tape.strEnds[idx - 1]!;
  const end = tape.strEnds[idx]!;
  return utf8Decoder.decode(tape.strBytes.subarray(start, end));
}

function materializeDateSerial(
  serial: number,
  date1904: boolean,
  datesMode: "date" | "iso" | "serial",
): CellValue {
  if (datesMode === "serial" || !Number.isFinite(serial)) {return serial;}
  const d = serialToDate(serial, date1904);
  if (Number.isNaN(d.getTime())) {return serial;}
  return datesMode === "iso" ? d.toISOString() : d;
}

function toHeaderNamesFromCells(cells: ReadonlyArray<CellValue>, len: number): Array<string> {
  const names = new Array<string>(len);
  const seen = new Map<string, number>();
  for (let i = 0; i < len; i++) {
    const raw = cells[i];
    const base =
      raw === null || raw === undefined || raw === ""
        ? `col_${i}`
        : raw instanceof Date
          ? raw.toISOString()
          : String(raw);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    names[i] = count === 0 ? base : `${base}_${count}`;
  }
  return names;
}

/** Materialize a transferred `CellTapeData` directly into JS object rows or array rows on the main thread. */
export function materializeTape(
  tape: CellTapeData,
  sharedStrings: ReadonlyArray<string>,
  date1904: boolean,
  datesMode: "date" | "iso" | "serial",
  options?: ParseOptions,
): Array<XLSXObjectRow | XLSXRow> {
  const headerOpt = options?.header ?? true;
  const columnsOpt = options?.columns;
  const skip = Math.max(0, options?.skip ?? 0);
  const limit = options?.limit;

  const { rowEnds, rowMaxLens, rowCount, colAndTag, payloadU32, f64Pool } = tape;
  const scratch: Array<CellValue> = [];

  const fillRow = (r: number): number => {
    const len = rowMaxLens[r]!;
    if (scratch.length < len) {scratch.length = len;}
    for (let i = 0; i < len; i++) {scratch[i] = null;}
    const start = r === 0 ? 0 : rowEnds[r - 1]!;
    const end = rowEnds[r]!;
    for (let k = start; k < end; k++) {
      const ct = colAndTag[k]!;
      const col = ct >>> 4;
      const tag = ct & 0x0f;
      if (tag === TAPE_TAG_F64) {
        scratch[col] = f64Pool[payloadU32[k]!]!;
      } else if (tag === TAPE_TAG_SST) {
        scratch[col] = sharedStrings[payloadU32[k]!] ?? null;
      } else if (tag === TAPE_TAG_BOOL_TRUE) {
        scratch[col] = true;
      } else if (tag === TAPE_TAG_BOOL_FALSE) {
        scratch[col] = false;
      } else if (tag === TAPE_TAG_DATE_SERIAL) {
        scratch[col] = materializeDateSerial(f64Pool[payloadU32[k]!]!, date1904, datesMode);
      } else if (tag === TAPE_TAG_STR) {
        scratch[col] = decodeTapeString(tape, payloadU32[k]!);
      } else if (tag === TAPE_TAG_ERR) {
        scratch[col] = { type: "error", value: decodeTapeString(tape, payloadU32[k]!) };
      } else if (tag === TAPE_TAG_DATE_MS) {
        const ms = f64Pool[payloadU32[k]!]!;
        scratch[col] = datesMode === "iso" ? new Date(ms).toISOString() : new Date(ms);
      }
    }
    return len;
  };

  let startRow = 0;
  let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
  if (headerOpt === true && rowCount > 0) {
    const hdrLen = fillRow(0);
    headers = toHeaderNamesFromCells(scratch, hdrLen);
    startRow = 1;
  }

  const projection: ColumnProjection | null =
    headers && columnsOpt ? createColumnProjection(headers, columnsOpt) : null;
  let numericKeepIndices: Int32Array | null = null;
  if (headerOpt === false && columnsOpt) {
    numericKeepIndices = new Int32Array(columnsOpt.length);
    for (let i = 0; i < columnsOpt.length; i++) {
      const c = columnsOpt[i]!;
      numericKeepIndices[i] = typeof c === "number" && c >= 0 ? c : -1;
    }
  }

  const rowBuilder: RowObjectBuilder | null =
    headerOpt !== false && headers
      ? createRowBuilder(projection ? projection.names : headers)
      : null;

  const dataRowsAvail = Math.max(0, rowCount - startRow - skip);
  const targetCount = limit !== undefined ? Math.min(limit, dataRowsAvail) : dataRowsAvail;
  const out = new Array<XLSXObjectRow | XLSXRow>(targetCount);
  if (targetCount === 0) {return out;}

  const firstDataRow = startRow + skip;
  if (rowBuilder) {
    if (projection) {
      const src = projection.sourceIndices;
      const projected = new Array<CellValue>(src.length);
      for (let i = 0; i < targetCount; i++) {
        const len = fillRow(firstDataRow + i);
        for (let c = 0; c < src.length; c++) {
          const idx = src[c]!;
          projected[c] = idx >= 0 && idx < len ? (scratch[idx] ?? null) : null;
        }
        out[i] = rowBuilder(projected);
      }
    } else {
      const hdrLen = headers!.length;
      if (scratch.length < hdrLen) {scratch.length = hdrLen;}
      for (let i = 0; i < targetCount; i++) {
        const len = fillRow(firstDataRow + i);
        for (let c = len; c < hdrLen; c++) {scratch[c] = null;}
        out[i] = rowBuilder(scratch);
      }
    }
  } else if (numericKeepIndices) {
    for (let i = 0; i < targetCount; i++) {
      const len = fillRow(firstDataRow + i);
      const row = new Array<CellValue>(numericKeepIndices.length);
      for (let c = 0; c < numericKeepIndices.length; c++) {
        const idx = numericKeepIndices[c]!;
        row[c] = idx >= 0 && idx < len ? (scratch[idx] ?? null) : null;
      }
      out[i] = row;
    }
  } else {
    for (let i = 0; i < targetCount; i++) {
      const len = fillRow(firstDataRow + i);
      const row = new Array<CellValue>(len);
      for (let c = 0; c < len; c++) {row[c] = scratch[c] ?? null;}
      out[i] = row;
    }
  }

  return out;
}
