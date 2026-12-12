import type { CellValue, EncodeInput, Workbook, WorkbookEncodeInput } from "../types";

export type FormulaErrorCode =
  | "#NULL!"
  | "#DIV/0!"
  | "#VALUE!"
  | "#REF!"
  | "#NAME?"
  | "#NUM!"
  | "#N/A"
  | "#SPILL!"
  | "#CALC!";

export interface EmptyVal {
  readonly kind: "empty";
}

export interface NumberVal {
  readonly kind: "number";
  readonly value: number;
}

export interface BoolVal {
  readonly kind: "bool";
  readonly value: boolean;
}

export interface StringVal {
  readonly kind: "string";
  readonly value: string;
}

export interface ErrorVal {
  readonly kind: "error";
  readonly code: FormulaErrorCode;
}

export interface ArrayVal {
  readonly kind: "array";
  readonly rows: number;
  readonly cols: number;
  readonly items: Array<FormulaScalar>;
}

export interface LambdaVal {
  readonly kind: "lambda";
  readonly params: ReadonlyArray<string>;
  readonly body: FormulaAST;
  readonly closure: ReadonlyMap<string, FormulaValue>;
  readonly sheet: number;
}

export type FormulaScalar = EmptyVal | NumberVal | BoolVal | StringVal | ErrorVal;
export type FormulaValue = FormulaScalar | ArrayVal | LambdaVal;

export const EMPTY_VAL: EmptyVal = { kind: "empty" };
export const TRUE_VAL: BoolVal = { kind: "bool", value: true };
export const FALSE_VAL: BoolVal = { kind: "bool", value: false };

export function numVal(value: number): NumberVal {
  return { kind: "number", value: Object.is(value, -0) ? 0 : value };
}

export function strVal(value: string): StringVal {
  return { kind: "string", value };
}

export function boolVal(value: boolean): BoolVal {
  return value ? TRUE_VAL : FALSE_VAL;
}

export function errVal(code: FormulaErrorCode): ErrorVal {
  return { kind: "error", code };
}

export function arrVal(rows: number, cols: number, items: Array<FormulaScalar>): ArrayVal {
  return { kind: "array", rows, cols, items };
}

export const EXCEL_MAX_ROWS = 1_048_576;
export const EXCEL_MAX_COLS = 16_384;
export const MAX_ARRAY_CELLS = 1_048_576;
export const MAX_EXCEL_STR_LEN = 32_767;
export const MAX_EVAL_STEPS = 2_000_000;

export interface ParsedSheetRef {
  sheetStart: string;
  sheetEnd?: string;
}

export interface ResolvedRange {
  sheetStart: number;
  sheetEnd: number;
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

export type BinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "^"
  | "&"
  | "="
  | "<>"
  | "<"
  | "<="
  | ">"
  | ">="
  | ":"
  | " ";

export type TableRefQualifier = "#ALL" | "#DATA" | "#HEADERS" | "#TOTALS" | "#THIS ROW";

export interface TableRefSpec {
  readonly qualifiers: ReadonlyArray<TableRefQualifier>;
  readonly colStart: string | null;
  readonly colEnd: string | null;
}

export type TrimMode = 1 | 2 | 3;

export type FormulaAST =
  | { readonly type: "lit"; readonly val: FormulaScalar }
  | {
      readonly type: "cell";
      readonly sheet?: ParsedSheetRef;
      readonly row: number;
      readonly col: number;
      readonly rowDelta?: number;
    }
  | {
      readonly type: "range";
      readonly sheet?: ParsedSheetRef;
      readonly r0: number;
      readonly c0: number;
      readonly r1: number;
      readonly c1: number;
      readonly r0Delta?: number;
      readonly r1Delta?: number;
      readonly trimMode?: TrimMode;
    }
  | { readonly type: "name"; readonly name: string; readonly sheet?: ParsedSheetRef }
  | { readonly type: "tableRef"; readonly tableName: string | null; readonly spec: TableRefSpec }
  | { readonly type: "unary"; readonly op: "+" | "-" | "@"; readonly arg: FormulaAST }
  | { readonly type: "percent"; readonly arg: FormulaAST }
  | { readonly type: "spill"; readonly target: FormulaAST }
  | { readonly type: "union"; readonly items: Array<FormulaAST> }
  | {
      readonly type: "binary";
      readonly op: BinaryOp;
      readonly left: FormulaAST;
      readonly right: FormulaAST;
      readonly trimMode?: TrimMode;
    }
  | { readonly type: "call"; readonly fn: string; readonly args: Array<FormulaAST> }
  | { readonly type: "invoke"; readonly callee: FormulaAST; readonly args: Array<FormulaAST> }
  | { readonly type: "array"; readonly rows: Array<Array<FormulaAST>> };

export interface FormulaEngineOptions {
  /** Override date1904 epoch when passing non-XLSX inputs. */
  date1904?: boolean;
  /** Dates representation on materialized values ("date" default, "iso", "serial"). */
  dates?: "date" | "iso" | "serial";
  /** Keep `{ formula, value }` wrappers in `evaluateWorkbook()` (default: false -> scalar values). */
  formulas?: boolean;
}

export interface CellCoord {
  readonly sheet: number;
  readonly sheetName: string;
  readonly row: number;
  readonly col: number;
}

export interface SpillRange {
  readonly sheet: number;
  readonly r0: number;
  readonly c0: number;
  readonly r1: number;
  readonly c1: number;
}

export interface FormulaEngine {
  readonly sheetNames: ReadonlyArray<string>;
  readonly date1904: boolean;
  getCell: (sheet: number | string, row: number, col: number) => CellValue;
  setCell: (sheet: number | string, row: number, col: number, value: CellValue) => void;
  recalculate: () => void;
  getSheetValues: (sheet: number | string, includeFormulas?: boolean) => Array<Array<CellValue>>;
  getPrecedents: (sheet: number | string, row: number, col: number) => Array<CellCoord>;
  getDependents: (sheet: number | string, row: number, col: number) => Array<CellCoord>;
  getSpillRange: (sheet: number | string, row: number, col: number) => SpillRange | null;
  toBytes: (options?: { compressionLevel?: number; strings?: "shared" | "inline" }) => Uint8Array;
  toWorkbook: (options?: { formulas?: boolean }) => Workbook;
}

export type EngineSource = Uint8Array | ArrayBuffer | EncodeInput | WorkbookEncodeInput;
