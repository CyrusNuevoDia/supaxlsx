import { dateToSerial, serialToDate } from "../ooxml/dates";
import { parseSharedStringsSync } from "../ooxml/shared-strings";
import { readSheetSync } from "../ooxml/sheet-reader";
import { encodeWorkbookSync } from "../ooxml/sheet-writer";
import { parseStyles } from "../ooxml/styles";
import { inspectWorkbook } from "../ooxml/workbook";
import { ZipReader } from "../zip/reader";
import type {
  CellValue,
  DefinedNameInfo,
  EncodeCell,
  EncodeSheetInput,
  TableInfo,
  Workbook,
} from "../types";
import { collectDependencies, collectDependenciesInto, computeEvaluationOrder } from "./dag";
import type { DepStackEntry, DepTarget, SheetLookupContext } from "./dag";
import {
  asScalar,
  coerceToNumber,
  coerceToString,
  compareScalars,
  evaluateFunctionCall,
  scalarKeyForLookup,
} from "./functions";
import type { EvalContext, LookupKey } from "./functions";
import { parseFormulaAST } from "./parser";
import {
  EMPTY_VAL,
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  MAX_ARRAY_CELLS,
  MAX_EVAL_STEPS,
  MAX_EXCEL_STR_LEN,
  arrVal,
  boolVal,
  errVal,
  numVal,
  strVal,
} from "./types";
import type {
  CellCoord,
  EngineSource,
  ErrorVal,
  FormulaAST,
  FormulaEngine,
  FormulaEngineOptions,
  FormulaErrorCode,
  FormulaScalar,
  FormulaValue,
  LambdaVal,
  ParsedSheetRef,
  ResolvedRange,
  SpillRange,
  TableRefSpec,
  TrimMode,
} from "./types";

interface TemplateDepSpec {
  sheetStart: number;
  sheetEnd: number;
  r0: number;
  c0: number;
  r1: number;
  c1: number;
  r0Delta: number;
  r1Delta: number;
}

interface FormulaSlotSpan {
  baseVal: number;
  delta: number;
}

interface RowFormulaTemplate {
  baseRow: number;
  segs: Array<string>;
  slots: Array<FormulaSlotSpan>;
  ast: FormulaAST;
  deps: Array<TemplateDepSpec>;
}

interface ColTemplateTracker {
  lastRow: number;
  lastFormula: string;
  lastAst: FormulaAST | null;
  template: RowFormulaTemplate | null;
}

interface FormulaNode {
  id: number;
  sheet: number;
  row: number;
  col: number;
  formula: string;
  ast: FormulaAST | null;
  rowOffset: number;
  templateDeps: Array<TemplateDepSpec> | null;
  parseError: boolean;
  isCyclic: boolean;
  removed?: boolean;
  spillTargets: Array<number> | null;
  spillBlockedRange: SpillRange | null;
}

interface RangeSubBucket {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
  nodeIds: Array<number>;
}

const PAGE_SHIFT = 10;
const PAGE_SIZE = 1024;
const PAGE_MASK = 1023;
const NUM_PAGES = 1024;

function assertCellBounds(row: number, col: number): void {
  if (row < 0 || col < 0 || row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS) {
    throw new RangeError(`Cell coordinate out of bounds (${row}, ${col})`);
  }
}

function insertFormulaRowSorted(
  list: Array<{ row: number; nodeId: number }>,
  row: number,
  nodeId: number,
): void {
  if (list.length === 0 || row > list.at(-1)!.row) {
    list.push({ row, nodeId });
    return;
  }
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.row < row) {lo = mid + 1;}
    else {hi = mid;}
  }
  if (lo < list.length && list[lo]!.row === row) {
    list[lo]!.nodeId = nodeId;
  } else {
    list.splice(lo, 0, { row, nodeId });
  }
}

function removeFormulaRowSorted(list: Array<{ row: number; nodeId: number }>, row: number): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.row < row) {lo = mid + 1;}
    else {hi = mid;}
  }
  if (lo < list.length && list[lo]!.row === row) {
    list.splice(lo, 1);
  }
}

function lowerBoundFormulaRow(list: ReadonlyArray<{ row: number; nodeId: number }>, r0: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.row < r0) {lo = mid + 1;}
    else {hi = mid;}
  }
  return lo;
}

interface CellRefSlotsResult {
  segs: Array<string>;
  vals: Array<number>;
}

const OMITTED_MARKER: unique symbol = Symbol("omitted");

type ScopeBinding = FormulaValue | typeof OMITTED_MARKER;

function cellCoordKey(row: number, col: number): number {
  return row * EXCEL_MAX_COLS + col;
}

function cellValueToScalar(v: CellValue | undefined, date1904: boolean): FormulaScalar {
  if (v === null || v === undefined) {return EMPTY_VAL;}
  if (typeof v === "number") {return numVal(v);}
  if (typeof v === "boolean") {return boolVal(v);}
  if (typeof v === "string") {return strVal(v);}
  if (v instanceof Date) {return numVal(dateToSerial(v, date1904));}
  if (typeof v === "object") {
    if ("type" in v && v.type === "error") {
      return errVal((v.value as FormulaErrorCode) || "#VALUE!");
    }
    if ("value" in v) {
      return cellValueToScalar(v.value, date1904);
    }
  }
  return EMPTY_VAL;
}

function scalarToCellValue(
  s: FormulaScalar,
  _date1904: boolean,
  _datesMode: "date" | "iso" | "serial",
): CellValue {
  switch (s.kind) {
    case "empty":
      return null;
    case "number":
      return s.value;
    case "bool":
      return s.value;
    case "string":
      return s.value;
    case "error":
      return { type: "error", value: s.code };
  }
}

function isAsciiLetter(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function isAsciiDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function extractCellRowSlots(src: string): CellRefSlotsResult | null {
  const len = src.length;
  const segs: Array<string> = [];
  const vals: Array<number> = [];
  let segStart = 0;
  let i = 0;

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 0x22) {
      i++;
      while (i < len) {
        if (src.charCodeAt(i) === 0x22) {
          i++;
          if (i < len && src.charCodeAt(i) === 0x22) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (c === 0x27) {
      i++;
      while (i < len) {
        if (src.charCodeAt(i) === 0x27) {
          i++;
          if (i < len && src.charCodeAt(i) === 0x27) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }

    if (isAsciiLetter(c)) {
      const prev = i > 0 ? src.charCodeAt(i - 1) : 0;
      const identCont = isAsciiLetter(prev) || isAsciiDigit(prev) || prev === 0x5f || prev === 0x2e;
      if (identCont) {
        i++;
        continue;
      }
      let j = i;
      while (j < len && isAsciiLetter(src.charCodeAt(j))) {j++;}
      const letterLen = j - i;
      if (letterLen >= 1 && letterLen <= 3 && j < len) {
        if (src.charCodeAt(j) === 0x24) {j++;}
        const digStart = j;
        let rowVal = 0;
        while (j < len && isAsciiDigit(src.charCodeAt(j))) {
          rowVal = rowVal * 10 + (src.charCodeAt(j) - 48);
          j++;
        }
        const digLen = j - digStart;
        const after = j < len ? src.charCodeAt(j) : 0;
        const nextIsIdent =
          isAsciiLetter(after) || after === 0x5f || after === 0x2e || after === 0x21;
        if (digLen >= 1 && digLen <= 7 && !nextIsIdent && rowVal >= 1 && rowVal <= EXCEL_MAX_ROWS) {
          segs.push(src.slice(segStart, digStart));
          vals.push(rowVal);
          segStart = j;
          i = j;
          continue;
        }
      }
      while (i < len && (isAsciiLetter(src.charCodeAt(i)) || isAsciiDigit(src.charCodeAt(i)))) {i++;}
      continue;
    }
    i++;
  }

  if (vals.length === 0) {return null;}
  segs.push(src.slice(segStart));
  return { segs, vals };
}

function sheetRefsEqual(a?: ParsedSheetRef, b?: ParsedSheetRef): boolean {
  return a?.sheetStart === b?.sheetStart && a?.sheetEnd === b?.sheetEnd;
}

function tagTemplateAST(a1: FormulaAST, a2: FormulaAST): FormulaAST | null {
  if (a1.type !== a2.type) {return null;}
  switch (a1.type) {
    case "lit": {
      const b2 = a2 as Extract<FormulaAST, { type: "lit" }>;
      return a1.val.kind === b2.val.kind ? a1 : null;
    }
    case "cell": {
      const b2 = a2 as Extract<FormulaAST, { type: "cell" }>;
      if (!sheetRefsEqual(a1.sheet, b2.sheet) || a1.col !== b2.col) {return null;}
      const d = b2.row - a1.row;
      if (d !== 0 && d !== 1) {return null;}
      return { ...a1, rowDelta: d };
    }
    case "range": {
      const b2 = a2 as Extract<FormulaAST, { type: "range" }>;
      if (!sheetRefsEqual(a1.sheet, b2.sheet) || a1.c0 !== b2.c0 || a1.c1 !== b2.c1) {return null;}
      const d0 = b2.r0 - a1.r0;
      const d1 = b2.r1 - a1.r1;
      if ((d0 !== 0 && d0 !== 1) || d0 !== d1) {return null;}
      return { ...a1, r0Delta: d0, r1Delta: d1 };
    }
    case "name": {
      const b2 = a2 as Extract<FormulaAST, { type: "name" }>;
      if (a1.name !== b2.name || !sheetRefsEqual(a1.sheet, b2.sheet)) {return null;}
      return a1;
    }
    case "tableRef":
      return null;
    case "union": {
      const b2 = a2 as Extract<FormulaAST, { type: "union" }>;
      if (a1.items.length !== b2.items.length) {return null;}
      const items: Array<FormulaAST> = new Array<FormulaAST>(a1.items.length);
      for (let i = 0; i < a1.items.length; i++) {
        const sub = tagTemplateAST(a1.items[i]!, b2.items[i]!);
        if (!sub) {return null;}
        items[i] = sub;
      }
      return { type: "union", items };
    }
    case "unary": {
      const b2 = a2 as Extract<FormulaAST, { type: "unary" }>;
      if (a1.op !== b2.op) {return null;}
      const arg = tagTemplateAST(a1.arg, b2.arg);
      return arg ? { type: "unary", op: a1.op, arg } : null;
    }
    case "percent": {
      const b2 = a2 as Extract<FormulaAST, { type: "percent" }>;
      const arg = tagTemplateAST(a1.arg, b2.arg);
      return arg ? { type: "percent", arg } : null;
    }
    case "spill": {
      const b2 = a2 as Extract<FormulaAST, { type: "spill" }>;
      const target = tagTemplateAST(a1.target, b2.target);
      return target ? { type: "spill", target } : null;
    }
    case "binary": {
      const b2 = a2 as Extract<FormulaAST, { type: "binary" }>;
      if (a1.op !== b2.op) {return null;}
      const left = tagTemplateAST(a1.left, b2.left);
      const right = tagTemplateAST(a1.right, b2.right);
      return left && right ? { type: "binary", op: a1.op, left, right } : null;
    }
    case "call": {
      const b2 = a2 as Extract<FormulaAST, { type: "call" }>;
      if (a1.fn !== b2.fn || a1.args.length !== b2.args.length) {return null;}
      const args: Array<FormulaAST> = new Array<FormulaAST>(a1.args.length);
      for (let i = 0; i < a1.args.length; i++) {
        const sub = tagTemplateAST(a1.args[i]!, b2.args[i]!);
        if (!sub) {return null;}
        args[i] = sub;
      }
      return { type: "call", fn: a1.fn, args };
    }
    case "invoke": {
      const b2 = a2 as Extract<FormulaAST, { type: "invoke" }>;
      if (a1.args.length !== b2.args.length) {return null;}
      const callee = tagTemplateAST(a1.callee, b2.callee);
      if (!callee) {return null;}
      const args: Array<FormulaAST> = new Array<FormulaAST>(a1.args.length);
      for (let i = 0; i < a1.args.length; i++) {
        const sub = tagTemplateAST(a1.args[i]!, b2.args[i]!);
        if (!sub) {return null;}
        args[i] = sub;
      }
      return { type: "invoke", callee, args };
    }
    case "array": {
      const b2 = a2 as Extract<FormulaAST, { type: "array" }>;
      if (a1.rows.length !== b2.rows.length) {return null;}
      const rows: Array<Array<FormulaAST>> = [];
      for (let r = 0; r < a1.rows.length; r++) {
        const ra = a1.rows[r]!;
        const rb = b2.rows[r]!;
        if (ra.length !== rb.length) {return null;}
        const outR: Array<FormulaAST> = [];
        for (let c = 0; c < ra.length; c++) {
          const item = tagTemplateAST(ra[c]!, rb[c]!);
          if (!item) {return null;}
          outR.push(item);
        }
        rows.push(outR);
      }
      return { type: "array", rows };
    }
  }
}

function compileRowTemplate(
  baseRow: number,
  f0: string,
  f1: string,
  ast0: FormulaAST,
  depCtx: SheetLookupContext,
): RowFormulaTemplate | null {
  const s0 = extractCellRowSlots(f0);
  if (!s0) {return null;}

  let pos1 = 0;
  const slots: Array<FormulaSlotSpan> = [];
  for (let i = 0; i < s0.vals.length; i++) {
    const seg = s0.segs[i]!;
    if (!f1.startsWith(seg, pos1)) {return null;}
    pos1 += seg.length;
    if (pos1 >= f1.length) {return null;}
    const digStart = pos1;
    let val1 = 0;
    while (pos1 < f1.length && isAsciiDigit(f1.charCodeAt(pos1))) {
      val1 = val1 * 10 + (f1.charCodeAt(pos1) - 48);
      pos1++;
    }
    if (pos1 === digStart) {return null;}
    const d = val1 - s0.vals[i]!;
    if (d !== 0 && d !== 1) {return null;}
    slots.push({ baseVal: s0.vals[i]!, delta: d });
  }
  const tail = s0.segs[s0.vals.length]!;
  if (pos1 + tail.length !== f1.length || !f1.startsWith(tail, pos1)) {
    return null;
  }

  let ast1: FormulaAST;
  try {
    ast1 = parseFormulaAST(f1);
  } catch {
    return null;
  }
  const taggedAst = tagTemplateAST(ast0, ast1);
  if (!taggedAst) {return null;}

  const deps0 = collectDependencies(ast0, depCtx);
  const deps1 = collectDependencies(ast1, depCtx);
  if (deps0.length !== deps1.length) {return null;}

  const templateDeps: Array<TemplateDepSpec> = new Array<TemplateDepSpec>(deps0.length);
  for (let i = 0; i < deps0.length; i++) {
    const a = deps0[i]!;
    const b = deps1[i]!;
    if (a.sheetStart !== b.sheetStart || a.sheetEnd !== b.sheetEnd || a.c0 !== b.c0 || a.c1 !== b.c1) {
      return null;
    }
    const r0Delta = b.r0 - a.r0;
    const r1Delta = b.r1 - a.r1;
    if ((r0Delta !== 0 && r0Delta !== 1) || r0Delta !== r1Delta) {
      return null;
    }
    templateDeps[i] = {
      sheetStart: a.sheetStart,
      sheetEnd: a.sheetEnd,
      r0: a.r0,
      c0: a.c0,
      r1: a.r1,
      c1: a.c1,
      r0Delta,
      r1Delta,
    };
  }

  return { baseRow, segs: s0.segs, slots, ast: taggedAst, deps: templateDeps };
}

function matchesRowTemplate(src: string, tpl: RowFormulaTemplate, offset: number): boolean {
  let pos = 0;
  const nSlots = tpl.slots.length;
  const len = src.length;
  for (let i = 0; i < nSlots; i++) {
    const seg = tpl.segs[i]!;
    if (!src.startsWith(seg, pos)) {return false;}
    pos += seg.length;
    const slot = tpl.slots[i]!;
    const target = slot.baseVal + slot.delta * offset;
    if (pos >= len) {return false;}
    const firstCh = src.charCodeAt(pos);
    if (firstCh <= 48 || firstCh > 57) {return false;}
    let parsed = firstCh - 48;
    pos++;
    while (pos < len) {
      const ch = src.charCodeAt(pos);
      if (ch < 48 || ch > 57) {break;}
      parsed = parsed * 10 + (ch - 48);
      pos++;
    }
    if (parsed !== target) {return false;}
  }
  const tail = tpl.segs[nSlots]!;
  return pos + tail.length === len && src.startsWith(tail, pos);
}

interface InternalSheetState {
  name: string;
  state: "visible" | "hidden" | "veryHidden";
  pages: Array<Array<Array<FormulaScalar> | undefined> | null>;
  dateCells: Set<number>;
  formulas: Map<number, number>;
  formulaRowsByCol: Map<number, Array<{ row: number; nodeId: number }>>;
  pointSubs: Map<number, Array<number>>;
  rangeSubsByKey: Map<string, RangeSubBucket>;
  rangeSubsByColPage: Map<number, Array<RangeSubBucket>>;
  rangeSubsByCol: Map<number, Array<RangeSubBucket>>;
  wideRangeSubs: Array<RangeSubBucket>;
  spillsByAnchor: Map<number, SpillRange>;
  spillOwner: Map<number, number>;
  maxRow: number;
  maxCol: number;
  hasLookupCache: boolean;
}

type CachedTableRef =
  | { kind: "static"; range: ResolvedRange }
  | { kind: "thisRow"; sheetIndex: number; minR: number; maxR: number; c0: number; c1: number }
  | { kind: "error"; err: ErrorVal };

function getSheetRow(sh: InternalSheetState, row: number): Array<FormulaScalar> | undefined {
  if (row < 0 || row >= EXCEL_MAX_ROWS) {return undefined;}
  const page = sh.pages[row >>> PAGE_SHIFT];
  return page ? page[row & PAGE_MASK] : undefined;
}

function ensureSheetRow(sh: InternalSheetState, row: number): Array<FormulaScalar> {
  const pIdx = row >>> PAGE_SHIFT;
  let page = sh.pages[pIdx];
  if (!page) {
    page = new Array<Array<FormulaScalar> | undefined>(PAGE_SIZE);
    sh.pages[pIdx] = page;
  }
  const slot = row & PAGE_MASK;
  let rArr = page[slot];
  if (!rArr) {
    rArr = [];
    page[slot] = rArr;
  }
  return rArr;
}

function isBinaryInput(src: EngineSource): src is Uint8Array | ArrayBuffer {
  return src instanceof Uint8Array || src instanceof ArrayBuffer;
}

interface SparseRowEntry {
  rowIdx: number;
  cells: Array<CellValue>;
}

interface NormalizedSheetInput {
  name: string;
  state: "visible" | "hidden" | "veryHidden";
  rawRows?: Array<Array<CellValue>>;
  sparseRows?: Array<SparseRowEntry>;
}

interface NormalizedWorkbookSource {
  date1904: boolean;
  definedNames: Array<DefinedNameInfo>;
  tables: Array<TableInfo>;
  sheets: Array<NormalizedSheetInput>;
}

function normalizeSheetData(name: string, data: unknown): NormalizedSheetInput {
  if (Array.isArray(data)) {
    const items = data as ReadonlyArray<unknown>;
    if (items.length === 0) {return { name, state: "visible", rawRows: [] };}
    const first = items[0];
    if (Array.isArray(first)) {
      return { name, state: "visible", rawRows: items as Array<Array<CellValue>> };
    }
    if (typeof first === "object" && first !== null) {
      const keys = Object.keys(first);
      const out: Array<Array<CellValue>> = [keys];
      for (const r of items as Array<Record<string, CellValue>>) {
        out.push(keys.map((k) => r[k] ?? null));
      }
      return { name, state: "visible", rawRows: out };
    }
  } else if (typeof data === "object" && data !== null) {
    const colObj = data as Record<string, ArrayLike<CellValue>>;
    const keys = Object.keys(colObj);
    let maxLen = 0;
    for (const k of keys) {
      if ((colObj[k]?.length ?? 0) > maxLen) {maxLen = colObj[k]!.length;}
    }
    const out: Array<Array<CellValue>> = [keys];
    for (let r = 0; r < maxLen; r++) {
      out.push(keys.map((k) => colObj[k]?.[r] ?? null));
    }
    return { name, state: "visible", rawRows: out };
  }
  return { name, state: "visible", rawRows: [] };
}

function normalizeSourceSheets(
  src: EngineSource,
  optDate1904?: boolean,
): NormalizedWorkbookSource {
  if (isBinaryInput(src)) {
    const raw = src instanceof Uint8Array ? src : new Uint8Array(src);
    const zip = new ZipReader(raw);
    const pkg = inspectWorkbook(zip);
    const styles = parseStyles(zip, pkg.stylesPath);
    const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, 10_000_000);
    const date1904 = optDate1904 ?? pkg.info.date1904;

    const sheets: Array<NormalizedSheetInput> = pkg.info.sheets.map((meta) => {
      const sparseRows: Array<SparseRowEntry> = [];
      readSheetSync({
        zip,
        target: meta.target,
        sharedStrings,
        styles,
        date1904,
        datesMode: "date",
        includeFormulas: true,
        includeMetadata: false,
        useWASM: "auto",
        onRow: (rowCells, rowLen, rowIdx) => {
          const copy = new Array<CellValue>(rowLen);
          for (let i = 0; i < rowLen; i++) {copy[i] = rowCells[i] ?? null;}
          sparseRows.push({ rowIdx, cells: copy });
        },
      });
      return { name: meta.name, state: meta.state, sparseRows };
    });

    return {
      date1904,
      definedNames: pkg.info.definedNames ?? [],
      tables: pkg.info.tables ?? [],
      sheets,
    };
  }

  if (Array.isArray(src)) {
    const arr = src as ReadonlyArray<unknown>;
    const first = arr[0];
    if (
      arr.length > 0 &&
      typeof first === "object" &&
      first !== null &&
      !Array.isArray(first) &&
      ("data" in first || "rows" in first)
    ) {
      const sheetInputs = src as ReadonlyArray<EncodeSheetInput | { name?: string; rows: unknown }>;
      return {
        date1904: optDate1904 ?? false,
        definedNames: [],
        tables: [],
        sheets: sheetInputs.map((si, idx) =>
          normalizeSheetData(
            si.name ?? `Sheet${idx + 1}`,
            "data" in si ? si.data : si.rows,
          ),
        ),
      };
    }
    return {
      date1904: optDate1904 ?? false,
      definedNames: [],
      tables: [],
      sheets: [normalizeSheetData("Sheet1", src)],
    };
  }

  if (typeof src === "object" && src !== null) {
    if ("sheets" in src && Array.isArray((src as { sheets?: unknown }).sheets)) {
      const wb = src as {
        date1904?: boolean;
        sheets: ReadonlyArray<EncodeSheetInput | { name?: string; rows: unknown }>;
      };
      return {
        date1904: optDate1904 ?? wb.date1904 ?? false,
        definedNames: [],
        tables: [],
        sheets: wb.sheets.map((si, idx) =>
          normalizeSheetData(
            si.name ?? `Sheet${idx + 1}`,
            "data" in si ? si.data : si.rows,
          ),
        ),
      };
    }
    return {
      date1904: optDate1904 ?? false,
      definedNames: [],
      tables: [],
      sheets: [normalizeSheetData("Sheet1", src)],
    };
  }

  return { date1904: optDate1904 ?? false, definedNames: [], tables: [], sheets: [] };
}

class FormulaEngineImpl implements FormulaEngine {
  readonly sheetNames: ReadonlyArray<string>;
  readonly date1904: boolean;
  private readonly sheets: Array<InternalSheetState> = [];
  private readonly sheetIndexByName = new Map<string, number>();
  private readonly definedNames = new Map<string, { formula: string; ast: FormulaAST | null; localSheetId?: number }>();
  private readonly tablesByName = new Map<string, TableInfo>();
  private readonly tablesBySheet = new Map<number, Array<TableInfo>>();
  private readonly tableColIndexCache = new Map<TableInfo, Map<string, number>>();
  private readonly tableRefCache = new Map<TableRefSpec, CachedTableRef>();
  private readonly astCache = new Map<string, FormulaAST>();
  private readonly nodes: Array<FormulaNode> = [];
  private topoOrder: Array<number> = [];
  private topoRank = new Int32Array(0);
  private adjFwd: Array<Array<number> | undefined> = [];
  private readonly lookupCacheBySheet = new Map<number, Map<string, Map<LookupKey, number>>>();
  private lastLookupS = -1;
  private lastLookupR0 = -1;
  private lastLookupC0 = -1;
  private lastLookupR1 = -1;
  private lastLookupC1 = -1;
  private lastLookupRowMajor = false;
  private lastLookupMap: Map<LookupKey, number> | null = null;
  private readonly scopes: Array<Map<string, ScopeBinding>> = [];
  private readonly blockedSpillNodes = new Set<number>();
  private dirtyEpoch = new Uint32Array(0);
  private currentEpoch = 1;
  private readonly dirtyQueue: Array<number> = [];
  private evalDepth = 0;
  private nodeEvalSteps = 0;
  private activeRowOffset = 0;
  private readonly activeDefinedNames = new Set<string>();
  private readonly datesMode: "date" | "iso" | "serial";
  private readonly depBuf: Array<DepTarget> = [];
  private readonly depStack: Array<DepStackEntry> = [];
  private readonly depCtx: SheetLookupContext;
  private readonly evalCtx: EvalContext;

  constructor(source: EngineSource, options?: FormulaEngineOptions) {
    this.datesMode = options?.dates ?? "date";
    this.depCtx = {
      currentSheet: 0,
      currentRow: 0,
      currentCol: 0,
      resolveSheetRange: (ref) => this.resolveSheetRefRange(this.depCtx.currentSheet, ref),
      getUsedBounds: (sIdx) => {
        const sh = this.sheets[sIdx];
        return sh ? { maxRow: sh.maxRow, maxCol: sh.maxCol } : { maxRow: -1, maxCol: -1 };
      },
      resolveDefinedName: (name, sIdx) => this.resolveDefinedNameAST(name, sIdx),
      resolveTableRef: (tableName, spec, sIdx, r, c) => {
        const resolved = this.resolveTableRef(tableName, spec, sIdx, r, c);
        if (!resolved || "kind" in resolved) {return null;}
        return resolved;
      },
    };
    this.evalCtx = {
      currentSheet: 0,
      currentRow: 0,
      currentCol: 0,
      date1904: false,
      evalExpr: (sub) =>
        this.evalAST(
          sub,
          this.evalCtx.currentSheet,
          this.evalCtx.currentRow,
          this.evalCtx.currentCol,
        ),
      resolveRef: (sub) =>
        this.resolveRefNode(
          sub,
          this.evalCtx.currentSheet,
          this.evalCtx.currentRow,
          this.evalCtx.currentCol,
        ),
      getCellScalar: (s, r, c) => this.getScalar(s, r, c),
      getUsedBounds: (s) => {
        const sh = this.sheets[s];
        return sh ? { maxRow: sh.maxRow, maxCol: sh.maxCol } : { maxRow: -1, maxCol: -1 };
      },
      getSheetName: (s) => this.sheets[s]?.name ?? "",
      getSheetIndex: (nm) => this.sheetIndexByName.get(nm.toLowerCase()) ?? -1,
      getSheetCount: () => this.sheets.length,
      getCellFormula: (s, r, c) => {
        const sh = this.sheets[s];
        if (!sh) {return null;}
        const nid = sh.formulas.get(cellCoordKey(r, c));
        if (nid === undefined) {return null;}
        const node = this.nodes[nid];
        if (!node || node.removed) {return null;}
        return node.formula;
      },
      pushScope: (sc) => {
        this.scopes.push(sc);
      },
      popScope: () => {
        this.scopes.pop();
      },
      captureScope: () => {
        const captured = new Map<string, FormulaValue>();
        for (const frame of this.scopes) {
          for (const [k, v] of frame) {
            if (v !== OMITTED_MARKER) {
              captured.set(k, v);
            }
          }
        }
        return captured;
      },
      invokeLambda: (lam, argValues) => this.invokeLambdaValue(lam, argValues),
      isOmittedArg: (ast) => {
        if (ast.type !== "name") {return false;}
        return this.lookupScopeBinding(ast.name.toUpperCase()) === OMITTED_MARKER;
      },
      getExactLookupIndex: (s, r0, c0, r1, c1, isRowMajor) => {
        if (
          this.lastLookupMap !== null &&
          this.lastLookupS === s &&
          this.lastLookupR0 === r0 &&
          this.lastLookupC0 === c0 &&
          this.lastLookupR1 === r1 &&
          this.lastLookupC1 === c1 &&
          this.lastLookupRowMajor === isRowMajor
        ) {
          return this.lastLookupMap;
        }
        let sheetCache = this.lookupCacheBySheet.get(s);
        if (!sheetCache) {
          sheetCache = new Map<string, Map<LookupKey, number>>();
          this.lookupCacheBySheet.set(s, sheetCache);
          const sh = this.sheets[s];
          if (sh) {sh.hasLookupCache = true;}
        }
        const cacheKey = `${r0}:${c0}:${r1}:${c1}:${isRowMajor ? 1 : 0}`;
        let map = sheetCache.get(cacheKey);
        if (!map) {
          map = new Map<LookupKey, number>();
          if (isRowMajor) {
            const len = c1 - c0 + 1;
            for (let k = 0; k < len; k++) {
              const key = scalarKeyForLookup(this.getScalar(s, r0, c0 + k));
              if (key !== null && !map.has(key)) {map.set(key, k);}
            }
          } else {
            const len = r1 - r0 + 1;
            for (let k = 0; k < len; k++) {
              const key = scalarKeyForLookup(this.getScalar(s, r0 + k, c0));
              if (key !== null && !map.has(key)) {map.set(key, k);}
            }
          }
          sheetCache.set(cacheKey, map);
        }
        this.lastLookupS = s;
        this.lastLookupR0 = r0;
        this.lastLookupC0 = c0;
        this.lastLookupR1 = r1;
        this.lastLookupC1 = c1;
        this.lastLookupRowMajor = isRowMajor;
        this.lastLookupMap = map;
        return map;
      },
      forEachRangeScalar: (s, r0, c0, r1, c1, visitor) => {
        const sh = this.sheets[s];
        if (!sh) {return null;}
        const maxR = Math.min(r1, sh.maxRow);
        const maxC = Math.min(c1, sh.maxCol);
        if (maxR < r0 || maxC < c0) {return null;}
        const pStart = r0 >>> PAGE_SHIFT;
        const pEnd = maxR >>> PAGE_SHIFT;
        for (let pIdx = pStart; pIdx <= pEnd; pIdx++) {
          const page = sh.pages[pIdx];
          if (!page) {continue;}
          const rowLo = pIdx === pStart ? (r0 & PAGE_MASK) : 0;
          const rowHi = pIdx === pEnd ? (maxR & PAGE_MASK) : PAGE_MASK;
          const baseRow = pIdx << PAGE_SHIFT;
          for (let slot = rowLo; slot <= rowHi; slot++) {
            const rArr = page[slot];
            if (!rArr || rArr.length <= c0) {continue;}
            const rowEndC = Math.min(maxC, rArr.length - 1);
            const r = baseRow + slot;
            for (let c = c0; c <= rowEndC; c++) {
              const sc = rArr[c] ?? EMPTY_VAL;
              if (sc.kind === "empty") {continue;}
              const res = visitor(sc, r, c);
              if (res === false) {return null;}
              if (res) {return res;}
            }
          }
        }
        return null;
      },
      trimRangeBounds: (ref, trimRows, trimCols) => this.trimRangeBoundsImpl(ref, trimRows, trimCols),
      isEvalTimedOut: () => this.nodeEvalSteps > MAX_EVAL_STEPS,
    };
    const norm = normalizeSourceSheets(source, options?.date1904);
    this.date1904 = norm.date1904;
    (this.evalCtx as { date1904: boolean }).date1904 = this.date1904;

    for (const dn of norm.definedNames) {
      let ast: FormulaAST | null;
      try {
        ast = parseFormulaAST(dn.formula);
      } catch {
        ast = null;
      }
      const key =
        dn.localSheetId !== undefined
          ? `${dn.localSheetId}:${dn.name.toUpperCase()}`
          : dn.name.toUpperCase();
      this.definedNames.set(key, { formula: dn.formula, ast, localSheetId: dn.localSheetId });
    }

    for (const tbl of norm.tables) {
      this.tablesByName.set(tbl.name.toLowerCase(), tbl);
      if (tbl.displayName) {
        this.tablesByName.set(tbl.displayName.toLowerCase(), tbl);
      }
      let sheetTables = this.tablesBySheet.get(tbl.sheetIndex);
      if (!sheetTables) {
        sheetTables = [];
        this.tablesBySheet.set(tbl.sheetIndex, sheetTables);
      }
      sheetTables.push(tbl);
      const colMap = new Map<string, number>();
      for (let ci = 0; ci < tbl.columns.length; ci++) {
        colMap.set(tbl.columns[ci]!.toLowerCase(), ci);
      }
      this.tableColIndexCache.set(tbl, colMap);
    }

    // Create sheet state objects first so template dep compilation can resolve cross-sheet names
    for (let sIdx = 0; sIdx < norm.sheets.length; sIdx++) {
      const sh = norm.sheets[sIdx]!;
      this.sheetIndexByName.set(sh.name.toLowerCase(), sIdx);
      this.sheets.push({
        name: sh.name,
        state: sh.state,
        pages: new Array<Array<Array<FormulaScalar> | undefined> | null>(NUM_PAGES).fill(null),
        dateCells: new Set<number>(),
        formulas: new Map(),
        formulaRowsByCol: new Map(),
        pointSubs: new Map(),
        rangeSubsByKey: new Map(),
        rangeSubsByColPage: new Map(),
        rangeSubsByCol: new Map(),
        wideRangeSubs: [],
        spillsByAnchor: new Map(),
        spillOwner: new Map(),
        maxRow: -1,
        maxCol: -1,
        hasLookupCache: false,
      });
    }

    for (let sIdx = 0; sIdx < norm.sheets.length; sIdx++) {
      const sh = norm.sheets[sIdx]!;
      const state = this.sheets[sIdx]!;
      this.depCtx.currentSheet = sIdx;
      const colTrackers = new Map<number, ColTemplateTracker>();

      const ingestRow = (r: number, rawRow: ReadonlyArray<CellValue>): void => {
        if (rawRow.length === 0 || r < 0 || r >= EXCEL_MAX_ROWS) {return;}
        const slotRow = new Array<FormulaScalar>(rawRow.length);
        let rowNonEmpty = false;
        for (let c = 0; c < rawRow.length; c++) {
          const cell = rawRow[c];
          if (cell === null || cell === undefined) {
            slotRow[c] = EMPTY_VAL;
            continue;
          }
          rowNonEmpty = true;
          if (c > state.maxCol) {state.maxCol = c;}
          if (cell instanceof Date) {
            state.dateCells.add(cellCoordKey(r, c));
          }
          if (typeof cell === "object" && !(cell instanceof Date) && "formula" in cell) {
            if (cell.value instanceof Date) {
              state.dateCells.add(cellCoordKey(r, c));
            }
            const nodeId = this.nodes.length;
            let ast: FormulaAST | null = null;
            let rowOffset = 0;
            let templateDeps: Array<TemplateDepSpec> | null = null;
            let parseError = false;
            const tracker = colTrackers.get(c);

            if (
              tracker?.template &&
              r >= tracker.template.baseRow &&
              matchesRowTemplate(cell.formula, tracker.template, r - tracker.template.baseRow)
            ) {
              ast = tracker.template.ast;
              rowOffset = r - tracker.template.baseRow;
              templateDeps = tracker.template.deps;
            } else if (tracker && r === tracker.lastRow + 1 && tracker.lastAst) {
              const compiled = compileRowTemplate(
                tracker.lastRow,
                tracker.lastFormula,
                cell.formula,
                tracker.lastAst,
                this.depCtx,
              );
              if (compiled) {
                tracker.template = compiled;
                const prevId = state.formulas.get(cellCoordKey(tracker.lastRow, c));
                if (prevId !== undefined) {
                  this.nodes[prevId]!.ast = compiled.ast;
                  this.nodes[prevId]!.rowOffset = 0;
                  this.nodes[prevId]!.templateDeps = compiled.deps;
                }
                ast = compiled.ast;
                rowOffset = 1;
                templateDeps = compiled.deps;
              } else {
                const cached = this.astCache.get(cell.formula);
                if (cached) {
                  ast = cached;
                } else {
                  try {
                    ast = parseFormulaAST(cell.formula);
                    if (this.astCache.size < 4096) {this.astCache.set(cell.formula, ast);}
                  } catch {
                    parseError = true;
                  }
                }
                tracker.lastRow = r;
                tracker.lastFormula = cell.formula;
                tracker.lastAst = ast;
                tracker.template = null;
              }
            } else {
              const cached = this.astCache.get(cell.formula);
              if (cached) {
                ast = cached;
              } else {
                try {
                  ast = parseFormulaAST(cell.formula);
                  if (this.astCache.size < 4096) {this.astCache.set(cell.formula, ast);}
                } catch {
                  parseError = true;
                }
              }
              colTrackers.set(c, {
                lastRow: r,
                lastFormula: cell.formula,
                lastAst: ast,
                template: null,
              });
            }

            this.nodes.push({
              id: nodeId,
              sheet: sIdx,
              row: r,
              col: c,
              formula: cell.formula,
              ast,
              rowOffset,
              templateDeps,
              parseError,
              isCyclic: false,
              spillTargets: null,
              spillBlockedRange: null,
            });
            state.formulas.set(cellCoordKey(r, c), nodeId);
            let colList = state.formulaRowsByCol.get(c);
            if (!colList) {
              colList = [];
              state.formulaRowsByCol.set(c, colList);
            }
            colList.push({ row: r, nodeId });
            slotRow[c] = cellValueToScalar(cell.value, this.date1904);
          } else {
            slotRow[c] = cellValueToScalar(cell, this.date1904);
          }
        }
        if (rowNonEmpty || !sh.sparseRows) {
          const pIdx = r >>> PAGE_SHIFT;
          let page = state.pages[pIdx];
          if (!page) {
            page = new Array<Array<FormulaScalar> | undefined>(PAGE_SIZE);
            state.pages[pIdx] = page;
          }
          page[r & PAGE_MASK] = slotRow;
          if (r > state.maxRow) {state.maxRow = r;}
        }
      };

      if (sh.sparseRows) {
        for (const entry of sh.sparseRows) {
          ingestRow(entry.rowIdx, entry.cells);
        }
      } else if (sh.rawRows) {
        for (let r = 0; r < sh.rawRows.length; r++) {
          const rawRow = sh.rawRows[r];
          if (rawRow) {ingestRow(r, rawRow);}
        }
      }
    }
    this.sheetNames = this.sheets.map((s) => s.name);

    this.buildDAG();
    this.recalculate();
  }

  private lookupScopeBinding(nameUpper: string): ScopeBinding | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const frame = this.scopes[i]!;
      if (frame.has(nameUpper)) {
        return frame.get(nameUpper);
      }
    }
    return undefined;
  }

  private invokeLambdaValue(lam: LambdaVal, argValues: ReadonlyArray<FormulaValue>): FormulaValue {
    const frame = new Map<string, ScopeBinding>();
    for (const [k, v] of lam.closure) {
      frame.set(k, v);
    }
    for (let i = 0; i < lam.params.length; i++) {
      frame.set(lam.params[i]!, i < argValues.length ? argValues[i]! : OMITTED_MARKER);
    }
    this.scopes.push(frame);
    const prevS = this.evalCtx.currentSheet;
    this.evalCtx.currentSheet = lam.sheet;
    try {
      return this.evalAST(lam.body, lam.sheet, this.evalCtx.currentRow, this.evalCtx.currentCol);
    } finally {
      this.evalCtx.currentSheet = prevS;
      this.scopes.pop();
    }
  }

  private resolveSheetIdx(sheet: number | string): number {
    if (typeof sheet === "number") {
      if (sheet < 0 || sheet >= this.sheets.length) {
        throw new RangeError(`Sheet index out of range: ${sheet}`);
      }
      return sheet;
    }
    const found = this.sheetIndexByName.get(sheet.toLowerCase());
    if (found === undefined) {
      throw new RangeError(`Sheet not found: ${sheet}`);
    }
    return found;
  }

  private resolveSheetRefRange(
    currentSheet: number,
    ref?: ParsedSheetRef,
  ): { s0: number; s1: number } | null {
    if (!ref) {return { s0: currentSheet, s1: currentSheet };}
    const s0 = this.sheetIndexByName.get(ref.sheetStart.toLowerCase());
    if (s0 === undefined) {return null;}
    if (ref.sheetEnd === undefined) {return { s0, s1: s0 };}
    const s1 = this.sheetIndexByName.get(ref.sheetEnd.toLowerCase());
    if (s1 === undefined) {return null;}
    return s0 <= s1 ? { s0, s1 } : { s0: s1, s1: s0 };
  }

  private resolveDefinedNameAST(name: string, sheetIdx: number): FormulaAST | null {
    const up = name.toUpperCase();
    const local = this.definedNames.get(`${sheetIdx}:${up}`);
    if (local) {return local.ast;}
    return this.definedNames.get(up)?.ast ?? null;
  }

  private resolveTableRef(
    tableName: string | null,
    spec: TableRefSpec,
    currentSheet: number,
    currentRow: number,
    currentCol: number,
  ): ResolvedRange | ErrorVal {
    if (tableName !== null) {
      const cached = this.tableRefCache.get(spec);
      if (cached !== undefined) {
        if (cached.kind === "static") {return cached.range;}
        if (cached.kind === "thisRow") {
          if (currentRow < cached.minR || currentRow > cached.maxR) {
            return errVal("#VALUE!");
          }
          return {
            sheetStart: cached.sheetIndex,
            sheetEnd: cached.sheetIndex,
            r0: currentRow,
            c0: cached.c0,
            r1: currentRow,
            c1: cached.c1,
          };
        }
        return cached.err;
      }
    }

    let tbl: TableInfo | undefined;
    if (tableName !== null) {
      tbl = this.tablesByName.get(tableName.toLowerCase());
      if (!tbl) {
        const err = errVal("#NAME?");
        this.tableRefCache.set(spec, { kind: "error", err });
        return err;
      }
    } else {
      const sheetTables = this.tablesBySheet.get(currentSheet);
      if (sheetTables) {
        for (const candidate of sheetTables) {
          if (
            currentRow >= candidate.r0 &&
            currentRow <= candidate.r1 &&
            currentCol >= candidate.c0 &&
            currentCol <= candidate.c1
          ) {
            tbl = candidate;
            break;
          }
        }
      }
      if (!tbl) {return errVal("#VALUE!");}
    }

    let c0 = tbl.c0;
    let c1 = tbl.c1;
    if (spec.colStart !== null) {
      const colMap = this.tableColIndexCache.get(tbl);
      const idx1 = colMap?.get(spec.colStart.toLowerCase());
      if (idx1 === undefined) {
        const err = errVal("#REF!");
        if (tableName !== null) {this.tableRefCache.set(spec, { kind: "error", err });}
        return err;
      }
      if (spec.colEnd !== null) {
        const idx2 = colMap?.get(spec.colEnd.toLowerCase());
        if (idx2 === undefined) {
          const err = errVal("#REF!");
          if (tableName !== null) {this.tableRefCache.set(spec, { kind: "error", err });}
          return err;
        }
        c0 = tbl.c0 + Math.min(idx1, idx2);
        c1 = tbl.c0 + Math.max(idx1, idx2);
      } else {
        c0 = tbl.c0 + idx1;
        c1 = c0;
      }
    }

    const dataR0 = tbl.r0 + tbl.headerRowCount;
    const dataR1 = tbl.r1 - tbl.totalsRowCount;
    let r0 = -1;
    let r1 = -1;

    const quals = spec.qualifiers;
    if (quals.includes("#ALL")) {
      r0 = tbl.r0;
      r1 = tbl.r1;
    } else if (quals.includes("#THIS ROW")) {
      if (tableName !== null) {
        this.tableRefCache.set(spec, {
          kind: "thisRow",
          sheetIndex: tbl.sheetIndex,
          minR: tbl.r0,
          maxR: tbl.r1,
          c0,
          c1,
        });
      }
      if (currentRow < tbl.r0 || currentRow > tbl.r1) {
        return errVal("#VALUE!");
      }
      return {
        sheetStart: tbl.sheetIndex,
        sheetEnd: tbl.sheetIndex,
        r0: currentRow,
        c0,
        r1: currentRow,
        c1,
      };
    } else {
      const hasHeaders = quals.includes("#HEADERS");
      const hasData = quals.includes("#DATA");
      const hasTotals = quals.includes("#TOTALS");
      if (hasHeaders) {
        if (tbl.headerRowCount === 0) {
          const err = errVal("#REF!");
          if (tableName !== null) {this.tableRefCache.set(spec, { kind: "error", err });}
          return err;
        }
        r0 = tbl.r0;
        r1 = tbl.r0 + tbl.headerRowCount - 1;
      }
      if (hasData) {
        if (dataR0 > dataR1) {
          const err = errVal("#REF!");
          if (tableName !== null) {this.tableRefCache.set(spec, { kind: "error", err });}
          return err;
        }
        r0 = r0 === -1 ? dataR0 : Math.min(r0, dataR0);
        r1 = r1 === -1 ? dataR1 : Math.max(r1, dataR1);
      }
      if (hasTotals) {
        if (tbl.totalsRowCount === 0) {
          const err = errVal("#REF!");
          if (tableName !== null) {this.tableRefCache.set(spec, { kind: "error", err });}
          return err;
        }
        const totR0 = tbl.r1 - tbl.totalsRowCount + 1;
        r0 = r0 === -1 ? totR0 : Math.min(r0, totR0);
        r1 = r1 === -1 ? tbl.r1 : Math.max(r1, tbl.r1);
      }
      if (r0 === -1 || r1 === -1) {
        const err = errVal("#REF!");
        if (tableName !== null) {this.tableRefCache.set(spec, { kind: "error", err });}
        return err;
      }
    }

    const range: ResolvedRange = {
      sheetStart: tbl.sheetIndex,
      sheetEnd: tbl.sheetIndex,
      r0,
      c0,
      r1,
      c1,
    };
    if (tableName !== null) {
      this.tableRefCache.set(spec, { kind: "static", range });
    }
    return range;
  }

  private resolveDefinedNameKey(name: string, sheetIdx: number): string {
    const up = name.toUpperCase();
    const localKey = `${sheetIdx}:${up}`;
    return this.definedNames.has(localKey) ? localKey : up;
  }

  private registerRangeBucket(sh: InternalSheetState, bucket: RangeSubBucket): void {
    const colSpan = bucket.c1 - bucket.c0 + 1;
    const pStart = bucket.r0 >>> PAGE_SHIFT;
    const pEnd = bucket.r1 >>> PAGE_SHIFT;
    const pageSpan = pEnd - pStart + 1;
    if (colSpan <= 32 && pageSpan <= 16) {
      for (let c = bucket.c0; c <= bucket.c1; c++) {
        for (let p = pStart; p <= pEnd; p++) {
          const cpKey = (c << PAGE_SHIFT) | p;
          let list = sh.rangeSubsByColPage.get(cpKey);
          if (!list) {
            list = [];
            sh.rangeSubsByColPage.set(cpKey, list);
          }
          list.push(bucket);
        }
      }
    } else if (colSpan <= 64) {
      for (let c = bucket.c0; c <= bucket.c1; c++) {
        let list = sh.rangeSubsByCol.get(c);
        if (!list) {
          list = [];
          sh.rangeSubsByCol.set(c, list);
        }
        list.push(bucket);
      }
    } else {
      sh.wideRangeSubs.push(bucket);
    }
  }

  private collectRangeSubscribers(
    sh: InternalSheetState,
    row: number,
    col: number,
    onNode: (nodeId: number) => void,
  ): void {
    const cpList = sh.rangeSubsByColPage.get((col << PAGE_SHIFT) | (row >>> PAGE_SHIFT));
    if (cpList) {
      for (const bucket of cpList) {
        if (row >= bucket.r0 && row <= bucket.r1 && col >= bucket.c0 && col <= bucket.c1) {
          for (const pid of bucket.nodeIds) {onNode(pid);}
        }
      }
    }
    const cList = sh.rangeSubsByCol.get(col);
    if (cList) {
      for (const bucket of cList) {
        if (row >= bucket.r0 && row <= bucket.r1 && col >= bucket.c0 && col <= bucket.c1) {
          for (const pid of bucket.nodeIds) {onNode(pid);}
        }
      }
    }
    for (const bucket of sh.wideRangeSubs) {
      if (row >= bucket.r0 && row <= bucket.r1 && col >= bucket.c0 && col <= bucket.c1) {
        for (const pid of bucket.nodeIds) {onNode(pid);}
      }
    }
  }

  private addDepEdge(
    u: number,
    s0: number,
    s1: number,
    r0: number,
    c0: number,
    r1: number,
    c1: number,
    adjDeps: Array<Array<number>>,
  ): void {
    if (r0 === r1 && c0 === c1 && s0 === s1) {
      const cKey = cellCoordKey(r0, c0);
      const sh = this.sheets[s0];
      const depNode = sh?.formulas.get(cKey);
      if (depNode !== undefined) {
        adjDeps[u]!.push(depNode);
        if (depNode !== u) {
          let fwd = this.adjFwd[depNode];
          if (!fwd) {
            fwd = [];
            this.adjFwd[depNode] = fwd;
          }
          fwd.push(u);
        }
      } else if (sh) {
        let subs = sh.pointSubs.get(cKey);
        if (!subs) {
          subs = [];
          sh.pointSubs.set(cKey, subs);
        }
        subs.push(u);
      }
      return;
    }

    for (let s = s0; s <= s1; s++) {
      const sh = this.sheets[s];
      if (!sh) {continue;}
      const rKey = `${r0}:${c0}:${r1}:${c1}`;
      let bucket = sh.rangeSubsByKey.get(rKey);
      if (!bucket) {
        bucket = { r0, c0, r1, c1, nodeIds: [] };
        sh.rangeSubsByKey.set(rKey, bucket);
        this.registerRangeBucket(sh, bucket);
      }
      if (bucket.nodeIds.at(-1) !== u) {
        bucket.nodeIds.push(u);
      }
      if (sh.formulas.size === 0) {continue;}
      const addListMatches = (list: ReadonlyArray<{ row: number; nodeId: number }>): void => {
        const start = lowerBoundFormulaRow(list, r0);
        for (let idx = start; idx < list.length; idx++) {
          const entry = list[idx]!;
          if (entry.row > r1) {break;}
          adjDeps[u]!.push(entry.nodeId);
          if (entry.nodeId !== u) {
            let fwd = this.adjFwd[entry.nodeId];
            if (!fwd) {
              fwd = [];
              this.adjFwd[entry.nodeId] = fwd;
            }
            fwd.push(u);
          }
        }
      };
      if (c1 - c0 + 1 <= sh.formulaRowsByCol.size) {
        for (let colIdx = c0; colIdx <= c1; colIdx++) {
          const list = sh.formulaRowsByCol.get(colIdx);
          if (list) {addListMatches(list);}
        }
      } else {
        for (const [colIdx, list] of sh.formulaRowsByCol) {
          if (colIdx < c0 || colIdx > c1) {continue;}
          addListMatches(list);
        }
      }
    }
  }

  private buildDAG(): void {
    const n = this.nodes.length;
    const adjDeps: Array<Array<number>> = new Array<Array<number>>(n);
    this.adjFwd = new Array<Array<number> | undefined>(n);
    for (let u = 0; u < n; u++) {adjDeps[u] = [];}
    for (const sh of this.sheets) {
      sh.pointSubs.clear();
      sh.rangeSubsByKey.clear();
      sh.rangeSubsByColPage.clear();
      sh.rangeSubsByCol.clear();
      sh.wideRangeSubs = [];
    }

    for (let u = 0; u < n; u++) {
      const node = this.nodes[u]!;
      node.isCyclic = false;
      if (node.removed || !node.ast) {continue;}

      if (node.templateDeps !== null) {
        const off = node.rowOffset;
        for (const spec of node.templateDeps) {
          const r0 = spec.r0 + spec.r0Delta * off;
          const r1 = spec.r1 + spec.r1Delta * off;
          this.addDepEdge(u, spec.sheetStart, spec.sheetEnd, r0, spec.c0, r1, spec.c1, adjDeps);
        }
        continue;
      }

      this.depCtx.currentSheet = node.sheet;
      this.depCtx.currentRow = node.row;
      this.depCtx.currentCol = node.col;
      collectDependenciesInto(node.ast, this.depCtx, this.depBuf, this.depStack, node.rowOffset);
      for (const dep of this.depBuf) {
        this.addDepEdge(u, dep.sheetStart, dep.sheetEnd, dep.r0, dep.c0, dep.r1, dep.c1, adjDeps);
      }
    }

    const { order, cyclicNodes } = computeEvaluationOrder(n, adjDeps);
    for (let i = 0; i < n; i++) {
      if (cyclicNodes[i] === 1) {
        this.nodes[i]!.isCyclic = true;
      }
    }
    this.topoOrder = order;
    this.topoRank = new Int32Array(n).fill(-1);
    for (let i = 0; i < order.length; i++) {
      this.topoRank[order[i]!] = i;
    }
    if (this.dirtyEpoch.length < n) {
      this.dirtyEpoch = new Uint32Array(n);
      this.currentEpoch = 1;
    }
  }

  private getScalar(sheet: number, row: number, col: number): FormulaScalar {
    const sh = this.sheets[sheet];
    if (!sh || row < 0 || col < 0 || row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS) {
      return EMPTY_VAL;
    }
    const rArr = getSheetRow(sh, row);
    if (!rArr || col >= rArr.length) {return EMPTY_VAL;}
    return rArr[col] ?? EMPTY_VAL;
  }

  private setScalar(sheet: number, row: number, col: number, val: FormulaScalar): void {
    const sh = this.sheets[sheet];
    if (!sh || row < 0 || col < 0 || row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS) {return;}
    const rArr = ensureSheetRow(sh, row);
    while (rArr.length <= col) {
      rArr.push(EMPTY_VAL);
    }
    rArr[col] = val;
    if (row > sh.maxRow) {sh.maxRow = row;}
    if (col > sh.maxCol) {sh.maxCol = col;}
    if (sh.hasLookupCache) {
      sh.hasLookupCache = false;
      this.lookupCacheBySheet.delete(sheet);
      if (this.lastLookupS === sheet) {
        this.lastLookupMap = null;
      }
    }
  }

  private clearNodeSpill(
    node: FormulaNode,
    changedCells: Array<{ sheet: number; key: number }> | null,
  ): void {
    const sh = this.sheets[node.sheet];
    if (!sh) {return;}
    if (node.spillBlockedRange !== null) {
      node.spillBlockedRange = null;
      this.blockedSpillNodes.delete(node.id);
    }
    if (sh.spillsByAnchor.size > 0) {
      sh.spillsByAnchor.delete(cellCoordKey(node.row, node.col));
    }
    if (!node.spillTargets || node.spillTargets.length === 0) {return;}
    for (const cKey of node.spillTargets) {
      if (sh.spillOwner.get(cKey) === node.id) {
        sh.spillOwner.delete(cKey);
        if (!sh.formulas.has(cKey)) {
          const sr = Math.floor(cKey / EXCEL_MAX_COLS);
          const sc = cKey % EXCEL_MAX_COLS;
          this.setScalar(node.sheet, sr, sc, EMPTY_VAL);
          if (changedCells) {changedCells.push({ sheet: node.sheet, key: cKey });}
        }
      }
    }
    node.spillTargets = null;
  }

  private evalNodeValue(node: FormulaNode): FormulaValue {
    if (node.isCyclic) {return errVal("#REF!");}
    if (node.parseError || !node.ast) {return errVal("#VALUE!");}

    this.nodeEvalSteps = 0;
    this.evalDepth = 0;
    this.activeRowOffset = node.rowOffset;
    const ast = node.ast;
    if (
      this.scopes.length === 0 &&
      (ast.type === "binary" || ast.type === "unary" || ast.type === "percent" || ast.type === "call")
    ) {
      const fast = this.evalNumFast(ast, node.sheet, false);
      if (!Number.isNaN(fast)) {
        return numVal(fast);
      }
    }
    return this.evalAST(ast, node.sheet, node.row, node.col);
  }

  private evalAndStoreNode(
    node: FormulaNode,
    changedCells: Array<{ sheet: number; key: number }> | null,
  ): void {
    if (node.removed) {return;}
    this.clearNodeSpill(node, changedCells);
    const res = this.evalNodeValue(node);
    if (res.kind === "lambda") {
      this.setScalar(node.sheet, node.row, node.col, errVal("#CALC!"));
      return;
    }
    if (res.kind !== "array") {
      this.setScalar(node.sheet, node.row, node.col, res);
      return;
    }
    if (res.rows === 0 || res.cols === 0) {
      this.setScalar(node.sheet, node.row, node.col, errVal("#CALC!"));
      return;
    }
    if (res.rows === 1 && res.cols === 1) {
      this.setScalar(node.sheet, node.row, node.col, res.items[0] ?? EMPTY_VAL);
      return;
    }

    const r1 = node.row + res.rows - 1;
    const c1 = node.col + res.cols - 1;
    if (r1 >= EXCEL_MAX_ROWS || c1 >= EXCEL_MAX_COLS) {
      this.setScalar(node.sheet, node.row, node.col, errVal("#SPILL!"));
      return;
    }

    const sh = this.sheets[node.sheet]!;
    for (let dr = 0; dr < res.rows; dr++) {
      for (let dc = 0; dc < res.cols; dc++) {
        if (dr === 0 && dc === 0) {continue;}
        const rr = node.row + dr;
        const cc = node.col + dc;
        const k = cellCoordKey(rr, cc);
        const existingOwner = sh.spillOwner.get(k);
        if (
          sh.formulas.has(k) ||
          (existingOwner !== undefined && existingOwner !== node.id) ||
          this.getScalar(node.sheet, rr, cc).kind !== "empty"
        ) {
          this.setScalar(node.sheet, node.row, node.col, errVal("#SPILL!"));
          node.spillBlockedRange = { sheet: node.sheet, r0: node.row, c0: node.col, r1, c1 };
          this.blockedSpillNodes.add(node.id);
          return;
        }
      }
    }

    const targets: Array<number> = [];
    for (let dr = 0; dr < res.rows; dr++) {
      for (let dc = 0; dc < res.cols; dc++) {
        const rr = node.row + dr;
        const cc = node.col + dc;
        const val = res.items[dr * res.cols + dc] ?? EMPTY_VAL;
        this.setScalar(node.sheet, rr, cc, val);
        if (!(dr === 0 && dc === 0)) {
          const k = cellCoordKey(rr, cc);
          sh.spillOwner.set(k, node.id);
          targets.push(k);
          if (changedCells) {changedCells.push({ sheet: node.sheet, key: k });}
        }
      }
    }
    node.spillTargets = targets;
    sh.spillsByAnchor.set(cellCoordKey(node.row, node.col), {
      sheet: node.sheet,
      r0: node.row,
      c0: node.col,
      r1,
      c1,
    });
  }

  private evalNumFast(ast: FormulaAST, sheet: number, allowEmptyAsZero: boolean): number {
    switch (ast.type) {
      case "lit":
        return ast.val.kind === "number" ? ast.val.value : Number.NaN;
      case "cell": {
        if (ast.sheet) {
          const sr = this.resolveSheetRefRange(sheet, ast.sheet);
          if (!sr) {return Number.NaN;}
          sheet = sr.s0;
        }
        const r = ast.row + (ast.rowDelta ? ast.rowDelta * this.activeRowOffset : 0);
        const sc = this.getScalar(sheet, r, ast.col);
        if (sc.kind === "number") {return sc.value;}
        if (sc.kind === "empty" && allowEmptyAsZero) {return 0;}
        return Number.NaN;
      }
      case "unary": {
        if (ast.op === "@") {return Number.NaN;}
        const v = this.evalNumFast(ast.arg, sheet, true);
        if (Number.isNaN(v)) {return Number.NaN;}
        const res = ast.op === "-" ? -v : v;
        return Number.isFinite(res) ? res : Number.NaN;
      }
      case "percent": {
        const v = this.evalNumFast(ast.arg, sheet, true);
        if (Number.isNaN(v)) {return Number.NaN;}
        const res = v / 100;
        return Number.isFinite(res) ? res : Number.NaN;
      }
      case "binary": {
        if (ast.op === " " || ast.op === ":" || ast.op === "&") {return Number.NaN;}
        const a = this.evalNumFast(ast.left, sheet, true);
        if (Number.isNaN(a)) {return Number.NaN;}
        const b = this.evalNumFast(ast.right, sheet, true);
        if (Number.isNaN(b)) {return Number.NaN;}
        let res: number;
        switch (ast.op) {
          case "+":
            res = a + b;
            break;
          case "-":
            res = a - b;
            break;
          case "*":
            res = a * b;
            break;
          case "/":
            if (b === 0) {return Number.NaN;}
            res = a / b;
            break;
          case "^": {
            if (a === 0 && b <= 0) {return Number.NaN;}
            res = a ** b;
            break;
          }
          default:
            return Number.NaN;
        }
        return Number.isFinite(res) ? res : Number.NaN;
      }
      case "call": {
        if (ast.fn !== "IF" || ast.args.length < 2 || ast.args.length > 3) {
          return Number.NaN;
        }
        const cond = ast.args[0]!;
        if (cond.type !== "binary") {return Number.NaN;}
        const la = this.evalNumFast(cond.left, sheet, true);
        if (Number.isNaN(la)) {return Number.NaN;}
        const rb = this.evalNumFast(cond.right, sheet, true);
        if (Number.isNaN(rb)) {return Number.NaN;}
        let truth: boolean;
        switch (cond.op) {
          case ">":
            truth = la > rb;
            break;
          case ">=":
            truth = la >= rb;
            break;
          case "<":
            truth = la < rb;
            break;
          case "<=":
            truth = la <= rb;
            break;
          case "=":
            truth = la === rb;
            break;
          case "<>":
            truth = la !== rb;
            break;
          default:
            return Number.NaN;
        }
        if (truth) {
          return this.evalNumFast(ast.args[1]!, sheet, false);
        }
        return ast.args.length === 3 ? this.evalNumFast(ast.args[2]!, sheet, false) : Number.NaN;
      }
      default:
        return Number.NaN;
    }
  }

  private evalAST(ast: FormulaAST, sheet: number, row: number, col: number): FormulaValue {
    if (++this.nodeEvalSteps > MAX_EVAL_STEPS) {
      return errVal("#CALC!");
    }
    if (++this.evalDepth > 128) {
      this.evalDepth--;
      return errVal("#NUM!");
    }
    const res = this.evalASTInner(ast, sheet, row, col);
    this.evalDepth--;
    return res;
  }

  private evalASTInner(ast: FormulaAST, sheet: number, row: number, col: number): FormulaValue {
    switch (ast.type) {
      case "lit":
        return ast.val;
      case "cell": {
        const sr = this.resolveSheetRefRange(sheet, ast.sheet);
        if (!sr) {return errVal("#REF!");}
        const r = ast.row + (ast.rowDelta ? ast.rowDelta * this.activeRowOffset : 0);
        return this.getScalar(sr.s0, r, ast.col);
      }
      case "name": {
        if (!ast.sheet) {
          const bound = this.lookupScopeBinding(ast.name.toUpperCase());
          if (bound !== undefined) {
            return bound === OMITTED_MARKER ? EMPTY_VAL : bound;
          }
        }
        const sr = this.resolveSheetRefRange(sheet, ast.sheet);
        const targetSheet = sr ? sr.s0 : sheet;
        const resolved = this.resolveDefinedNameAST(ast.name, targetSheet);
        if (!resolved) {return errVal("#NAME?");}
        const dnKey = this.resolveDefinedNameKey(ast.name, targetSheet);
        if (this.activeDefinedNames.has(dnKey)) {return errVal("#REF!");}
        this.activeDefinedNames.add(dnKey);
        try {
          return this.evalAST(resolved, targetSheet, row, col);
        } finally {
          this.activeDefinedNames.delete(dnKey);
        }
      }
      case "tableRef": {
        const ref = this.resolveTableRef(ast.tableName, ast.spec, sheet, row, col);
        if ("kind" in ref) {return ref;}
        const rows = Math.max(0, ref.r1 - ref.r0 + 1);
        const cols = Math.max(0, ref.c1 - ref.c0 + 1);
        if (rows === 1 && cols === 1) {
          return this.getScalar(ref.sheetStart, ref.r0, ref.c0);
        }
        if (rows * cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
        let idx = 0;
        for (let r = ref.r0; r <= ref.r1; r++) {
          for (let c = ref.c0; c <= ref.c1; c++) {
            items[idx++] = this.getScalar(ref.sheetStart, r, c);
          }
        }
        return arrVal(rows, cols, items);
      }
      case "union": {
        return errVal("#VALUE!");
      }
      case "range": {
        const ref = this.resolveRefNode(ast, sheet, row, col);
        if (!ref) {return errVal("#REF!");}
        if ("kind" in ref) {return ref;}
        const maxR = ref.r1 >= 1_000_000 ? Math.min(ref.r1, this.sheets[ref.sheetStart]?.maxRow ?? 0) : ref.r1;
        const maxC = ref.c1 >= 16_000 ? Math.min(ref.c1, this.sheets[ref.sheetStart]?.maxCol ?? 0) : ref.c1;
        const rows = Math.max(0, maxR - ref.r0 + 1);
        const cols = Math.max(0, maxC - ref.c0 + 1);
        if (rows * cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
        let idx = 0;
        for (let r = ref.r0; r <= maxR; r++) {
          for (let c = ref.c0; c <= maxC; c++) {
            items[idx++] = this.getScalar(ref.sheetStart, r, c);
          }
        }
        return arrVal(rows, cols, items);
      }
      case "spill": {
        const ref = this.resolveRefNode(ast, sheet, row, col);
        if (!ref) {return errVal("#REF!");}
        if ("kind" in ref) {return ref;}
        const rows = Math.max(0, ref.r1 - ref.r0 + 1);
        const cols = Math.max(0, ref.c1 - ref.c0 + 1);
        if (rows === 1 && cols === 1) {
          return this.getScalar(ref.sheetStart, ref.r0, ref.c0);
        }
        if (rows * cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
        let idx = 0;
        for (let r = ref.r0; r <= ref.r1; r++) {
          for (let c = ref.c0; c <= ref.c1; c++) {
            items[idx++] = this.getScalar(ref.sheetStart, r, c);
          }
        }
        return arrVal(rows, cols, items);
      }
      case "array": {
        const rows = ast.rows.length;
        const cols = rows > 0 ? (ast.rows[0]?.length ?? 0) : 0;
        if (rows * cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
        const items: Array<FormulaScalar> = [];
        for (const r of ast.rows) {
          for (const item of r) {
            items.push(asScalar(this.evalAST(item, sheet, row, col)));
          }
        }
        return arrVal(rows, cols, items);
      }
      case "unary": {
        if (ast.op === "@") {
          const ref = this.resolveRefNode(ast.arg, sheet, row, col);
          if (ref) {
            if ("kind" in ref) {return ref;}
            if (ref.r0 === ref.r1 && ref.c0 === ref.c1) {
              return this.getScalar(ref.sheetStart, ref.r0, ref.c0);
            }
            if (ref.c0 === ref.c1) {
              if (row >= ref.r0 && row <= ref.r1) {
                return this.getScalar(ref.sheetStart, row, ref.c0);
              }
              return errVal("#VALUE!");
            }
            if (ref.r0 === ref.r1) {
              if (col >= ref.c0 && col <= ref.c1) {
                return this.getScalar(ref.sheetStart, ref.r0, col);
              }
              return errVal("#VALUE!");
            }
            if (row >= ref.r0 && row <= ref.r1 && col >= ref.c0 && col <= ref.c1) {
              return this.getScalar(ref.sheetStart, row, col);
            }
            return errVal("#VALUE!");
          }
          const val = this.evalAST(ast.arg, sheet, row, col);
          if (val.kind === "error") {return val;}
          if (val.kind === "lambda") {return errVal("#VALUE!");}
          if (val.kind === "array") {
            return val.rows === 1 && val.cols === 1 ? (val.items[0] ?? EMPTY_VAL) : errVal("#VALUE!");
          }
          return val;
        }
        const val = this.evalAST(ast.arg, sheet, row, col);
        if (val.kind === "lambda") {return errVal("#VALUE!");}
        if (val.kind === "array") {
          const items = val.items.map((it) => {
            const n = coerceToNumber(it);
            return typeof n === "number" ? numVal(ast.op === "-" ? -n : n) : n;
          });
          return arrVal(val.rows, val.cols, items);
        }
        const n = coerceToNumber(val);
        if (typeof n !== "number") {return n;}
        return numVal(ast.op === "-" ? -n : n);
      }
      case "percent": {
        const val = this.evalAST(ast.arg, sheet, row, col);
        if (val.kind === "lambda") {return errVal("#VALUE!");}
        if (val.kind === "array") {
          const items = val.items.map((it) => {
            const n = coerceToNumber(it);
            return typeof n === "number" ? numVal(n / 100) : n;
          });
          return arrVal(val.rows, val.cols, items);
        }
        const n = coerceToNumber(val);
        return typeof n === "number" ? numVal(n / 100) : n;
      }
      case "binary":
        if (ast.op === " " || ast.op === ":") {
          const resolved = this.resolveRefNode(ast, sheet, row, col);
          if (!resolved) {return errVal("#VALUE!");}
          if ("kind" in resolved) {return resolved;}
          return this.materializeRange(resolved);
        }
        return this.evalBinary(ast.op, ast.left, ast.right, sheet, row, col);
      case "invoke": {
        const callee = this.evalAST(ast.callee, sheet, row, col);
        if (callee.kind === "error") {return callee;}
        if (callee.kind !== "lambda") {return errVal("#VALUE!");}
        const argVals = ast.args.map((a) => this.evalAST(a, sheet, row, col));
        return this.invokeLambdaValue(callee, argVals);
      }
      case "call": {
        if (this.scopes.length > 0) {
          const bound = this.lookupScopeBinding(ast.fn);
          if (bound !== undefined) {
            if (bound === OMITTED_MARKER || bound.kind !== "lambda") {
              return bound !== OMITTED_MARKER && bound.kind === "error" ? bound : errVal("#VALUE!");
            }
            const argVals = ast.args.map((a) => this.evalAST(a, sheet, row, col));
            return this.invokeLambdaValue(bound, argVals);
          }
        }
        const prevS = this.evalCtx.currentSheet;
        const prevR = this.evalCtx.currentRow;
        const prevC = this.evalCtx.currentCol;
        this.evalCtx.currentSheet = sheet;
        this.evalCtx.currentRow = row;
        this.evalCtx.currentCol = col;
        const res = evaluateFunctionCall(this.evalCtx, ast.fn, ast.args);
        this.evalCtx.currentSheet = prevS;
        this.evalCtx.currentRow = prevR;
        this.evalCtx.currentCol = prevC;
        return res;
      }
    }
  }

  private resolveRefNode(
    ast: FormulaAST,
    sheet: number,
    row = this.evalCtx.currentRow,
    col = this.evalCtx.currentCol,
  ): ResolvedRange | ErrorVal | null {
    if (ast.type === "tableRef") {
      return this.resolveTableRef(ast.tableName, ast.spec, sheet, row, col);
    }
    if (ast.type === "cell") {
      const sr = this.resolveSheetRefRange(sheet, ast.sheet);
      if (!sr) {return errVal("#REF!");}
      const r = ast.row + (ast.rowDelta ? ast.rowDelta * this.activeRowOffset : 0);
      return {
        sheetStart: sr.s0,
        sheetEnd: sr.s1,
        r0: r,
        c0: ast.col,
        r1: r,
        c1: ast.col,
      };
    }
    if (ast.type === "range") {
      const sr = this.resolveSheetRefRange(sheet, ast.sheet);
      if (!sr) {return errVal("#REF!");}
      const r0 = ast.r0 + (ast.r0Delta ? ast.r0Delta * this.activeRowOffset : 0);
      const r1 = ast.r1 + (ast.r1Delta ? ast.r1Delta * this.activeRowOffset : 0);
      const resolved: ResolvedRange = {
        sheetStart: sr.s0,
        sheetEnd: sr.s1,
        r0,
        c0: ast.c0,
        r1,
        c1: ast.c1,
      };
      return ast.trimMode !== undefined
        ? this.trimResolvedRange(resolved, ast.trimMode)
        : resolved;
    }
    if (ast.type === "spill") {
      const target = this.resolveRefNode(ast.target, sheet, row, col);
      if (!target) {return errVal("#REF!");}
      if ("kind" in target) {return target;}
      const sh = this.sheets[target.sheetStart];
      if (!sh) {return errVal("#REF!");}
      const key = cellCoordKey(target.r0, target.c0);
      const sp = sh.spillsByAnchor.get(key);
      if (sp) {
        return {
          sheetStart: sp.sheet,
          sheetEnd: sp.sheet,
          r0: sp.r0,
          c0: sp.c0,
          r1: sp.r1,
          c1: sp.c1,
        };
      }
      if (!sh.formulas.has(key)) {return errVal("#REF!");}
      const sc = this.getScalar(target.sheetStart, target.r0, target.c0);
      if (sc.kind === "error" && sc.code === "#SPILL!") {return errVal("#SPILL!");}
      return target;
    }
    if (ast.type === "name") {
      if (!ast.sheet && this.scopes.length > 0 && this.lookupScopeBinding(ast.name.toUpperCase()) !== undefined) {
        return null;
      }
      const sr = this.resolveSheetRefRange(sheet, ast.sheet);
      const tgt = sr ? sr.s0 : sheet;
      const resolved = this.resolveDefinedNameAST(ast.name, tgt);
      if (!resolved) {return errVal("#NAME?");}
      const dnKey = this.resolveDefinedNameKey(ast.name, tgt);
      if (this.activeDefinedNames.has(dnKey)) {return errVal("#REF!");}
      this.activeDefinedNames.add(dnKey);
      try {
        return this.resolveRefNode(resolved, tgt, row, col);
      } finally {
        this.activeDefinedNames.delete(dnKey);
      }
    }
    if (ast.type === "binary" && ast.op === ":") {
      const r1 = this.resolveRefNode(ast.left, sheet, row, col);
      const r2 = this.resolveRefNode(ast.right, sheet, row, col);
      if (!r1 || !r2) {return null;}
      if ("kind" in r1) {return r1;}
      if ("kind" in r2) {return r2;}
      const resolved: ResolvedRange = {
        sheetStart: r1.sheetStart,
        sheetEnd: r1.sheetEnd,
        r0: Math.min(r1.r0, r2.r0),
        c0: Math.min(r1.c0, r2.c0),
        r1: Math.max(r1.r1, r2.r1),
        c1: Math.max(r1.c1, r2.c1),
      };
      return ast.trimMode !== undefined
        ? this.trimResolvedRange(resolved, ast.trimMode)
        : resolved;
    }
    if (ast.type === "binary" && ast.op === " ") {
      const r1 = this.resolveRefNode(ast.left, sheet, row, col);
      const r2 = this.resolveRefNode(ast.right, sheet, row, col);
      if (!r1 || !r2) {return null;}
      if ("kind" in r1) {return r1;}
      if ("kind" in r2) {return r2;}
      if (r1.sheetStart !== r2.sheetStart || r1.sheetEnd !== r2.sheetEnd || r1.sheetStart !== r1.sheetEnd) {
        return errVal("#NULL!");
      }
      const rr0 = Math.max(r1.r0, r2.r0);
      const cc0 = Math.max(r1.c0, r2.c0);
      const rr1 = Math.min(r1.r1, r2.r1);
      const cc1 = Math.min(r1.c1, r2.c1);
      if (rr0 > rr1 || cc0 > cc1) {return errVal("#NULL!");}
      return {
        sheetStart: r1.sheetStart,
        sheetEnd: r1.sheetStart,
        r0: rr0,
        c0: cc0,
        r1: rr1,
        c1: cc1,
      };
    }
    return null;
  }

  private trimResolvedRange(ref: ResolvedRange, trimMode: TrimMode): ResolvedRange | ErrorVal {
    return this.trimRangeBoundsImpl(ref, trimMode, trimMode);
  }

  private trimRangeBoundsImpl(
    ref: ResolvedRange,
    trimRows: number,
    trimCols: number,
  ): ResolvedRange | ErrorVal {
    const sh = this.sheets[ref.sheetStart];
    if (!sh) {return errVal("#REF!");}
    const trimLeadR = trimRows === 1 || trimRows === 3;
    const trimTrailR = trimRows === 2 || trimRows === 3;
    const trimLeadC = trimCols === 1 || trimCols === 3;
    const trimTrailC = trimCols === 2 || trimCols === 3;

    let r0 = ref.r0;
    let c0 = ref.c0;
    let r1 =
      trimTrailR || ref.r1 >= 1_000_000
        ? Math.min(ref.r1, sh.maxRow)
        : ref.r1;
    let c1 =
      trimTrailC || ref.c1 >= 16_000
        ? Math.min(ref.c1, sh.maxCol)
        : ref.c1;

    if (r0 > r1 || c0 > c1) {
      return errVal("#CALC!");
    }

    const rowHasData = (r: number): boolean => {
      const page = sh.pages[r >>> PAGE_SHIFT];
      if (!page) {return false;}
      const rArr = page[r & PAGE_MASK];
      if (!rArr || rArr.length <= c0) {return false;}
      const endC = Math.min(c1, rArr.length - 1);
      for (let c = c0; c <= endC; c++) {
        const sc = rArr[c];
        if (sc !== undefined && sc.kind !== "empty") {
          return true;
        }
      }
      return false;
    };

    if (trimLeadR) {
      const scanMaxR = Math.min(r1, sh.maxRow);
      while (r0 <= scanMaxR) {
        if (!sh.pages[r0 >>> PAGE_SHIFT]) {
          r0 = ((r0 >>> PAGE_SHIFT) + 1) << PAGE_SHIFT;
          continue;
        }
        if (rowHasData(r0)) {break;}
        r0++;
      }
      if (r0 > scanMaxR) {
        return errVal("#CALC!");
      }
    }
    if (trimTrailR) {
      while (r1 >= r0) {
        if (!sh.pages[r1 >>> PAGE_SHIFT]) {
          r1 = ((r1 >>> PAGE_SHIFT) << PAGE_SHIFT) - 1;
          continue;
        }
        if (rowHasData(r1)) {break;}
        r1--;
      }
      if (r1 < r0) {
        return errVal("#CALC!");
      }
    }

    if (trimLeadC || trimTrailC) {
      let minC = trimLeadC ? c1 + 1 : c0;
      let maxC = trimTrailC ? c0 - 1 : c1;
      const scanMaxR = Math.min(r1, sh.maxRow);
      const pStart = r0 >>> PAGE_SHIFT;
      const pEnd = scanMaxR >>> PAGE_SHIFT;
      outer: for (let pIdx = pStart; pIdx <= pEnd; pIdx++) {
        const page = sh.pages[pIdx];
        if (!page) {continue;}
        const rowLo = pIdx === pStart ? (r0 & PAGE_MASK) : 0;
        const rowHi = pIdx === pEnd ? (scanMaxR & PAGE_MASK) : PAGE_MASK;
        for (let slot = rowLo; slot <= rowHi; slot++) {
          const rArr = page[slot];
          if (!rArr || rArr.length <= c0) {continue;}
          const rowEndC = Math.min(c1, rArr.length - 1);
          if (trimLeadC && minC > c0) {
            const limitC = Math.min(rowEndC, minC - 1);
            for (let c = c0; c <= limitC; c++) {
              const sc = rArr[c];
              if (sc !== undefined && sc.kind !== "empty") {
                minC = c;
                break;
              }
            }
          }
          if (trimTrailC && maxC < c1) {
            const limitC = Math.max(c0, maxC + 1);
            for (let c = rowEndC; c >= limitC; c--) {
              const sc = rArr[c];
              if (sc !== undefined && sc.kind !== "empty") {
                maxC = c;
                break;
              }
            }
          }
          if (minC === c0 && maxC === c1) {
            break outer;
          }
        }
      }
      if (minC > maxC) {
        return errVal("#CALC!");
      }
      c0 = minC;
      c1 = maxC;
    }

    return {
      sheetStart: ref.sheetStart,
      sheetEnd: ref.sheetEnd,
      r0,
      c0,
      r1,
      c1,
    };
  }

  private materializeRange(ref: ResolvedRange): FormulaValue {
    const maxR = ref.r1 >= 1_000_000 ? Math.min(ref.r1, this.sheets[ref.sheetStart]?.maxRow ?? 0) : ref.r1;
    const maxC = ref.c1 >= 16_000 ? Math.min(ref.c1, this.sheets[ref.sheetStart]?.maxCol ?? 0) : ref.c1;
    const rows = Math.max(0, maxR - ref.r0 + 1);
    const cols = Math.max(0, maxC - ref.c0 + 1);
    if (rows === 1 && cols === 1) {
      return this.getScalar(ref.sheetStart, ref.r0, ref.c0);
    }
    if (rows * cols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
    const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
    let idx = 0;
    for (let r = ref.r0; r <= maxR; r++) {
      for (let c = ref.c0; c <= maxC; c++) {
        items[idx++] = this.getScalar(ref.sheetStart, r, c);
      }
    }
    return arrVal(rows, cols, items);
  }

  private evalBinary(
    op: string,
    leftAst: FormulaAST,
    rightAst: FormulaAST,
    sheet: number,
    row: number,
    col: number,
  ): FormulaValue {
    if (op === " ") {
      const inter = this.resolveRefNode({ type: "binary", op: " ", left: leftAst, right: rightAst }, sheet, row, col);
      if (!inter) {return errVal("#VALUE!");}
      if ("kind" in inter) {return inter;}
      return this.getScalar(inter.sheetStart, inter.r0, inter.c0);
    }

    const lVal = this.evalAST(leftAst, sheet, row, col);
    if (lVal.kind === "error") {return lVal;}
    if (lVal.kind === "lambda") {return errVal("#VALUE!");}
    const rVal = this.evalAST(rightAst, sheet, row, col);
    if (rVal.kind === "error") {return rVal;}
    if (rVal.kind === "lambda") {return errVal("#VALUE!");}
    if (lVal.kind === "array" || rVal.kind === "array") {
      return this.evalBinaryArray(op, lVal, rVal);
    }
    return this.evalBinaryScalar(op, lVal, rVal);
  }

  private evalBinaryArray(op: string, lVal: FormulaValue, rVal: FormulaValue): FormulaValue {
    if (lVal.kind === "lambda" || rVal.kind === "lambda") {return errVal("#VALUE!");}
    const lRows = lVal.kind === "array" ? lVal.rows : 1;
    const lCols = lVal.kind === "array" ? lVal.cols : 1;
    const rRows = rVal.kind === "array" ? rVal.rows : 1;
    const rCols = rVal.kind === "array" ? rVal.cols : 1;
    const rows = Math.max(lRows, rRows);
    const cols = Math.max(lCols, rCols);
    if ((lRows !== 1 && lRows !== rows) || (rRows !== 1 && rRows !== rows) || (lCols !== 1 && lCols !== cols) || (rCols !== 1 && rCols !== cols)) {
      return errVal("#N/A");
    }
    if (rows * cols > MAX_ARRAY_CELLS) {
      return errVal("#NUM!");
    }
    const items: Array<FormulaScalar> = new Array<FormulaScalar>(rows * cols);
    for (let r = 0; r < rows; r++) {
      const lr = lRows === 1 ? 0 : r;
      const rr = rRows === 1 ? 0 : r;
      for (let c = 0; c < cols; c++) {
        const lc = lCols === 1 ? 0 : c;
        const rc = rCols === 1 ? 0 : c;
        const ls = lVal.kind === "array" ? (lVal.items[lr * lCols + lc] ?? EMPTY_VAL) : lVal;
        const rs = rVal.kind === "array" ? (rVal.items[rr * rCols + rc] ?? EMPTY_VAL) : rVal;
        items[r * cols + c] = this.evalBinaryScalar(op, ls, rs);
      }
    }
    return arrVal(rows, cols, items);
  }

  private evalBinaryScalar(op: string, lv: FormulaScalar, rv: FormulaScalar): FormulaScalar {
    if (lv.kind === "error") {return lv;}
    if (rv.kind === "error") {return rv;}

    if (op === "&") {
      const ls = coerceToString(lv);
      if (typeof ls !== "string") {return ls;}
      const rs = coerceToString(rv);
      if (typeof rs !== "string") {return rs;}
      if (ls.length + rs.length > MAX_EXCEL_STR_LEN) {return errVal("#VALUE!");}
      return strVal(ls + rs);
    }

    if (op === "=" || op === "<>" || op === "<" || op === "<=" || op === ">" || op === ">=") {
      const cmp = compareScalars(lv, rv);
      if (typeof cmp !== "number") {return cmp;}
      switch (op) {
        case "=":
          return boolVal(cmp === 0);
        case "<>":
          return boolVal(cmp !== 0);
        case "<":
          return boolVal(cmp < 0);
        case "<=":
          return boolVal(cmp <= 0);
        case ">":
          return boolVal(cmp > 0);
        case ">=":
          return boolVal(cmp >= 0);
      }
    }

    const a = coerceToNumber(lv);
    if (typeof a !== "number") {return a;}
    const b = coerceToNumber(rv);
    if (typeof b !== "number") {return b;}

    switch (op) {
      case "+": {
        const res = a + b;
        return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
      }
      case "-": {
        const res = a - b;
        return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
      }
      case "*": {
        const res = a * b;
        return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
      }
      case "/": {
        if (b === 0) {return errVal("#DIV/0!");}
        const res = a / b;
        return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
      }
      case "^": {
        if (a === 0 && b === 0) {return errVal("#NUM!");}
        if (a === 0 && b < 0) {return errVal("#DIV/0!");}
        const res = a ** b;
        return Number.isFinite(res) ? numVal(res) : errVal("#NUM!");
      }
      default:
        return errVal("#VALUE!");
    }
  }

  private nextDirtyEpoch(): number {
    this.currentEpoch++;
    if (this.currentEpoch >= 0xff_ff_ff_fe) {
      this.dirtyEpoch.fill(0);
      this.currentEpoch = 1;
    }
    return this.currentEpoch;
  }

  private propagateFromSpilledChanges(
    initialChanges: Array<{ sheet: number; key: number }>,
  ): void {
    let pending = initialChanges;
    let hops = 0;
    while (pending.length > 0 && hops < 32) {
      hops++;
      const ep = this.nextDirtyEpoch();
      const queue = this.dirtyQueue;
      queue.length = 0;

      for (const item of pending) {
        const sh = this.sheets[item.sheet];
        if (!sh) {continue;}
        for (const pid of sh.pointSubs.get(item.key) ?? []) {
          if (this.dirtyEpoch[pid] !== ep && !this.nodes[pid]?.removed) {
            this.dirtyEpoch[pid] = ep;
            queue.push(pid);
          }
        }
        const r = Math.floor(item.key / EXCEL_MAX_COLS);
        const c = item.key % EXCEL_MAX_COLS;
        this.collectRangeSubscribers(sh, r, c, (pid) => {
          if (this.dirtyEpoch[pid] !== ep && !this.nodes[pid]?.removed) {
            this.dirtyEpoch[pid] = ep;
            queue.push(pid);
          }
        });
      }

      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++]!;
        for (const nxt of this.adjFwd[cur] ?? []) {
          if (this.dirtyEpoch[nxt] !== ep && !this.nodes[nxt]?.removed) {
            this.dirtyEpoch[nxt] = ep;
            queue.push(nxt);
          }
        }
      }

      if (queue.length === 0) {break;}
      const nextChanges: Array<{ sheet: number; key: number }> = [];
      if (queue.length <= 512) {
        queue.sort((a, b) => this.topoRank[a]! - this.topoRank[b]!);
        for (const nodeId of queue) {
          this.evalAndStoreNode(this.nodes[nodeId]!, nextChanges);
        }
      } else {
        for (const nodeId of this.topoOrder) {
          if (this.dirtyEpoch[nodeId] === ep) {
            this.evalAndStoreNode(this.nodes[nodeId]!, nextChanges);
          }
        }
      }
      pending = nextChanges;
    }
  }

  recalculate(): void {
    if (this.lookupCacheBySheet.size > 0) {
      for (const sIdx of this.lookupCacheBySheet.keys()) {
        const sh = this.sheets[sIdx];
        if (sh) {sh.hasLookupCache = false;}
      }
      this.lookupCacheBySheet.clear();
    }
    this.lastLookupMap = null;
    this.blockedSpillNodes.clear();
    const spilledChanged: Array<{ sheet: number; key: number }> = [];
    const scratch: Array<{ sheet: number; key: number }> = [];
    for (const nodeId of this.topoOrder) {
      const node = this.nodes[nodeId]!;
      if (node.removed) {continue;}
      const hadSpill = node.spillTargets !== null;
      scratch.length = 0;
      this.evalAndStoreNode(node, hadSpill ? scratch : null);
      if (scratch.length > 0) {
        for (const item of scratch) {spilledChanged.push(item);}
      } else {
        const afterTargets = node.spillTargets;
        if (afterTargets !== null && afterTargets.length > 0) {
          for (const k of afterTargets) {
            spilledChanged.push({ sheet: node.sheet, key: k });
          }
        }
      }
    }
    for (const node of this.nodes) {
      if (node.isCyclic && !node.removed) {
        this.setScalar(node.sheet, node.row, node.col, errVal("#REF!"));
      }
    }
    if (spilledChanged.length > 0) {
      this.propagateFromSpilledChanges(spilledChanged);
    }
  }

  private formatCellOutput(sc: FormulaScalar, sh: InternalSheetState, row: number, col: number): CellValue {
    if (
      sc.kind === "number" &&
      this.datesMode !== "serial" &&
      sh.dateCells.size > 0 &&
      sh.dateCells.has(cellCoordKey(row, col))
    ) {
      if (!Number.isFinite(sc.value)) {return sc.value;}
      const d = serialToDate(sc.value, this.date1904);
      if (Number.isNaN(d.getTime())) {return sc.value;}
      return this.datesMode === "iso" ? d.toISOString() : d;
    }
    return scalarToCellValue(sc, this.date1904, this.datesMode);
  }

  getCell(sheet: number | string, row: number, col: number): CellValue {
    const sIdx = this.resolveSheetIdx(sheet);
    const sh = this.sheets[sIdx]!;
    return this.formatCellOutput(this.getScalar(sIdx, row, col), sh, row, col);
  }

  setCell(sheet: number | string, row: number, col: number, value: CellValue): void {
    const sIdx = this.resolveSheetIdx(sheet);
    assertCellBounds(row, col);
    const sh = this.sheets[sIdx]!;
    const key = cellCoordKey(row, col);

    if (typeof value === "object" && value !== null && !(value instanceof Date) && "formula" in value) {
      if (value.value instanceof Date) {sh.dateCells.add(key);}
      else {sh.dateCells.delete(key);}
      let nodeId = sh.formulas.get(key);
      let ast: FormulaAST | null = null;
      let parseError = false;
      try {
        ast = parseFormulaAST(value.formula);
      } catch {
        parseError = true;
      }
      if (nodeId === undefined) {
        nodeId = this.nodes.length;
        this.nodes.push({
          id: nodeId,
          sheet: sIdx,
          row,
          col,
          formula: value.formula,
          ast,
          rowOffset: 0,
          templateDeps: null,
          parseError,
          isCyclic: false,
          spillTargets: null,
          spillBlockedRange: null,
        });
        sh.formulas.set(key, nodeId);
        let list = sh.formulaRowsByCol.get(col);
        if (!list) {
          list = [];
          sh.formulaRowsByCol.set(col, list);
        }
        insertFormulaRowSorted(list, row, nodeId);
      } else {
        const node = this.nodes[nodeId]!;
        this.clearNodeSpill(node, null);
        node.formula = value.formula;
        node.ast = ast;
        node.rowOffset = 0;
        node.templateDeps = null;
        node.parseError = parseError;
        node.removed = false;
      }
      this.setScalar(sIdx, row, col, cellValueToScalar(value.value, this.date1904));
      this.buildDAG();
      this.recalculate();
      return;
    }

    // Data cell update -> O(dirty) incremental topological propagation!
    // Per-sheet lookup cache invalidation happens automatically in setScalar().
    if (value instanceof Date) {sh.dateCells.add(key);}
    else {sh.dateCells.delete(key);}

    const existingFormulaId = sh.formulas.get(key);
    let brokeCycle = false;
    const secondaryChanges: Array<{ sheet: number; key: number }> = [];
    if (existingFormulaId !== undefined) {
      const existingNode = this.nodes[existingFormulaId]!;
      brokeCycle = existingNode.isCyclic;
      this.clearNodeSpill(existingNode, secondaryChanges);
      sh.formulas.delete(key);
      const colList = sh.formulaRowsByCol.get(col);
      if (colList) {
        removeFormulaRowSorted(colList, row);
        if (colList.length === 0) {sh.formulaRowsByCol.delete(col);}
      }
      existingNode.removed = true;
      existingNode.ast = null;
      existingNode.parseError = false;
      existingNode.isCyclic = false;
      const oldFwd = this.adjFwd[existingFormulaId];
      if (oldFwd && oldFwd.length > 0) {
        let subs = sh.pointSubs.get(key);
        if (!subs) {
          subs = [];
          sh.pointSubs.set(key, subs);
        }
        for (const nid of oldFwd) {
          if (!this.nodes[nid]?.removed && !subs.includes(nid)) {
            subs.push(nid);
          }
        }
        this.adjFwd[existingFormulaId] = undefined;
      }
    }

    // Detach any active spill owner on this cell so clearNodeSpill preserves user edit
    const prevSpillOwner = sh.spillOwner.get(key);
    if (prevSpillOwner !== undefined) {
      sh.spillOwner.delete(key);
    }

    this.setScalar(sIdx, row, col, cellValueToScalar(value, this.date1904));

    if (brokeCycle) {
      this.buildDAG();
      this.recalculate();
      return;
    }

    const n = this.nodes.length;
    if (this.dirtyEpoch.length < n) {
      this.dirtyEpoch = new Uint32Array(n);
      this.currentEpoch = 1;
    }
    const ep = this.nextDirtyEpoch();
    const queue = this.dirtyQueue;
    queue.length = 0;

    for (const pid of sh.pointSubs.get(key) ?? []) {
      if (this.dirtyEpoch[pid] !== ep && !this.nodes[pid]?.removed) {
        this.dirtyEpoch[pid] = ep;
        queue.push(pid);
      }
    }
    this.collectRangeSubscribers(sh, row, col, (pid) => {
      if (this.dirtyEpoch[pid] !== ep && !this.nodes[pid]?.removed) {
        this.dirtyEpoch[pid] = ep;
        queue.push(pid);
      }
    });
    if (prevSpillOwner !== undefined && this.dirtyEpoch[prevSpillOwner] !== ep && !this.nodes[prevSpillOwner]?.removed) {
      this.dirtyEpoch[prevSpillOwner] = ep;
      queue.push(prevSpillOwner);
    }
    if (this.blockedSpillNodes.size > 0) {
      for (const nid of this.blockedSpillNodes) {
        const node = this.nodes[nid]!;
        const br = node.spillBlockedRange;
        if (
          !node.removed &&
          br &&
          br.sheet === sIdx &&
          row >= br.r0 &&
          row <= br.r1 &&
          col >= br.c0 &&
          col <= br.c1 &&
          this.dirtyEpoch[nid] !== ep
        ) {
          this.dirtyEpoch[nid] = ep;
          queue.push(nid);
        }
      }
    }
    for (const sc of secondaryChanges) {
      const scSh = this.sheets[sc.sheet];
      if (!scSh) {continue;}
      for (const pid of scSh.pointSubs.get(sc.key) ?? []) {
        if (this.dirtyEpoch[pid] !== ep && !this.nodes[pid]?.removed) {
          this.dirtyEpoch[pid] = ep;
          queue.push(pid);
        }
      }
      const sr = Math.floor(sc.key / EXCEL_MAX_COLS);
      const scol = sc.key % EXCEL_MAX_COLS;
      this.collectRangeSubscribers(scSh, sr, scol, (pid) => {
        if (this.dirtyEpoch[pid] !== ep && !this.nodes[pid]?.removed) {
          this.dirtyEpoch[pid] = ep;
          queue.push(pid);
        }
      });
    }

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      for (const nxt of this.adjFwd[cur] ?? []) {
        if (this.dirtyEpoch[nxt] !== ep && !this.nodes[nxt]?.removed) {
          this.dirtyEpoch[nxt] = ep;
          queue.push(nxt);
        }
      }
    }
    if (queue.length === 0) {return;}

    const evalSpillChanges: Array<{ sheet: number; key: number }> = [];
    if (queue.length <= 512) {
      queue.sort((a, b) => this.topoRank[a]! - this.topoRank[b]!);
      for (const nodeId of queue) {
        this.evalAndStoreNode(this.nodes[nodeId]!, evalSpillChanges);
      }
    } else {
      for (const nodeId of this.topoOrder) {
        if (this.dirtyEpoch[nodeId] === ep) {
          this.evalAndStoreNode(this.nodes[nodeId]!, evalSpillChanges);
        }
      }
    }
    if (evalSpillChanges.length > 0) {
      this.propagateFromSpilledChanges(evalSpillChanges);
    }
  }

  getPrecedents(sheet: number | string, row: number, col: number): Array<CellCoord> {
    const sIdx = this.resolveSheetIdx(sheet);
    assertCellBounds(row, col);
    const sh = this.sheets[sIdx];
    const nodeId = sh?.formulas.get(cellCoordKey(row, col));
    if (nodeId === undefined) {return [];}
    const node = this.nodes[nodeId]!;
    if (node.removed || !node.ast) {return [];}

    const targets: Array<DepTarget> = [];
    if (node.templateDeps !== null) {
      const off = node.rowOffset;
      for (const spec of node.templateDeps) {
        targets.push({
          sheetStart: spec.sheetStart,
          sheetEnd: spec.sheetEnd,
          r0: spec.r0 + spec.r0Delta * off,
          c0: spec.c0,
          r1: spec.r1 + spec.r1Delta * off,
          c1: spec.c1,
        });
      }
    } else {
      this.depCtx.currentSheet = node.sheet;
      this.depCtx.currentRow = node.row;
      this.depCtx.currentCol = node.col;
      collectDependenciesInto(node.ast, this.depCtx, this.depBuf, this.depStack, node.rowOffset);
      for (const d of this.depBuf) {targets.push(d);}
    }

    const seen = new Set<string>();
    const out: Array<CellCoord> = [];
    for (const d of targets) {
      for (let s = d.sheetStart; s <= d.sheetEnd; s++) {
        const tSheet = this.sheets[s];
        if (!tSheet) {continue;}
        const maxR = Math.min(d.r1, Math.max(d.r0, tSheet.maxRow));
        const maxC = Math.min(d.c1, Math.max(d.c0, tSheet.maxCol));
        for (let r = d.r0; r <= maxR; r++) {
          for (let c = d.c0; c <= maxC; c++) {
            const k = `${s}:${r}:${c}`;
            if (!seen.has(k)) {
              seen.add(k);
              out.push({ sheet: s, sheetName: tSheet.name, row: r, col: c });
            }
          }
        }
      }
    }
    return out;
  }

  getDependents(sheet: number | string, row: number, col: number): Array<CellCoord> {
    const sIdx = this.resolveSheetIdx(sheet);
    assertCellBounds(row, col);
    const sh = this.sheets[sIdx];
    if (!sh) {return [];}
    const key = cellCoordKey(row, col);
    const nodeIds = new Set<number>();

    for (const pid of sh.pointSubs.get(key) ?? []) {
      if (!this.nodes[pid]?.removed) {nodeIds.add(pid);}
    }
    this.collectRangeSubscribers(sh, row, col, (pid) => {
      if (!this.nodes[pid]?.removed) {nodeIds.add(pid);}
    });
    const fid = sh.formulas.get(key);
    if (fid !== undefined) {
      for (const nxt of this.adjFwd[fid] ?? []) {
        if (!this.nodes[nxt]?.removed) {nodeIds.add(nxt);}
      }
    }

    const out: Array<CellCoord> = [];
    for (const nid of nodeIds) {
      const node = this.nodes[nid]!;
      out.push({
        sheet: node.sheet,
        sheetName: this.sheets[node.sheet]!.name,
        row: node.row,
        col: node.col,
      });
    }
    out.sort((a, b) => a.sheet - b.sheet || a.row - b.row || a.col - b.col);
    return out;
  }

  getSpillRange(sheet: number | string, row: number, col: number): SpillRange | null {
    const sIdx = this.resolveSheetIdx(sheet);
    assertCellBounds(row, col);
    const sh = this.sheets[sIdx];
    if (!sh) {return null;}
    const key = cellCoordKey(row, col);
    const direct = sh.spillsByAnchor.get(key);
    if (direct) {return direct;}
    const owner = sh.spillOwner.get(key);
    if (owner !== undefined) {
      const ownerNode = this.nodes[owner]!;
      return sh.spillsByAnchor.get(cellCoordKey(ownerNode.row, ownerNode.col)) ?? null;
    }
    return null;
  }

  getSheetValues(sheet: number | string, includeFormulas = false): Array<Array<CellValue>> {
    const sIdx = this.resolveSheetIdx(sheet);
    const sh = this.sheets[sIdx]!;
    const maxR = sh.maxRow;
    if (maxR < 0) {return [];}
    const out: Array<Array<CellValue>> = [];
    const maxPage = maxR >>> PAGE_SHIFT;
    for (let pIdx = 0; pIdx <= maxPage; pIdx++) {
      const page = sh.pages[pIdx];
      if (!page) {continue;}
      const baseRow = pIdx << PAGE_SHIFT;
      const hi = pIdx === maxPage ? (maxR & PAGE_MASK) : PAGE_MASK;
      for (let slot = 0; slot <= hi; slot++) {
        const rowArr = page[slot];
        if (!rowArr || rowArr.length === 0) {continue;}
        const r = baseRow + slot;
        const outRow = new Array<CellValue>(rowArr.length);
        for (let c = 0; c < rowArr.length; c++) {
          const sc = rowArr[c] ?? EMPTY_VAL;
          const val = this.formatCellOutput(sc, sh, r, c);
          if (includeFormulas) {
            const nid = sh.formulas.get(cellCoordKey(r, c));
            if (nid !== undefined) {
              outRow[c] = { formula: this.nodes[nid]!.formula, value: val };
              continue;
            }
          }
          outRow[c] = val;
        }
        out.push(outRow);
      }
    }
    return out;
  }

  toWorkbook(options?: { formulas?: boolean }): Workbook<Array<CellValue>> {
    const incF = options?.formulas ?? false;
    return {
      date1904: this.date1904,
      sheets: this.sheets.map((sh, index) => ({
        name: sh.name,
        index,
        state: sh.state,
        rows: this.getSheetValues(index, incF),
      })),
    };
  }

  toBytes(options?: { compressionLevel?: number; strings?: "shared" | "inline" }): Uint8Array {
    const sheetInputs: Array<EncodeSheetInput> = this.sheets.map((sh, idx) => {
      const data: Array<Array<EncodeCell>> = [];
      for (let r = 0; r <= sh.maxRow; r++) {
        const rowArr = getSheetRow(sh, r);
        if (!rowArr) {
          data.push([]);
          continue;
        }
        const outRow = new Array<EncodeCell>(rowArr.length);
        for (let c = 0; c < rowArr.length; c++) {
          const val = scalarToCellValue(rowArr[c] ?? EMPTY_VAL, this.date1904, "serial");
          const nid = sh.formulas.get(cellCoordKey(r, c));
          if (nid !== undefined) {
            outRow[c] = { formula: this.nodes[nid]!.formula, value: val };
          } else {
            outRow[c] = val;
          }
        }
        data.push(outRow);
      }
      return { name: sh.name || `Sheet${idx + 1}`, header: false, data };
    });
    return encodeWorkbookSync(sheetInputs, {
      compressionLevel: options?.compressionLevel ?? 1,
      strings: options?.strings ?? "shared",
      date1904: this.date1904,
    });
  }
}

export function createFormulaEngine(
  input: EngineSource,
  options?: FormulaEngineOptions,
): FormulaEngine {
  return new FormulaEngineImpl(input, options);
}

export function evaluateWorkbook(
  input: EngineSource,
  options?: FormulaEngineOptions,
): Workbook<Array<CellValue>> {
  const engine = new FormulaEngineImpl(input, options);
  return engine.toWorkbook({ formulas: options?.formulas });
}
