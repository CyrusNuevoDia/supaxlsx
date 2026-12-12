import { XLSXFormatError } from "../errors";
import { BooleanColumn, StringColumn } from "../types";
import type {
  CellStyle,
  CellValue,
  ColWidthInfo,
  EncodeCell,
  EncodeOptions,
  EncodeSheetData,
  EncodeSheetInput,
  FreezePane,
  StyledCellInput,
  WorkbookEncodeInput,
  WorkbookSheetInput,
  XLSXColumnarResult,
} from "../types";
import { assertNoLoneSurrogates, escapeXMLText } from "../xml/entities";
import { WASM_ENCODE_MAX_F64S, getWasmEncoder } from "../xml/wasm-simd";
import { crc32Update } from "../zip/crc32";
import { deflateRawBlockSync, getNodeZlib } from "../zip/deflate";
import { ZipStreamWriter } from "../zip/writer";
import { colIndexToLetters, formatCellRef } from "./cell-ref";
import { dateToSerial } from "./dates";
import { SharedStringsBuilder } from "./shared-strings";
import { StylesBuilder } from "./styles";

const utf8Encoder = new TextEncoder();
const INVALID_SHEET_NAME_RE = /[\\/?*[\]:]/;

export function validateSheetName(name: string): void {
  if (name.length === 0 || name.length > 31 || INVALID_SHEET_NAME_RE.test(name)) {
    throw new XLSXFormatError(`Invalid worksheet name: ${JSON.stringify(name)}`);
  }
}

export function validateSheetNames(names: ReadonlyArray<string>): void {
  const seen = new Set<string>();
  for (const name of names) {
    validateSheetName(name);
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new XLSXFormatError(`Duplicate worksheet name: ${JSON.stringify(name)}`);
    }
    seen.add(lower);
  }
}

interface NormalizedSheet {
  name: string;
  headers: Array<string> | null;
  rows: Array<Array<EncodeCell>>;
  objectRows: ReadonlyArray<Record<string, EncodeCell>> | null;
  isColumnar: boolean;
  colKeys: Array<string>;
  colVectors: Array<Float64Array | StringColumn | BooleanColumn | ReadonlyArray<EncodeCell>>;
  colRowCount: number;
  colWidths?: ReadonlyArray<number | ColWidthInfo>;
  freezePane?: FreezePane;
  autoFilter?: string | boolean;
  merges?: ReadonlyArray<string>;
  styles?: Record<string, CellStyle>;
  defaultStyle?: CellStyle;
}

function isStyledCell(v: EncodeCell | null | undefined): v is StyledCellInput {
  return (
    v !== null &&
    v !== undefined &&
    typeof v === "object" &&
    !(v instanceof Date) &&
    "value" in v &&
    !("type" in v && (v as { type: unknown }).type === "error") &&
    !("formula" in v && Object.keys(v).length === 2)
  );
}

function isErrorCell(v: EncodeCell | null | undefined): v is { type: "error"; value: string } {
  return (
    v !== null &&
    v !== undefined &&
    typeof v === "object" &&
    "type" in v &&
    v.type === "error"
  );
}

function isFormulaCell(v: EncodeCell | null | undefined): v is { formula: string; value: CellValue } {
  return (
    v !== null &&
    v !== undefined &&
    typeof v === "object" &&
    !(v instanceof Date) &&
    "formula" in v &&
    !("value" in v && "style" in v) &&
    typeof v.formula === "string"
  );
}

function isColumnarData(
  data: EncodeSheetData,
): data is Record<string, Float64Array | ReadonlyArray<EncodeCell>> | XLSXColumnarResult {
  return !Array.isArray(data) && typeof data === "object" && data !== null;
}

function normalizeSheet(
  spec: EncodeSheetInput,
  defaultHeader: boolean | ReadonlyArray<string> | undefined,
): NormalizedSheet {
  const name = spec.name ?? "Sheet1";
  const headerOpt = spec.header ?? defaultHeader;

  if (isColumnarData(spec.data)) {
    const colData = spec.data;
    const colKeys = Object.keys(colData);
    const colVectors: Array<Float64Array | StringColumn | BooleanColumn | ReadonlyArray<EncodeCell>> =
      colKeys.map((k) => colData[k]!);
    let maxRows = 0;
    for (const v of colVectors) {
      if (v.length > maxRows) {maxRows = v.length;}
    }
    const headers =
      headerOpt === false
        ? null
        : Array.isArray(headerOpt)
          ? Array.from(headerOpt)
          : colKeys;
    return {
      name,
      headers,
      rows: [],
      objectRows: null,
      isColumnar: true,
      colKeys,
      colVectors,
      colRowCount: maxRows,
      colWidths: spec.colWidths,
      freezePane: spec.freezePane,
      autoFilter: spec.autoFilter,
      merges: spec.merges,
      styles: spec.styles,
      defaultStyle: spec.defaultStyle,
    };
  }

  const inputRows = spec.data;
  if (inputRows.length === 0) {
    const headers = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
    return {
      name,
      headers,
      rows: [],
      objectRows: null,
      isColumnar: false,
      colKeys: [],
      colVectors: [],
      colRowCount: 0,
      colWidths: spec.colWidths,
      freezePane: spec.freezePane,
      autoFilter: spec.autoFilter,
      merges: spec.merges,
      styles: spec.styles,
      defaultStyle: spec.defaultStyle,
    };
  }

  const first = inputRows[0]!;
  if (Array.isArray(first)) {
    const headers = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
    return {
      name,
      headers,
      rows: inputRows as Array<Array<EncodeCell>>,
      objectRows: null,
      isColumnar: false,
      colKeys: [],
      colVectors: [],
      colRowCount: inputRows.length,
      colWidths: spec.colWidths,
      freezePane: spec.freezePane,
      autoFilter: spec.autoFilter,
      merges: spec.merges,
      styles: spec.styles,
      defaultStyle: spec.defaultStyle,
    };
  }

  // Array of objects: stream directly from inputRows without copying into a 2D array
  const keySet = new Set<string>();
  const keys: Array<string> = [];
  if (headerOpt !== undefined && typeof headerOpt !== "boolean") {
    for (const h of headerOpt) {
      if (!keySet.has(h)) {
        keySet.add(h);
        keys.push(h);
      }
    }
  } else {
    for (let r = 0; r < inputRows.length; r++) {
      const obj = inputRows[r] as Record<string, EncodeCell>;
      for (const k in obj) {
        if (Object.hasOwn(obj, k) && !keySet.has(k)) {
          keySet.add(k);
          keys.push(k);
        }
      }
    }
  }

  return {
    name,
    headers: headerOpt === false ? null : keys,
    rows: [],
    objectRows: inputRows as ReadonlyArray<Record<string, EncodeCell>>,
    isColumnar: false,
    colKeys: keys,
    colVectors: [],
    colRowCount: inputRows.length,
    colWidths: spec.colWidths,
    freezePane: spec.freezePane,
    autoFilter: spec.autoFilter,
    merges: spec.merges,
    styles: spec.styles,
    defaultStyle: spec.defaultStyle,
  };
}

function toEncodeSheetInput(spec: WorkbookSheetInput, idx: number): EncodeSheetInput {
  if ("data" in spec) {
    return { name: spec.name ?? `Sheet${idx + 1}`, ...spec };
  }
  const meta = spec.metadata;
  return {
    name: spec.name ?? `Sheet${idx + 1}`,
    data: spec.rows,
    header: spec.header,
    colWidths: spec.colWidths ?? meta?.colWidths,
    freezePane: spec.freezePane ?? meta?.freezePane,
    autoFilter: spec.autoFilter ?? meta?.autoFilter,
    merges: spec.merges ?? (meta?.merges ? meta.merges.map((m) => m.ref) : undefined),
    styles: spec.styles,
    defaultStyle: spec.defaultStyle,
  };
}

export function normalizeSingleSheetInput(
  input: EncodeSheetData,
  options?: EncodeOptions,
): NormalizedSheet {
  return normalizeSheet(
    {
      name: options?.sheetName ?? "Sheet1",
      data: input,
      header: options?.header,
      colWidths: options?.colWidths,
      freezePane: options?.freezePane,
      autoFilter: options?.autoFilter,
      merges: options?.merges,
    },
    options?.header,
  );
}

export interface NormalizedWorkbookEncode {
  sheets: Array<NormalizedSheet>;
  date1904: boolean;
}

export function normalizeWorkbookEncodeInput(
  input: WorkbookEncodeInput,
  options?: EncodeOptions,
): NormalizedWorkbookEncode {
  const isObj = !Array.isArray(input) && "sheets" in input;
  const rawSheets = isObj ? input.sheets : (input as ReadonlyArray<WorkbookSheetInput>);
  const date1904 = options?.date1904 ?? (isObj ? (input.date1904 ?? false) : false);
  const sheets = rawSheets.map((s, idx) =>
    normalizeSheet(toEncodeSheetInput(s, idx), options?.header),
  );
  return { sheets, date1904 };
}

export interface XMLChunkBufferOptions {
  /** If false, `flush()` passes a zero-copy subarray view (safe only when `flushFn` consumes synchronously). Default true. */
  copyOnFlush?: boolean;
  /** Optional pool of reusable backing `Uint8Array`s for async consumers; `flush()` swaps out `buf` and acquires a pooled buffer. */
  bufferPool?: Array<Uint8Array>;
}

/** Fast chunked ASCII/UTF-8 XML buffer writer avoiding giant string arrays. */
export class XMLChunkBuffer {
  private buf: Uint8Array;
  private pos = 0;
  private readonly defaultCap: number;
  private readonly flushFn: (chunk: Uint8Array) => void;
  private readonly copyOnFlush: boolean;
  private readonly bufferPool: Array<Uint8Array> | null;

  constructor(
    flushFn: (chunk: Uint8Array) => void,
    capacity = 512 * 1024,
    options?: XMLChunkBufferOptions,
  ) {
    this.defaultCap = capacity;
    this.copyOnFlush = options?.copyOnFlush ?? true;
    this.bufferPool = options?.bufferPool ?? null;
    this.buf = this.bufferPool?.pop() ?? new Uint8Array(capacity);
    this.flushFn = flushFn;
  }

  private ensure(bytes: number): void {
    if (this.pos + bytes <= this.buf.length) {return;}
    this.flush();
    if (bytes > this.buf.length) {
      this.buf = new Uint8Array(bytes + 65_536);
    }
  }

  writeBytes(bytes: Uint8Array): void {
    if (bytes.length === 0) {return;}
    if (this.pos + bytes.length <= this.buf.length) {
      this.buf.set(bytes, this.pos);
      this.pos += bytes.length;
      return;
    }
    this.flush();
    if (bytes.length >= 65_536) {
      this.flushFn(this.copyOnFlush ? bytes.slice() : bytes);
      return;
    }
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  writeAscii(s: string): void {
    const len = s.length;
    this.ensure(len);
    for (let i = 0; i < len; i++) {
      this.buf[this.pos++] = s.charCodeAt(i);
    }
  }

  writeUtf8(s: string): void {
    const len = s.length;
    let ascii = true;
    for (let i = 0; i < len; i++) {
      if (s.charCodeAt(i) >= 0x80) {
        ascii = false;
        break;
      }
    }
    if (ascii) {
      this.writeAscii(s);
      return;
    }
    assertNoLoneSurrogates(s);
    const encoded = utf8Encoder.encode(s);
    this.ensure(encoded.length);
    this.buf.set(encoded, this.pos);
    this.pos += encoded.length;
  }

  writeUint(n: number): void {
    let v = n >>> 0;
    this.ensure(12);
    if (v < 10) {
      this.buf[this.pos++] = 48 + v;
      return;
    }
    let len = 0;
    let tmp = v;
    while (tmp > 0) {
      len++;
      tmp = Math.floor(tmp / 10);
    }
    let idx = this.pos + len - 1;
    while (v > 0) {
      const q = Math.floor(v / 10);
      this.buf[idx--] = 48 + (v - q * 10);
      v = q;
    }
    this.pos += len;
  }

  writeCellRef(rowIdx: number, colIdx: number): void {
    const colStr = colIndexToLetters(colIdx);
    const colLen = colStr.length;
    this.ensure(colLen + 10);
    for (let i = 0; i < colLen; i++) {
      this.buf[this.pos++] = colStr.charCodeAt(i);
    }
    this.writeUint(rowIdx + 1);
  }

  flush(): void {
    if (this.pos > 0) {
      const len = this.pos;
      this.pos = 0;
      if (this.bufferPool) {
        const out = this.buf.subarray(0, len);
        this.buf = this.bufferPool.pop() ?? new Uint8Array(this.defaultCap);
        this.flushFn(out);
      } else if (this.copyOnFlush) {
        this.flushFn(this.buf.slice(0, len));
      } else {
        this.flushFn(this.buf.subarray(0, len));
      }
    }
  }
}

export function encodeCellXML(
  out: XMLChunkBuffer,
  rowIdx: number,
  colIdx: number,
  rawCell: EncodeCell,
  date1904: boolean,
  styles: StylesBuilder,
  sst: SharedStringsBuilder | null,
  defaultStyleIdx: number,
): void {
  let val: EncodeCell | undefined = rawCell;
  let styleIdx = defaultStyleIdx;
  let formula: string | undefined;

  if (isStyledCell(rawCell)) {
    val = rawCell.value;
    if (rawCell.style) {styleIdx = styles.internStyle(rawCell.style);}
    formula = rawCell.formula;
  } else if (isFormulaCell(rawCell)) {
    formula = rawCell.formula;
    val = rawCell.value;
  }

  if (val === null || val === undefined) {
    if (formula !== undefined) {
      out.writeAscii('<c r="');
      out.writeCellRef(rowIdx, colIdx);
      out.writeAscii('"');
      if (styleIdx > 0) {
        out.writeAscii(' s="');
        out.writeUint(styleIdx);
        out.writeAscii('"');
      }
      out.writeAscii("><f>");
      out.writeUtf8(escapeXMLText(formula, false));
      out.writeAscii("</f></c>");
    } else if (styleIdx > 0) {
      out.writeAscii('<c r="');
      out.writeCellRef(rowIdx, colIdx);
      out.writeAscii('" s="');
      out.writeUint(styleIdx);
      out.writeAscii('"/>');
    }
    return;
  }

  if (typeof val === "number" && formula === undefined && styleIdx === 0 && Number.isFinite(val)) {
    out.writeAscii('<c r="');
    out.writeCellRef(rowIdx, colIdx);
    out.writeAscii('"><v>');
    out.writeAscii(String(val));
    out.writeAscii("</v></c>");
    return;
  }

  const ref = formatCellRef(rowIdx, colIdx);
  const fXml = formula !== undefined ? `<f>${escapeXMLText(formula, false)}</f>` : "";

  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      const errCode = Number.isNaN(val) ? "#NUM!" : "#DIV/0!";
      out.writeUtf8(`<c r="${ref}"${styleIdx > 0 ? ` s="${styleIdx}"` : ""} t="e">${fXml}<v>${errCode}</v></c>`);
      return;
    }
    out.writeUtf8(`<c r="${ref}"${styleIdx > 0 ? ` s="${styleIdx}"` : ""}>${fXml}<v>${val}</v></c>`);
    return;
  }

  if (typeof val === "boolean") {
    out.writeUtf8(`<c r="${ref}"${styleIdx > 0 ? ` s="${styleIdx}"` : ""} t="b">${fXml}<v>${val ? "1" : "0"}</v></c>`);
    return;
  }

  if (val instanceof Date) {
    const sIdx = styleIdx > 0 ? styleIdx : styles.dateXfIndex;
    const serial = dateToSerial(val, date1904);
    out.writeUtf8(`<c r="${ref}" s="${sIdx}">${fXml}<v>${serial}</v></c>`);
    return;
  }

  if (isErrorCell(val)) {
    out.writeUtf8(`<c r="${ref}"${styleIdx > 0 ? ` s="${styleIdx}"` : ""} t="e">${fXml}<v>`);
    out.writeUtf8(escapeXMLText(val.value, false));
    out.writeAscii("</v></c>");
    return;
  }

  const str = String(val);
  if (formula !== undefined) {
    out.writeUtf8(`<c r="${ref}"${styleIdx > 0 ? ` s="${styleIdx}"` : ""} t="str">${fXml}<v>`);
    out.writeUtf8(escapeXMLText(str, true));
    out.writeAscii("</v></c>");
    return;
  }

  if (sst) {
    const idx = sst.intern(str);
    out.writeAscii('<c r="');
    out.writeCellRef(rowIdx, colIdx);
    out.writeAscii('"');
    if (styleIdx > 0) {
      out.writeAscii(' s="');
      out.writeUint(styleIdx);
      out.writeAscii('"');
    }
    out.writeAscii(' t="s"><v>');
    out.writeUint(idx);
    out.writeAscii("</v></c>");
  } else {
    const escaped = escapeXMLText(str, true);
    const needsPreserve =
      str.length > 0 &&
      (str.charCodeAt(0) <= 32 || str.charCodeAt(str.length - 1) <= 32 || str.includes("\n"));
    out.writeAscii('<c r="');
    out.writeCellRef(rowIdx, colIdx);
    out.writeAscii('"');
    if (styleIdx > 0) {
      out.writeAscii(' s="');
      out.writeUint(styleIdx);
      out.writeAscii('"');
    }
    out.writeAscii(' t="inlineStr"><is><t');
    if (needsPreserve) {
      out.writeAscii(' xml:space="preserve"');
    }
    out.writeAscii(">");
    out.writeUtf8(escaped);
    out.writeAscii("</t></is></c>");
  }
}

function buildWorksheetBytes(
  sheet: NormalizedSheet,
  date1904: boolean,
  styles: StylesBuilder,
  sst: SharedStringsBuilder | null,
  hyperlinksOut: Array<{ rId: string; target: string }>,
): Uint8Array {
  const chunks: Array<Uint8Array> = [];
  const out = new XMLChunkBuffer((c) => chunks.push(c));
  writeWorksheetToBuffer(out, sheet, date1904, styles, sst, hyperlinksOut);
  out.flush();

  let total = 0;
  for (const c of chunks) {total += c.length;}
  const result = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    result.set(c, pos);
    pos += c.length;
  }
  return result;
}

export interface WorksheetHeadInfo {
  xmlRow: number;
  maxCols: number;
}

export function writeWorksheetHeadToBuffer(
  out: XMLChunkBuffer,
  sheet: NormalizedSheet,
  date1904: boolean,
  styles: StylesBuilder,
  sst: SharedStringsBuilder | null,
  defaultStyleIdx: number,
): WorksheetHeadInfo {
  out.writeAscii('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n');
  out.writeAscii(
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
  );

  if (sheet.freezePane && (sheet.freezePane.row > 0 || sheet.freezePane.col > 0)) {
    const topLeft = formatCellRef(sheet.freezePane.row, sheet.freezePane.col);
    const activePane =
      sheet.freezePane.row > 0 && sheet.freezePane.col > 0
        ? "bottomRight"
        : sheet.freezePane.row > 0
          ? "bottomLeft"
          : "topRight";
    out.writeAscii("<sheetViews><sheetView workbookViewId=\"0\">");
    out.writeAscii(
      `<pane${sheet.freezePane.col > 0 ? ` xSplit="${sheet.freezePane.col}"` : ""}${
        sheet.freezePane.row > 0 ? ` ySplit="${sheet.freezePane.row}"` : ""
      } topLeftCell="${topLeft}" activePane="${activePane}" state="frozen"/>`,
    );
    out.writeAscii("</sheetView></sheetViews>");
  }

  if (sheet.colWidths && sheet.colWidths.length > 0) {
    out.writeAscii("<cols>");
    for (let i = 0; i < sheet.colWidths.length; i++) {
      const cw = sheet.colWidths[i]!;
      if (typeof cw === "number") {
        out.writeAscii(`<col min="${i + 1}" max="${i + 1}" width="${cw}" customWidth="1"/>`);
      } else {
        out.writeAscii(
          `<col min="${cw.min}" max="${cw.max}" width="${cw.width}"${
            cw.customWidth !== false ? ' customWidth="1"' : ""
          }/>`,
        );
      }
    }
    out.writeAscii("</cols>");
  }

  out.writeAscii("<sheetData>");
  let xmlRow = 0;
  const maxCols = sheet.headers ? sheet.headers.length : 0;

  if (sheet.headers && sheet.headers.length > 0) {
    out.writeAscii(`<row r="${xmlRow + 1}">`);
    for (let c = 0; c < sheet.headers.length; c++) {
      encodeCellXML(out, xmlRow, c, sheet.headers[c]!, date1904, styles, sst, defaultStyleIdx);
    }
    out.writeAscii("</row>");
    xmlRow++;
  }
  return { xmlRow, maxCols };
}

export function writeWorksheetTailToBuffer(
  out: XMLChunkBuffer,
  sheet: NormalizedSheet,
  maxCols: number,
  xmlRow: number,
  hyperlinkCells: ReadonlyArray<{ ref: string; rId: string }>,
): void {
  out.writeAscii("</sheetData>");

  if (sheet.autoFilter) {
    const afRef =
      typeof sheet.autoFilter === "string"
        ? sheet.autoFilter
        : `A1:${colIndexToLetters(Math.max(0, maxCols - 1))}${Math.max(1, xmlRow)}`;
    out.writeUtf8(`<autoFilter ref="${escapeXMLText(afRef, false)}"/>`);
  }

  if (sheet.merges && sheet.merges.length > 0) {
    out.writeAscii(`<mergeCells count="${sheet.merges.length}">`);
    for (const m of sheet.merges) {
      out.writeUtf8(`<mergeCell ref="${escapeXMLText(m, false)}"/>`);
    }
    out.writeAscii("</mergeCells>");
  }

  if (hyperlinkCells.length > 0) {
    out.writeAscii(`<hyperlinks>`);
    for (const hl of hyperlinkCells) {
      out.writeAscii(`<hyperlink ref="${hl.ref}" r:id="${hl.rId}"/>`);
    }
    out.writeAscii("</hyperlinks>");
  }

  out.writeAscii("</worksheet>");
}

export function writeWorksheetToBuffer(
  out: XMLChunkBuffer,
  sheet: NormalizedSheet,
  date1904: boolean,
  styles: StylesBuilder,
  sst: SharedStringsBuilder | null,
  hyperlinksOut: Array<{ rId: string; target: string }>,
): void {
  const defaultStyleIdx = sheet.defaultStyle ? styles.internStyle(sheet.defaultStyle) : 0;
  let { xmlRow, maxCols } = writeWorksheetHeadToBuffer(
    out,
    sheet,
    date1904,
    styles,
    sst,
    defaultStyleIdx,
  );

  const hyperlinkCells: Array<{ ref: string; rId: string }> = [];
  const checkHyperlink = (r: number, c: number, cell: EncodeCell): void => {
    if (isStyledCell(cell) && cell.hyperlink) {
      const rId = `rId${hyperlinksOut.length + 1}`;
      hyperlinksOut.push({ rId, target: cell.hyperlink });
      hyperlinkCells.push({ ref: formatCellRef(r, c), rId });
    }
  };

  if (sheet.isColumnar) {
    const numCols = sheet.colVectors.length;
    if (numCols > maxCols) {maxCols = numCols;}
    const allF64Dense =
      defaultStyleIdx === 0 &&
      numCols > 0 &&
      sheet.colRowCount > 0 &&
      numCols <= 16_384 &&
      sheet.colVectors.every((v) => v instanceof Float64Array && v.length === sheet.colRowCount);
    const wasmEnc = allF64Dense ? getWasmEncoder() : null;
    if (wasmEnc && sheet.colRowCount * numCols >= 64) {
      const batchRows = Math.max(
        1,
        Math.min(8000, Math.floor(12_000 / numCols), Math.floor(WASM_ENCODE_MAX_F64S / numCols)),
      );
      for (let r = 0; r < sheet.colRowCount; r += batchRows) {
        const count = Math.min(batchRows, sheet.colRowCount - r);
        for (let c = 0; c < numCols; c++) {
          const colVec = sheet.colVectors[c] as Float64Array;
          wasmEnc.valsF64.set(colVec.subarray(r, r + count), c * count);
        }
        const nBytes = wasmEnc.encodeNumericGrid(xmlRow, count, numCols, 1);
        out.writeBytes(wasmEnc.outBytes.subarray(0, nBytes));
        xmlRow += count;
      }
    } else {
      for (let r = 0; r < sheet.colRowCount; r++) {
        out.writeAscii(`<row r="${xmlRow + 1}">`);
        for (let c = 0; c < numCols; c++) {
          const vec = sheet.colVectors[c]!;
          let cell: EncodeCell = null;
          if (r < vec.length) {
            if (vec instanceof StringColumn || vec instanceof BooleanColumn) {
              cell = vec.get(r);
            } else {
              cell = vec[r] ?? null;
            }
          }
          checkHyperlink(xmlRow, c, cell);
          encodeCellXML(out, xmlRow, c, cell, date1904, styles, sst, defaultStyleIdx);
        }
        out.writeAscii("</row>");
        xmlRow++;
      }
    }
  } else if (sheet.objectRows !== null) {
    const objRows = sheet.objectRows;
    const keys = sheet.colKeys;
    const numCols = keys.length;
    if (numCols > maxCols) {maxCols = numCols;}
    for (let r = 0; r < objRows.length; r++) {
      const obj = objRows[r]!;
      out.writeAscii('<row r="');
      out.writeUint(xmlRow + 1);
      out.writeAscii('">');
      for (let c = 0; c < numCols; c++) {
        const k = keys[c]!;
        const cell: EncodeCell = Object.hasOwn(obj, k) ? obj[k]! : null;
        checkHyperlink(xmlRow, c, cell);
        encodeCellXML(out, xmlRow, c, cell, date1904, styles, sst, defaultStyleIdx);
      }
      out.writeAscii("</row>");
      xmlRow++;
    }
  } else {
    const firstRowLen = sheet.rows.length > 0 ? sheet.rows[0]!.length : 0;
    const wasmEnc =
      defaultStyleIdx === 0 && sheet.rows.length >= 128 && firstRowLen > 0 && firstRowLen <= 256
        ? getWasmEncoder()
        : null;
    let r = 0;
    if (wasmEnc) {
      const width = firstRowLen;
      if (width > maxCols) {maxCols = width;}
      const batchRows = Math.max(
        1,
        Math.min(8000, Math.floor(12_000 / width), Math.floor(WASM_ENCODE_MAX_F64S / width)),
      );
      const valsF64 = wasmEnc.valsF64;
      while (r < sheet.rows.length) {
        const limit = Math.min(r + batchRows, sheet.rows.length);
        let packed = 0;
        let off = 0;
        let rr = r;
        for (; rr < limit; rr++) {
          const row = sheet.rows[rr]!;
          if (row.length !== width) {break;}
          let allNum = true;
          for (let c = 0; c < width; c++) {
            const cell = row[c];
            if (typeof cell !== "number") {
              allNum = false;
              break;
            }
            valsF64[off + c] = cell;
          }
          if (!allNum) {break;}
          off += width;
          packed++;
        }
        if (packed > 0) {
          const nBytes = wasmEnc.encodeNumericGrid(xmlRow, packed, width, 0);
          out.writeBytes(wasmEnc.outBytes.subarray(0, nBytes));
          xmlRow += packed;
          r += packed;
        }
        if (rr < limit) {
          const row = sheet.rows[rr]!;
          if (row.length > maxCols) {maxCols = row.length;}
          out.writeAscii(`<row r="${xmlRow + 1}">`);
          for (let c = 0; c < row.length; c++) {
            const cell = row[c] ?? null;
            checkHyperlink(xmlRow, c, cell);
            encodeCellXML(out, xmlRow, c, cell, date1904, styles, sst, defaultStyleIdx);
          }
          out.writeAscii("</row>");
          xmlRow++;
          r++;
        }
      }
    } else {
      for (; r < sheet.rows.length; r++) {
        const row = sheet.rows[r]!;
        if (row.length > maxCols) {maxCols = row.length;}
        out.writeAscii(`<row r="${xmlRow + 1}">`);
        for (let c = 0; c < row.length; c++) {
          const cell = row[c] ?? null;
          checkHyperlink(xmlRow, c, cell);
          encodeCellXML(out, xmlRow, c, cell, date1904, styles, sst, defaultStyleIdx);
        }
        out.writeAscii("</row>");
        xmlRow++;
      }
    }
  }

  writeWorksheetTailToBuffer(out, sheet, maxCols, xmlRow, hyperlinkCells);
}

export function buildPackageMetaFiles(
  sheetCount: number,
  sheetNames: ReadonlyArray<string>,
  hasSharedStrings: boolean,
  date1904: boolean,
  sheetHyperlinkRels: ReadonlyArray<Array<{ rId: string; target: string }>>,
): Array<{ path: string; data: Uint8Array }> {
  validateSheetNames(sheetNames);
  const files: Array<{ path: string; data: Uint8Array }> = [];

  // [Content_Types].xml
  let ct =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';
  if (hasSharedStrings) {
    ct +=
      '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>';
  }
  for (let i = 1; i <= sheetCount; i++) {
    ct += `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
  }
  ct += "</Types>";
  files.push({ path: "[Content_Types].xml", data: utf8Encoder.encode(ct) });

  // _rels/.rels
  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    "</Relationships>";
  files.push({ path: "_rels/.rels", data: utf8Encoder.encode(rootRels) });

  // xl/workbook.xml
  let wb =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<workbookPr${date1904 ? ' date1904="1"' : ""}/>` +
    "<sheets>";
  for (let i = 0; i < sheetCount; i++) {
    const sName = escapeXMLText(sheetNames[i]!, false);
    wb += `<sheet name="${sName}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`;
  }
  wb += "</sheets></workbook>";
  files.push({ path: "xl/workbook.xml", data: utf8Encoder.encode(wb) });

  // xl/_rels/workbook.xml.rels
  let wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
  let rId = 1;
  for (let i = 1; i <= sheetCount; i++) {
    wbRels += `<Relationship Id="rId${rId++}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i}.xml"/>`;
  }
  wbRels += `<Relationship Id="rId${rId++}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`;
  if (hasSharedStrings) {
    wbRels += `<Relationship Id="rId${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`;
  }
  wbRels += "</Relationships>";
  files.push({ path: "xl/_rels/workbook.xml.rels", data: utf8Encoder.encode(wbRels) });

  // Sheet hyperlink rels
  for (let i = 0; i < sheetHyperlinkRels.length; i++) {
    const hls = sheetHyperlinkRels[i]!;
    if (hls.length === 0) {continue;}
    let sRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
    for (const hl of hls) {
      sRels += `<Relationship Id="${hl.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXMLText(hl.target, false)}" TargetMode="External"/>`;
    }
    sRels += "</Relationships>";
    files.push({
      path: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`,
      data: utf8Encoder.encode(sRels),
    });
  }

  return files;
}

const EMPTY_U8 = new Uint8Array(0);

interface PrecompressedSheetEntry {
  compChunks: Array<Uint8Array>;
  compSize: number;
  uncompSize: number;
  crc: number;
}

function encodeWorksheetPrecompressedSync(
  sheet: NormalizedSheet,
  date1904: boolean,
  styles: StylesBuilder,
  sst: SharedStringsBuilder | null,
  level: number,
  hyperlinksOut: Array<{ rId: string; target: string }>,
): PrecompressedSheetEntry {
  const compChunks: Array<Uint8Array> = [];
  let compSize = 0;
  let uncompSize = 0;
  let crc = 0;

  const out = new XMLChunkBuffer(
    (chunk) => {
      if (chunk.length === 0) {return;}
      uncompSize += chunk.length;
      crc = crc32Update(crc, chunk);
      const comp = deflateRawBlockSync(chunk, level, false)!;
      compChunks.push(comp);
      compSize += comp.length;
    },
    512 * 1024,
    { copyOnFlush: false },
  );
  writeWorksheetToBuffer(out, sheet, date1904, styles, sst, hyperlinksOut);
  out.flush();

  const tail = deflateRawBlockSync(EMPTY_U8, level, true)!;
  compChunks.push(tail);
  compSize += tail.length;

  return { compChunks, compSize, uncompSize, crc };
}

function encodeNormalizedSheets(
  sheets: ReadonlyArray<NormalizedSheet>,
  date1904: boolean,
  options?: EncodeOptions,
): Uint8Array {
  const stringsMode = options?.strings ?? "shared";
  const level = options?.compressionLevel ?? 1;
  const sst = stringsMode === "inline" ? null : new SharedStringsBuilder();
  const styles = new StylesBuilder();

  const sheetHyperlinks: Array<Array<{ rId: string; target: string }>> = [];
  const canStreamDeflate = level > 0 && getNodeZlib()?.constants !== undefined;

  if (canStreamDeflate) {
    const precompressed: Array<PrecompressedSheetEntry> = [];
    for (let i = 0; i < sheets.length; i++) {
      const hls: Array<{ rId: string; target: string }> = [];
      sheetHyperlinks.push(hls);
      precompressed.push(
        encodeWorksheetPrecompressedSync(sheets[i]!, date1904, styles, sst, level, hls),
      );
    }

    const hasSST = sst !== null && sst.uniqueCount > 0;
    const metaFiles = buildPackageMetaFiles(
      sheets.length,
      sheets.map((s) => s.name),
      hasSST,
      date1904,
      sheetHyperlinks,
    );

    const zip = new ZipStreamWriter({
      compressionLevel: level,
      forceZip64: options?.forceZip64 ?? false,
    });

    for (const mf of metaFiles) {
      zip.writeEntry(mf.path, mf.data);
    }
    zip.writeEntry("xl/styles.xml", styles.buildXML());
    if (hasSST && sst) {
      zip.writeEntry("xl/sharedStrings.xml", sst.buildXML());
    }
    for (let i = 0; i < precompressed.length; i++) {
      const p = precompressed[i]!;
      zip.writePrecompressedChunksEntry(
        `xl/worksheets/sheet${i + 1}.xml`,
        p.compChunks,
        p.compSize,
        p.uncompSize,
        p.crc,
        8,
      );
    }

    return zip.finish();
  }

  const sheetXmls: Array<Uint8Array> = [];
  for (let i = 0; i < sheets.length; i++) {
    const hls: Array<{ rId: string; target: string }> = [];
    sheetHyperlinks.push(hls);
    sheetXmls.push(buildWorksheetBytes(sheets[i]!, date1904, styles, sst, hls));
  }

  const hasSST = sst !== null && sst.uniqueCount > 0;
  const metaFiles = buildPackageMetaFiles(
    sheets.length,
    sheets.map((s) => s.name),
    hasSST,
    date1904,
    sheetHyperlinks,
  );

  const zip = new ZipStreamWriter({
    compressionLevel: level,
    forceZip64: options?.forceZip64 ?? false,
  });

  for (const mf of metaFiles) {
    zip.writeEntry(mf.path, mf.data);
  }
  zip.writeEntry("xl/styles.xml", styles.buildXML());
  if (hasSST && sst) {
    zip.writeEntry("xl/sharedStrings.xml", sst.buildXML());
  }
  for (let i = 0; i < sheetXmls.length; i++) {
    zip.writeEntry(`xl/worksheets/sheet${i + 1}.xml`, sheetXmls[i]!);
  }

  return zip.finish();
}

export function encodeSingleSheetSync(input: EncodeSheetData, options?: EncodeOptions): Uint8Array {
  const sheet = normalizeSingleSheetInput(input, options);
  return encodeNormalizedSheets([sheet], options?.date1904 ?? false, options);
}

export function encodeWorkbookSync(input: WorkbookEncodeInput, options?: EncodeOptions): Uint8Array {
  const { sheets, date1904 } = normalizeWorkbookEncodeInput(input, options);
  return encodeNormalizedSheets(sheets, date1904, options);
}
