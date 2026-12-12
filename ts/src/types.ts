export type XLSXErrorCode =
  | "#DIV/0!"
  | "#N/A"
  | "#VALUE!"
  | "#REF!"
  | "#NAME?"
  | "#NUM!"
  | "#NULL!"
  | "#GETTING_DATA"
  | "#SPILL!"
  | "#CALC!";

export interface XLSXErrorCell {
  readonly type: "error";
  readonly value: XLSXErrorCode | string;
}

export interface XLSXFormulaCell {
  readonly formula: string;
  readonly value: CellValue;
}

export type CellValue =
  | string
  | number
  | boolean
  | Date
  | null
  | XLSXErrorCell
  | XLSXFormulaCell;

export type XLSXRow = Array<CellValue>;
export type XLSXObjectRow<T = Record<string, CellValue>> = T;

export interface SecurityLimits {
  /** Maximum total decompressed bytes across entries read (default: 2 GiB). */
  maxUncompressedBytes?: number;
  /** Maximum decompressed bytes for any single ZIP entry (default: 1 GiB). */
  maxEntryUncompressedBytes?: number;
  /** Maximum uncompressed/compressed ratio once entry exceeds ratioGraceBytes (default: 100). */
  maxCompressionRatio?: number;
  /** Minimum decompressed bytes before compression ratio is checked (default: 10 MiB). */
  ratioGraceBytes?: number;
  /** Maximum number of ZIP entries allowed in Central Directory (default: 65,536). */
  maxEntries?: number;
  /** Maximum shared strings allowed in sharedStrings.xml (default: 10,000,000). */
  maxSharedStrings?: number;
}

export const DEFAULT_SECURITY_LIMITS: Required<SecurityLimits> = {
  maxUncompressedBytes: 2 * 1024 * 1024 * 1024,
  maxEntryUncompressedBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 100,
  ratioGraceBytes: 10 * 1024 * 1024,
  maxEntries: 65_536,
  maxSharedStrings: 10_000_000,
};

export interface SheetMeta {
  name: string;
  sheetId: number;
  rId: string;
  target: string;
  state: "visible" | "hidden" | "veryHidden";
}

export interface DefinedNameInfo {
  name: string;
  formula: string;
  localSheetId?: number;
}

export interface TableInfo {
  name: string;
  displayName?: string;
  sheetIndex: number;
  r0: number;
  c0: number;
  r1: number;
  c1: number;
  headerRowCount: number;
  totalsRowCount: number;
  columns: Array<string>;
}

export interface WorkbookInfo {
  date1904: boolean;
  sheets: Array<SheetMeta>;
  sheetNames: Array<string>;
  definedNames?: Array<DefinedNameInfo>;
  tables?: Array<TableInfo>;
}

export interface MergeRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
  ref: string;
}

export interface HyperlinkInfo {
  ref: string;
  row: number;
  col: number;
  target: string;
  display?: string;
  tooltip?: string;
}

export interface ColWidthInfo {
  min: number;
  max: number;
  width: number;
  customWidth?: boolean;
}

export interface FreezePane {
  row: number;
  col: number;
}

export interface SheetMetadata {
  merges: Array<MergeRange>;
  hyperlinks: Array<HyperlinkInfo>;
  colWidths: Array<ColWidthInfo>;
  freezePane?: FreezePane;
  autoFilter?: string;
}

export interface FontStyle {
  name?: string;
  size?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
}

export interface FillStyle {
  color: string;
}

export interface BorderEdgeStyle {
  style?: "thin" | "medium" | "thick" | "dashed" | "dotted" | "double";
  color?: string;
}

export interface BorderStyle {
  top?: BorderEdgeStyle;
  right?: BorderEdgeStyle;
  bottom?: BorderEdgeStyle;
  left?: BorderEdgeStyle;
}

export interface AlignmentStyle {
  horizontal?: "left" | "center" | "right" | "justify";
  vertical?: "top" | "center" | "bottom";
  wrapText?: boolean;
}

export interface CellStyle {
  numFmt?: string;
  font?: FontStyle;
  fill?: FillStyle;
  border?: BorderStyle;
  alignment?: AlignmentStyle;
}

export interface StyledCellInput {
  value: CellValue | Date;
  style?: CellStyle;
  formula?: string;
  hyperlink?: string;
}

/** Packed UTF-8 string column backed by a contiguous byte buffer + offsets. */
export class StringColumn {
  readonly data: Uint8Array;
  readonly offsets: Uint32Array;
  readonly length: number;
  private readonly decoder = new TextDecoder("utf-8");

  constructor(data: Uint8Array, offsets: Uint32Array, length: number) {
    this.data = data;
    this.offsets = offsets;
    this.length = length;
  }

  get(index: number): string {
    if (index < 0 || index >= this.length) {return "";}
    const start = this.offsets[index]!;
    const end = this.offsets[index + 1]!;
    if (start === end) {return "";}
    return this.decoder.decode(this.data.subarray(start, end));
  }

  toArray(): Array<string> {
    const out = new Array<string>(this.length);
    for (let i = 0; i < this.length; i++) {
      out[i] = this.get(i);
    }
    return out;
  }
}

/** Packed bitset column for booleans (1 bit per element + validity mask). */
export class BooleanColumn {
  readonly bits: Uint8Array;
  readonly validBits: Uint8Array;
  readonly length: number;

  constructor(bits: Uint8Array, validBits: Uint8Array, length: number) {
    this.bits = bits;
    this.validBits = validBits;
    this.length = length;
  }

  get(index: number): boolean | null {
    if (index < 0 || index >= this.length) {return null;}
    const byteIdx = index >>> 3;
    const mask = 1 << (index & 7);
    if ((this.validBits[byteIdx]! & mask) === 0) {return null;}
    return (this.bits[byteIdx]! & mask) !== 0;
  }

  toArray(): Array<boolean | null> {
    const out = new Array<boolean | null>(this.length);
    for (let i = 0; i < this.length; i++) {
      out[i] = this.get(i);
    }
    return out;
  }
}

export type XLSXColumnData =
  | Float64Array
  | Array<string>
  | Array<boolean | null>
  | Array<CellValue>
  | StringColumn
  | BooleanColumn;

export type XLSXColumnarResult = Record<string, XLSXColumnData>;

export type XLSXInput = Uint8Array | ArrayBuffer;
export type XLSXStreamSyncInput = XLSXInput | string;
export type XLSXStreamAsyncInput = XLSXInput | Blob | string;
export type XLSXSyncRowCallback<T = unknown> = (record: T, index: number) => boolean | void;
export type XLSXRowCallback<T = unknown> = (
  record: T,
  index: number,
) => boolean | void | Promise<boolean | void>;

export interface ParseOptions {
  /** Sheet selector (0-based index or exact sheet name). Defaults to first sheet (0). */
  sheet?: number | string;
  /** First non-empty row becomes object keys when true (default: true). Pass string[] to supply explicit headers. */
  header?: boolean | ReadonlyArray<string>;
  /** Project only specific columns by header name (when header=true) or 0-based column index. */
  columns?: ReadonlyArray<string | number>;
  /** Output layout: "rows" (default) or "columns". */
  layout?: "rows" | "columns";
  /** Number of rows per columnar batch when streaming with layout: "columns" (default: 4096). */
  batchSize?: number;
  /** Number of data rows (or total rows if header=false) to skip. */
  skip?: number;
  /** Maximum number of rows to emit. */
  limit?: number;
  /** How dates are materialized: "date" (JS Date, default) or "iso" (ISO-8601 string) or "serial". */
  dates?: "date" | "iso" | "serial";
  /** Include formula strings `{ formula, value }` instead of cached value alone (default: false). */
  formulas?: boolean;
  /** Recalculate formulas and return evaluated values (default: false). */
  evaluate?: boolean;
  /** Include sheet metadata (merges, hyperlinks, colWidths, freezePane, autoFilter) when calling parseWorkbook. */
  includeMetadata?: boolean;
  /** Optional security & resource limits. */
  limits?: SecurityLimits;
  /** AbortSignal for async operations. */
  signal?: AbortSignal;
  /** Force WASM scanner on/off in TS byte parser (primarily for parity testing). */
  useWASM?: boolean | "auto";
}

export interface WorkbookParseOptions extends Omit<ParseOptions, "sheet"> {
  /** Specific sheets to parse (indices or names). Defaults to all sheets. */
  sheets?: ReadonlyArray<number | string>;
}

export interface SheetData<T = XLSXObjectRow | XLSXRow> {
  name: string;
  index: number;
  state: "visible" | "hidden" | "veryHidden";
  rows: Array<T> | XLSXColumnarResult;
  metadata?: SheetMetadata;
}

export interface Workbook<T = XLSXObjectRow | XLSXRow> {
  date1904: boolean;
  sheets: Array<SheetData<T>>;
}

export type EncodeCell = CellValue | StyledCellInput;
export type EncodeRow = ReadonlyArray<EncodeCell> | Record<string, EncodeCell>;
export type EncodeSheetData =
  | ReadonlyArray<EncodeRow>
  | Record<string, Float64Array | ReadonlyArray<EncodeCell>>
  | XLSXColumnarResult;

export interface EncodeSheetInput {
  name?: string;
  data: EncodeSheetData;
  header?: boolean | ReadonlyArray<string>;
  colWidths?: ReadonlyArray<number | ColWidthInfo>;
  freezePane?: FreezePane;
  autoFilter?: string | boolean;
  merges?: ReadonlyArray<string>;
  styles?: Record<string, CellStyle>;
  defaultStyle?: CellStyle;
}

export interface EncodeOptions {
  /** Sheet name when encoding a single sheet (default: "Sheet1"). */
  sheetName?: string;
  /** Include header row when encoding objects/columns (default: true). */
  header?: boolean | ReadonlyArray<string>;
  /** String encoding mode: "shared" (deduplicated SST, default for batch) or "inline" (constant-memory streaming). */
  strings?: "shared" | "inline" | "auto";
  /** DEFLATE compression level 0 (STORE) or 1..9 (default: 1 for speed). */
  compressionLevel?: number;
  /** Use 1904 date epoch instead of 1900 (default: false). */
  date1904?: boolean;
  /** Force ZIP64 headers/data descriptors even on small files (testing/interop). */
  forceZip64?: boolean;
  /** Optional column widths for single-sheet encode. */
  colWidths?: ReadonlyArray<number | ColWidthInfo>;
  /** Optional freeze pane for single-sheet encode. */
  freezePane?: FreezePane;
  /** Optional autofilter range (e.g. "A1:C10") or true for header row. */
  autoFilter?: string | boolean;
  /** Optional merge ranges (e.g. ["A1:B1"]). */
  merges?: ReadonlyArray<string>;
  /** AbortSignal for async operations. */
  signal?: AbortSignal;
  /** Evaluate formulas in memory before encoding cached `<v>` values (default: false). */
  evaluate?: boolean;
}

export type EncodeInput = EncodeSheetData;

export type WorkbookSheetInput =
  | EncodeSheetInput
  | {
      name?: string;
      rows: EncodeSheetData;
      header?: boolean | ReadonlyArray<string>;
      colWidths?: ReadonlyArray<number | ColWidthInfo>;
      freezePane?: FreezePane;
      autoFilter?: string | boolean;
      merges?: ReadonlyArray<string>;
      styles?: Record<string, CellStyle>;
      defaultStyle?: CellStyle;
      metadata?: SheetMetadata;
    };

export type WorkbookEncodeInput =
  | ReadonlyArray<WorkbookSheetInput>
  | {
      date1904?: boolean;
      sheets: ReadonlyArray<WorkbookSheetInput>;
    };
