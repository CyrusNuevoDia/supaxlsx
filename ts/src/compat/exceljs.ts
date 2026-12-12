import { colIndexToLetters, parseCellRef } from "../ooxml/cell-ref";
import { workbook } from "../sync";
import type { CellValue, EncodeCell, EncodeSheetInput } from "../types";

export interface ExcelJSFormulaValue {
  formula: string;
  result?: unknown;
}

export interface ExcelJSRichTextRun {
  text: string;
  font?: Record<string, unknown>;
}

export type ExcelJSCellValue =
  | string
  | number
  | boolean
  | Date
  | null
  | undefined
  | ExcelJSFormulaValue
  | { error: string }
  | { richText: Array<ExcelJSRichTextRun> };

export class Cell {
  readonly row: number;
  readonly col: number;
  readonly address: string;
  private readonly sheet: Worksheet;

  constructor(sheet: Worksheet, row: number, col: number) {
    this.sheet = sheet;
    this.row = row;
    this.col = col;
    this.address = `${colIndexToLetters(col - 1)}${row}`;
  }

  get value(): ExcelJSCellValue {
    return this.sheet._getRawValue(this.row, this.col);
  }

  set value(v: ExcelJSCellValue) {
    this.sheet._setRawValue(this.row, this.col, v);
  }

  get formula(): string | undefined {
    const v = this.value;
    if (v && typeof v === "object" && "formula" in v) {
      return v.formula;
    }
    return undefined;
  }

  get result(): unknown {
    const v = this.value;
    if (v && typeof v === "object" && "formula" in v) {
      return v.result;
    }
    return v;
  }
}

export class Row {
  readonly number: number;
  private readonly sheet: Worksheet;

  constructor(sheet: Worksheet, number: number) {
    this.sheet = sheet;
    this.number = number;
  }

  get values(): Array<ExcelJSCellValue> {
    const rowArr = this.sheet._getRowArray(this.number);
    if (!rowArr) {return [];}
    const out: Array<ExcelJSCellValue> = [];
    out[0] = undefined;
    for (let c = 0; c < rowArr.length; c++) {
      if (rowArr[c] !== undefined && rowArr[c] !== null) {
        out[c + 1] = rowArr[c];
      }
    }
    return out;
  }

  set values(vals: Array<ExcelJSCellValue>) {
    // ExcelJS sets index 1..N when 1-based sparse array or array passed
    const existing = this.sheet._getRowArray(this.number);
    const prevLen = existing ? existing.length : 0;
    const startIdx = vals.length > 0 && vals[0] === undefined ? 1 : 0;
    const newLen = Math.max(0, vals.length - startIdx);
    for (let i = startIdx; i < vals.length; i++) {
      this.sheet._setRawValue(this.number, i - startIdx + 1, vals[i]);
    }
    for (let c = newLen + 1; c <= prevLen; c++) {
      this.sheet._setRawValue(this.number, c, undefined);
    }
  }

  getCell(col: number): Cell {
    return new Cell(this.sheet, this.number, col);
  }

  eachCell(
    optOrCb: { includeEmpty?: boolean } | ((cell: Cell, colNumber: number) => void),
    maybeCb?: (cell: Cell, colNumber: number) => void,
  ): void {
    const includeEmpty = typeof optOrCb === "object" ? Boolean(optOrCb.includeEmpty) : false;
    const cb = typeof optOrCb === "function" ? optOrCb : maybeCb!;
    const rowArr = this.sheet._getRowArray(this.number) ?? [];
    const maxC = includeEmpty ? Math.max(rowArr.length, this.sheet.columnCount) : rowArr.length;
    for (let c = 1; c <= maxC; c++) {
      const val = rowArr[c - 1];
      if (!includeEmpty && (val === undefined || val === null)) {continue;}
      cb(new Cell(this.sheet, this.number, c), c);
    }
  }
}

export class Worksheet {
  readonly id: number;
  name: string;
  private rowsData: Array<Array<ExcelJSCellValue> | undefined> = [];
  private maxRowIdx = 0;
  private maxColIdx = 0;

  constructor(id: number, name: string) {
    this.id = id;
    this.name = name;
  }

  get rowCount(): number {
    return this.maxRowIdx;
  }

  get columnCount(): number {
    return this.maxColIdx;
  }

  get actualRowCount(): number {
    let cnt = 0;
    for (let r = 1; r <= this.maxRowIdx; r++) {
      const row = this.rowsData[r - 1];
      if (row && row.some((v) => v !== undefined && v !== null)) {cnt++;}
    }
    return cnt;
  }

  _getRowArray(rowNum: number): Array<ExcelJSCellValue> | undefined {
    return this.rowsData[rowNum - 1];
  }

  _getRawValue(rowNum: number, colNum: number): ExcelJSCellValue {
    return this.rowsData[rowNum - 1]?.[colNum - 1] ?? null;
  }

  _setRawValue(rowNum: number, colNum: number, val: ExcelJSCellValue): void {
    if (rowNum < 1 || colNum < 1) {return;}
    if (val === null || val === undefined) {
      const row = this.rowsData[rowNum - 1];
      if (row && colNum - 1 < row.length) {
        row[colNum - 1] = val;
      }
      return;
    }
    let row = this.rowsData[rowNum - 1];
    if (!row) {
      row = [];
      this.rowsData[rowNum - 1] = row;
    }
    row[colNum - 1] = val;
    if (rowNum > this.maxRowIdx) {this.maxRowIdx = rowNum;}
    if (colNum > this.maxColIdx) {this.maxColIdx = colNum;}
  }

  getRow(rowNumber: number): Row {
    return new Row(this, rowNumber);
  }

  getCell(rowOrRef: number | string, col?: number): Cell {
    if (typeof rowOrRef === "string") {
      const { row, col: c } = parseCellRef(rowOrRef.replaceAll("$", ""));
      return new Cell(this, row + 1, c + 1);
    }
    return new Cell(this, rowOrRef, col ?? 1);
  }

  addRow(values: Array<ExcelJSCellValue>): Row {
    const r = this.maxRowIdx + 1;
    for (let c = 0; c < values.length; c++) {
      this._setRawValue(r, c + 1, values[c]);
    }
    return new Row(this, r);
  }

  addRows(rows: Array<Array<ExcelJSCellValue>>): Array<Row> {
    return rows.map((r) => this.addRow(r));
  }

  eachRow(
    optOrCb: { includeEmpty?: boolean } | ((row: Row, rowNumber: number) => void),
    maybeCb?: (row: Row, rowNumber: number) => void,
  ): void {
    const includeEmpty = typeof optOrCb === "object" ? Boolean(optOrCb.includeEmpty) : false;
    const cb = typeof optOrCb === "function" ? optOrCb : maybeCb!;
    for (let r = 1; r <= this.maxRowIdx; r++) {
      const arr = this.rowsData[r - 1];
      if (!includeEmpty && (!arr || arr.every((v) => v === undefined || v === null))) {continue;}
      cb(new Row(this, r), r);
    }
  }
}

function fromSupaCell(c: CellValue): ExcelJSCellValue {
  if (c === null || typeof c !== "object" || c instanceof Date) {
    return c;
  }
  if ("formula" in c) {
    return { formula: c.formula, result: fromSupaCell(c.value) };
  }
  if ("type" in c && c.type === "error") {
    return { error: c.value };
  }
  return null;
}

function toSupaCell(v: ExcelJSCellValue): EncodeCell {
  if (v === null || v === undefined) {return null;}
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v instanceof Date) {
    return v;
  }
  if (typeof v === "object") {
    if ("richText" in v && Array.isArray((v as { richText: unknown }).richText)) {
      const parts = (v as { richText: Array<{ text?: unknown }> }).richText;
      return parts.map((p) => (typeof p?.text === "string" ? p.text : String(p?.text ?? ""))).join("");
    }
    if ("formula" in v) {
      return {
        formula: v.formula,
        value: toSupaCell(v.result as ExcelJSCellValue) as CellValue,
      };
    }
    if ("error" in v) {
      return { type: "error", value: v.error };
    }
  }
  return String(v);
}

function asCellGrid(rows: unknown): Array<Array<CellValue> | undefined> {
  return Array.isArray(rows) ? (rows as Array<Array<CellValue> | undefined>) : [];
}

export interface ExcelJSWorkbookProperties {
  date1904?: boolean;
}

export class Workbook {
  worksheets: Array<Worksheet> = [];
  properties: ExcelJSWorkbookProperties = {};
  readonly xlsx: {
    load: (data: Uint8Array | ArrayBuffer) => Promise<Workbook>;
    writeBuffer: (opts?: { evaluate?: boolean }) => Promise<Uint8Array>;
  };

  constructor() {
    this.xlsx = {
      load: async (data: Uint8Array | ArrayBuffer): Promise<Workbook> => {
        const buf = data instanceof Uint8Array ? data : new Uint8Array(data);
        const parsed = workbook.parse(buf, { header: false, formulas: true });
        this.properties.date1904 = parsed.date1904;
        this.worksheets = [];
        for (const sh of parsed.sheets) {
          const ws = this.addWorksheet(sh.name);
          const aoa = asCellGrid(sh.rows);
          for (let r = 0; r < aoa.length; r++) {
            const row = aoa[r];
            if (!row) {continue;}
            for (let c = 0; c < row.length; c++) {
              const cv = row[c];
              if (cv !== null && cv !== undefined) {
                ws._setRawValue(r + 1, c + 1, fromSupaCell(cv));
              }
            }
          }
        }
        return this;
      },
      writeBuffer: async (opts?: { evaluate?: boolean }): Promise<Uint8Array> => {
        const sheets: Array<EncodeSheetInput> = this.worksheets.map((ws) => {
          const data: Array<Array<EncodeCell>> = [];
          for (let r = 1; r <= ws.rowCount; r++) {
            const row: Array<EncodeCell> = [];
            for (let c = 1; c <= ws.columnCount; c++) {
              row.push(toSupaCell(ws._getRawValue(r, c)));
            }
            data.push(row);
          }
          return { name: ws.name, header: false, data };
        });
        return workbook.bytes(sheets, {
          evaluate: opts?.evaluate,
          date1904: Boolean(this.properties.date1904),
        });
      },
    };
  }

  addWorksheet(name?: string): Worksheet {
    const id = this.worksheets.length + 1;
    const finalName = name ?? `Sheet${id}`;
    if (this.worksheets.some((w) => w.name.toLowerCase() === finalName.toLowerCase())) {
      throw new Error(`Worksheet name already exists: ${finalName}`);
    }
    const ws = new Worksheet(id, finalName);
    this.worksheets.push(ws);
    return ws;
  }

  getWorksheet(nameOrId?: string | number): Worksheet | undefined {
    if (nameOrId === undefined) {return this.worksheets[0];}
    if (typeof nameOrId === "number") {
      return this.worksheets.find((w) => w.id === nameOrId);
    }
    return this.worksheets.find((w) => w.name === nameOrId);
  }

  eachSheet(cb: (ws: Worksheet, id: number) => void): void {
    for (const ws of this.worksheets) {
      cb(ws, ws.id);
    }
  }
}

export default { Workbook };
