import { colIndexToLetters, lettersToColIndex, parseCellRef } from "../ooxml/cell-ref";
import { workbook } from "../sync";
import type { CellValue, EncodeCell, EncodeSheetInput } from "../types";

export interface CellAddress {
  r: number;
  c: number;
}

export interface RangeAddress {
  s: CellAddress;
  e: CellAddress;
}

export interface SheetJSCell {
  t: "n" | "s" | "b" | "d" | "e" | "z";
  v?: unknown;
  f?: string;
  w?: string;
}

export interface WorkSheet {
  "!ref"?: string;
  "!merges"?: Array<RangeAddress>;
  [cellOrMeta: string]: unknown;
}

export interface WorkBook {
  SheetNames: Array<string>;
  Sheets: Record<string, WorkSheet>;
  Workbook?: {
    WBProps?: { date1904?: boolean };
  };
}

export interface ReadOptions {
  type?: "buffer" | "array" | "base64" | "binary" | "string";
  cellDates?: boolean;
  cellFormula?: boolean;
  sheetRows?: number;
}

export interface WriteOptions {
  type?: "buffer" | "array" | "base64";
  bookType?: "xlsx";
  compression?: boolean;
}

export interface Sheet2JSONOptions {
  header?: 1 | Array<string>;
  defval?: unknown;
  raw?: boolean;
  blankrows?: boolean;
}

export interface JSON2SheetOptions {
  header?: Array<string>;
  skipHeader?: boolean;
}

function toUint8Array(
  data: Uint8Array | ArrayBuffer | Array<number> | string,
  type?: ReadOptions["type"],
): Uint8Array {
  if (data instanceof Uint8Array) {return data;}
  if (data instanceof ArrayBuffer) {return new Uint8Array(data);}
  if (Array.isArray(data)) {return Uint8Array.from(data);}
  if (typeof data === "string") {
    if (type === "base64") {
      if (typeof Buffer !== "undefined") {
        return new Uint8Array(Buffer.from(data, "base64"));
      }
      const bin = atob(data);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {out[i] = bin.charCodeAt(i);}
      return out;
    }
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {out[i] = data.charCodeAt(i) & 0xff;}
    return out;
  }
  throw new TypeError("Unsupported input type for XLSX.read");
}

function decodeCell(ref: string): CellAddress {
  const { row, col } = parseCellRef(ref);
  return { r: row, c: col };
}

function encodeCell(cell: CellAddress): string {
  return `${colIndexToLetters(cell.c)}${cell.r + 1}`;
}

function decodeRange(ref: string): RangeAddress {
  const clean = ref.replaceAll("$", "");
  const colon = clean.indexOf(":");
  if (colon === -1) {
    const p = decodeCell(clean);
    return { s: p, e: { ...p } };
  }
  const a = decodeCell(clean.slice(0, colon));
  const b = decodeCell(clean.slice(colon + 1));
  return {
    s: { r: Math.min(a.r, b.r), c: Math.min(a.c, b.c) },
    e: { r: Math.max(a.r, b.r), c: Math.max(a.c, b.c) },
  };
}

function encodeRange(range: RangeAddress): string {
  return `${encodeCell(range.s)}:${encodeCell(range.e)}`;
}

function toSheetJSCell(val: unknown): SheetJSCell | null {
  if (val === null || val === undefined) {return null;}
  if (typeof val === "number") {return { t: "n", v: val };}
  if (typeof val === "boolean") {return { t: "b", v: val };}
  if (typeof val === "string") {return { t: "s", v: val };}
  if (val instanceof Date) {return { t: "d", v: val };}
  if (typeof val === "object") {
    if ("formula" in val && typeof val.formula === "string") {
      const fc = val as { formula: string; value: unknown };
      const inner = toSheetJSCell(fc.value);
      return inner ? { ...inner, f: fc.formula } : { t: "z", f: fc.formula };
    }
    if ("type" in val && val.type === "error" && "value" in val) {
      return { t: "e", v: String(val.value) };
    }
  }
  return { t: "s", v: String(val) };
}

function aoaToSheet(data: Array<Array<unknown>>): WorkSheet {
  const ws: WorkSheet = {};
  let maxR = -1;
  let maxC = -1;
  for (let r = 0; r < data.length; r++) {
    const row = data[r];
    if (!row) {continue;}
    for (let c = 0; c < row.length; c++) {
      const cell = toSheetJSCell(row[c]);
      if (cell) {
        ws[encodeCell({ r, c })] = cell;
        if (r > maxR) {maxR = r;}
        if (c > maxC) {maxC = c;}
      }
    }
  }
  if (maxR >= 0 && maxC >= 0) {
    ws["!ref"] = encodeRange({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
  }
  return ws;
}

function jsonToSheet(rows: Array<Record<string, unknown>>, opts?: JSON2SheetOptions): WorkSheet {
  const keys = opts?.header ? [...opts.header] : [];
  if (!opts?.header) {
    const seen = new Set<string>();
    for (const row of rows) {
      for (const k of Object.keys(row)) {
        if (!seen.has(k)) {
          seen.add(k);
          keys.push(k);
        }
      }
    }
  }
  const aoa: Array<Array<unknown>> = [];
  if (!opts?.skipHeader && keys.length > 0) {
    aoa.push(keys);
  }
  for (const row of rows) {
    aoa.push(keys.map((k) => row[k] ?? null));
  }
  return aoaToSheet(aoa);
}

function cellAddressFromKey(key: string): CellAddress | null {
  if (key.startsWith("!") || key.length < 2) {return null;}
  let split = 0;
  while (split < key.length) {
    const cc = key.charCodeAt(split);
    if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122)) {split++;}
    else {break;}
  }
  if (split === 0 || split >= key.length) {return null;}
  const rowNum = Number(key.slice(split));
  if (!Number.isInteger(rowNum) || rowNum < 1) {return null;}
  return { r: rowNum - 1, c: lettersToColIndex(key.slice(0, split)) };
}

interface SheetGridResult {
  rows: Array<Array<unknown>>;
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

function sheetToGrid(ws: WorkSheet): SheetGridResult {
  const ref = typeof ws["!ref"] === "string" ? decodeRange(ws["!ref"]) : null;
  const r0 = ref ? ref.s.r : 0;
  const c0 = ref ? ref.s.c : 0;
  let r1 = ref ? ref.e.r : -1;
  let c1 = ref ? ref.e.c : -1;
  if (!ref) {
    for (const k of Object.keys(ws)) {
      const pos = cellAddressFromKey(k);
      if (pos) {
        if (pos.r > r1) {r1 = pos.r;}
        if (pos.c > c1) {c1 = pos.c;}
      }
    }
    if (r1 < 0) {return { rows: [], r0: 0, c0: 0, r1: -1, c1: -1 };}
  }
  const grid: Array<Array<unknown>> = [];
  for (let r = r0; r <= r1; r++) {
    const line: Array<unknown> = [];
    for (let c = c0; c <= c1; c++) {
      const cell = ws[encodeCell({ r, c })] as SheetJSCell | undefined;
      line.push(cell?.v);
    }
    grid.push(line);
  }
  return { rows: grid, r0, c0, r1, c1 };
}

function sheetToJson<T = Record<string, unknown>>(ws: WorkSheet, opts?: Sheet2JSONOptions): Array<T> {
  const { rows } = sheetToGrid(ws);
  if (rows.length === 0) {return [];}
  const blankrows = opts?.blankrows ?? false;
  if (opts?.header === 1) {
    const out: Array<unknown> = [];
    for (const r of rows) {
      const mapped = opts.defval !== undefined ? r.map((v) => (v === undefined ? opts.defval : v)) : r;
      if (!blankrows && mapped.every((v) => v === undefined || v === null || v === "")) {continue;}
      out.push(mapped);
    }
    return out as Array<T>;
  }

  let headers: Array<string>;
  let startRow = 0;
  if (Array.isArray(opts?.header)) {
    headers = opts.header;
  } else {
    const seen = new Map<string, number>();
    headers = rows[0]!.map((h, idx) => {
      const base = h !== undefined && h !== null ? String(h) : `__EMPTY${idx === 0 ? "" : `_${idx}`}`;
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}_${count}`;
    });
    startRow = 1;
  }

  const out: Array<Record<string, unknown>> = [];
  for (let r = startRow; r < rows.length; r++) {
    const row = rows[r]!;
    const obj: Record<string, unknown> = {};
    let nonEmpty = false;
    const colCount = Array.isArray(opts?.header) ? Math.max(headers.length, row.length) : headers.length;
    for (let c = 0; c < colCount; c++) {
      const key = c < headers.length ? headers[c]! : c === 0 ? "__EMPTY" : `__EMPTY_${c}`;
      let val = row[c];
      if (val === undefined) {
        if (opts?.defval === undefined) {continue;}
        val = opts.defval;
      } else {
        nonEmpty = true;
      }
      obj[key] = val;
    }
    if (nonEmpty || blankrows) {
      out.push(obj);
    }
  }
  return out as Array<T>;
}

function bookNew(): WorkBook {
  return { SheetNames: [], Sheets: {} };
}

function bookAppendSheet(wb: WorkBook, ws: WorkSheet, name?: string): void {
  const finalName = name ?? `Sheet${wb.SheetNames.length + 1}`;
  if (wb.SheetNames.some((n) => n.toLowerCase() === finalName.toLowerCase())) {
    throw new Error(`Worksheet with name "${finalName}" already exists`);
  }
  wb.SheetNames.push(finalName);
  wb.Sheets[finalName] = ws;
}

function asAoaRows(rows: unknown): Array<Array<unknown>> {
  return Array.isArray(rows) ? (rows as Array<Array<unknown>>) : [];
}

export function read(
  data: Uint8Array | ArrayBuffer | Array<number> | string,
  opts?: ReadOptions,
): WorkBook {
  const buf = toUint8Array(data, opts?.type);
  const parsed = workbook.parse(buf, {
    header: false,
    dates: opts?.cellDates ? "date" : "serial",
    formulas: opts?.cellFormula ?? true,
    includeMetadata: true,
    limit: opts?.sheetRows,
  });
  const wb: WorkBook = {
    SheetNames: [],
    Sheets: {},
    Workbook: parsed.date1904 ? { WBProps: { date1904: true } } : undefined,
  };
  for (const sh of parsed.sheets) {
    const ws = aoaToSheet(asAoaRows(sh.rows));
    if (sh.metadata?.merges && sh.metadata.merges.length > 0) {
      ws["!merges"] = sh.metadata.merges.map((m) => ({
        s: { r: m.startRow, c: m.startCol },
        e: { r: m.endRow, c: m.endCol },
      }));
    }
    wb.SheetNames.push(sh.name);
    wb.Sheets[sh.name] = ws;
  }
  return wb;
}

function cellObjToEncodeCell(c: SheetJSCell | undefined): EncodeCell {
  if (!c || (c.v === undefined && !c.f)) {return null;}
  const val: CellValue =
    c.t === "e"
      ? { type: "error", value: String(c.v ?? "#VALUE!") }
      : c.v instanceof Date || typeof c.v === "number" || typeof c.v === "boolean" || typeof c.v === "string"
        ? c.v
        : c.v === undefined || c.v === null
          ? null
          : String(c.v);
  if (c.f) {
    return { formula: c.f, value: val };
  }
  return val;
}

export function write(
  wb: WorkBook,
  opts?: WriteOptions & { evaluate?: boolean },
): Uint8Array | Array<number> | string {
  const sheets: Array<EncodeSheetInput> = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name] ?? {};
    const { r1, c1 } = sheetToGrid(ws);
    const data: Array<Array<EncodeCell>> = [];
    for (let r = 0; r <= r1; r++) {
      const row: Array<EncodeCell> = [];
      for (let c = 0; c <= c1; c++) {
        row.push(cellObjToEncodeCell(ws[encodeCell({ r, c })] as SheetJSCell | undefined));
      }
      data.push(row);
    }
    const merges = Array.isArray(ws["!merges"])
      ? ws["!merges"].map((m) => encodeRange(m))
      : undefined;
    return { name, header: false, data, merges };
  });
  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);
  const out = workbook.bytes(sheets, {
    compressionLevel: opts?.compression ? 6 : 1,
    date1904,
    evaluate: opts?.evaluate,
  });
  if (opts?.type === "array") {
    return Array.from(out);
  }
  if (opts?.type === "base64") {
    if (typeof Buffer !== "undefined") {
      return Buffer.from(out).toString("base64");
    }
    let bin = "";
    for (let i = 0; i < out.length; i++) {bin += String.fromCharCode(out[i]!);}
    return btoa(bin);
  }
  return out;
}

export const utils = {
  decode_cell: decodeCell,
  encode_cell: encodeCell,
  decode_range: decodeRange,
  encode_range: encodeRange,
  aoa_to_sheet: aoaToSheet,
  json_to_sheet: jsonToSheet,
  sheet_to_json: sheetToJson,
  book_new: bookNew,
  book_append_sheet: bookAppendSheet,
};

export default {
  read,
  write,
  utils,
};
