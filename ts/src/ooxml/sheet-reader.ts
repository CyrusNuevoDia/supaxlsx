import { XLSXFormatError, XLSXSecurityError } from "../errors";
import type {
  CellValue,
  ColWidthInfo,
  FreezePane,
  HyperlinkInfo,
  SheetMetadata,
} from "../types";
import { decodeExcelEscapes, decodeXMLEntities } from "../xml/entities";
import { StreamingXMLScanner, hasHighByte as fastHasHighByte } from "../xml/scanner";
import {
  WASM_CHUNK_SIZE,
  WASM_CROSSOVER_BYTES,
  WASM_MAX_DATE_XFS,
  WASM_MAX_KEEP_COLS,
  getWasmScanner,
} from "../xml/wasm-simd";
import type { WasmScannerState } from "../xml/wasm-simd";
import type { ZipReader } from "../zip/reader";
import {
  colIndexToLetters,
  lettersToColIndex,
  parseCellRef,
  parseRangeRef,
} from "./cell-ref";
import { dateToSerial, parseISODateString, serialToDate } from "./dates";
import type { ParsedStyles } from "./styles";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const latin1Decoder = new TextDecoder("latin1");

const CELL_TYPE_N = 0;
const CELL_TYPE_S = 1;
const CELL_TYPE_B = 2;
const CELL_TYPE_E = 3;
const CELL_TYPE_STR = 4;
const CELL_TYPE_INLINE = 5;
const CELL_TYPE_D = 6;

interface SharedFormulaDef {
  formula: string;
  masterRow: number;
  masterCol: number;
}

export interface SheetReadContext {
  zip?: ZipReader;
  target: string;
  sharedStrings: ReadonlyArray<string>;
  styles: ParsedStyles;
  date1904: boolean;
  datesMode: "date" | "iso" | "serial";
  includeFormulas: boolean;
  includeMetadata: boolean;
  useWASM: boolean | "auto";
  /** Optional column keep mask (indexed by 0-based col index). If set, skip non-projected cells after header. */
  shouldKeepCol?: (colIdx: number) => boolean;
  /** Optional dense byte keep mask aligned with 0-based column index for WASM projection pushdown. */
  keepMask?: Uint8Array | null;
  /** Set true while awaiting row-1 header resolution so WASM defers until keepMask is ready. */
  awaitingHeader?: boolean;
  onRow: (rowValues: Array<CellValue>, rowLen: number, rowIdx: number) => boolean | void;
  /** Optional zero-copy WASM batch hook bypassing per-row JS Array materialization. */
  onWasmBatch?: (wasm: WasmScannerState, numRows: number) => boolean | void;
}

function decodeShortAscii(buf: Uint8Array, start: number, len: number): string {
  let out = "";
  let i = start;
  const end = start + len;
  while (i + 8 <= end) {
    out += String.fromCharCode(
      buf[i]!,
      buf[i + 1]!,
      buf[i + 2]!,
      buf[i + 3]!,
      buf[i + 4]!,
      buf[i + 5]!,
      buf[i + 6]!,
      buf[i + 7]!,
    );
    i += 8;
  }
  while (i < end) {
    out += String.fromCharCode(buf[i++]!);
  }
  return out;
}

function decodeTextSlice(buf: Uint8Array, start: number, end: number, hasNonAscii: boolean): string {
  const len = end - start;
  if (len <= 0) {return "";}
  if (!hasNonAscii) {
    if (len <= 32) {
      if (len === 1) {return String.fromCharCode(buf[start]!);}
      if (len === 2) {return String.fromCharCode(buf[start]!, buf[start + 1]!);}
      if (len === 3) {return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!);}
      if (len === 4) {return String.fromCharCode(buf[start]!, buf[start + 1]!, buf[start + 2]!, buf[start + 3]!);}
      return decodeShortAscii(buf, start, len);
    }
    return latin1Decoder.decode(buf.subarray(start, end));
  }
  try {
    return utf8FatalDecoder.decode(buf.subarray(start, end));
  } catch {
    throw new XLSXSecurityError("Invalid UTF-8 byte sequence in worksheet XML");
  }
}

function parseFastIntBytes(buf: Uint8Array, start: number, end: number): number {
  let i = start;
  while (i < end && buf[i]! <= 32) {i++;}
  let val = 0;
  while (i < end) {
    const d = buf[i]! - 48;
    if (d < 0 || d > 9) {break;}
    val = val * 10 + d;
    i++;
  }
  return val;
}

function parseStrictUintBytes(buf: Uint8Array, start: number, end: number): number {
  let s = start;
  let e = end;
  while (s < e && buf[s]! <= 32) {s++;}
  while (e > s && buf[e - 1]! <= 32) {e--;}
  if (s >= e) {return -1;}
  let val = 0;
  for (let i = s; i < e; i++) {
    const d = buf[i]! - 48;
    if (d < 0 || d > 9) {return -1;}
    val = val * 10 + d;
  }
  return val;
}

const POW10 = [
  1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
];

function parseFastNumberBytes(buf: Uint8Array, start: number, end: number): number | null {
  let s = start;
  let e = end;
  while (s < e && buf[s]! <= 32) {s++;}
  while (e > s && buf[e - 1]! <= 32) {e--;}
  if (s >= e) {return null;}

  let neg = false;
  let i = s;
  if (buf[i] === 0x2d) {
    neg = true;
    i++;
  } else if (buf[i] === 0x2b) {
    i++;
  }
  if (i >= e) {return null;}

  // Zero-allocation integer & simple decimal path when total digits <= 14 (exact in f64)
  if (e - i <= 15) {
    let mantissa = 0;
    let digits = 0;
    let fracDigits = 0;
    let seenDot = false;
    let valid = true;
    for (let k = i; k < e; k++) {
      const c = buf[k]!;
      if (c >= 48 && c <= 57) {
        if (digits === 14) {
          valid = false;
          break;
        }
        mantissa = mantissa * 10 + (c - 48);
        digits++;
        if (seenDot) {fracDigits++;}
      } else if (c === 0x2e && !seenDot) {
        seenDot = true;
      } else {
        valid = false;
        break;
      }
    }
    if (valid && digits > 0) {
      const val = fracDigits === 0 ? mantissa : mantissa / POW10[fracDigits]!;
      return neg ? (val === 0 ? -0 : -val) : val;
    }
  }

  const str = latin1Decoder.decode(buf.subarray(s, e));
  const n = Number(str);
  return Number.isNaN(n) ? null : n;
}

function shiftSharedFormula(formula: string, dRow: number, dCol: number): string {
  if (dRow === 0 && dCol === 0) {return formula;}
  let out = "";
  let i = 0;
  const len = formula.length;
  while (i < len) {
    const ch = formula.charCodeAt(i);
    if (ch === 34) {
      // Skip string literal "..."
      const start = i++;
      while (i < len) {
        if (formula.charCodeAt(i) === 34) {
          i++;
          if (i < len && formula.charCodeAt(i) === 34) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      out += formula.slice(start, i);
      continue;
    }
    if (ch === 39) {
      // Skip quoted sheet name '...'
      const start = i++;
      while (i < len) {
        if (formula.charCodeAt(i) === 39) {
          i++;
          if (i < len && formula.charCodeAt(i) === 39) {
            i++;
            continue;
          }
          break;
        }
        i++;
      }
      out += formula.slice(start, i);
      continue;
    }
    // Check boundary for cell ref ($ or A-Z)
    const prev = i > 0 ? formula.charCodeAt(i - 1) : 0;
    const isPrevIdent =
      (prev >= 65 && prev <= 90) ||
      (prev >= 97 && prev <= 122) ||
      (prev >= 48 && prev <= 57) ||
      prev === 95;
    if (!isPrevIdent && (ch === 36 || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122))) {
      let j = i;
      const colAbs = formula.charCodeAt(j) === 36;
      if (colAbs) {j++;}
      const colStart = j;
      while (j < len) {
        const c = formula.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {j++;}
        else {break;}
      }
      const colLen = j - colStart;
      if (colLen >= 1 && colLen <= 3 && j < len) {
        const rowAbs = formula.charCodeAt(j) === 36;
        if (rowAbs) {j++;}
        const rowStart = j;
        while (j < len) {
          const d = formula.charCodeAt(j);
          if (d >= 48 && d <= 57) {j++;}
          else {break;}
        }
        const rowLen = j - rowStart;
        const nextCh = j < len ? formula.charCodeAt(j) : 0;
        const isFuncOrIdent =
          nextCh === 40 || // '('
          nextCh === 33 || // '!' (sheet prefix e.g. Q1!C2)
          (nextCh >= 65 && nextCh <= 90) ||
          (nextCh >= 97 && nextCh <= 122) ||
          nextCh === 95;
        if (rowLen >= 1 && !isFuncOrIdent) {
          const colStr = formula.slice(colStart, colStart + colLen);
          const colIdx = lettersToColIndex(colStr);
          const rowNum = Number.parseInt(formula.slice(rowStart, j), 10);
          if (colIdx >= 0 && colIdx < 16_384 && rowNum >= 1 && rowNum <= 1_048_576) {
            const shiftedCol = colAbs ? colIdx : colIdx + dCol;
            const shiftedRow = rowAbs ? rowNum : rowNum + dRow;
            if (shiftedCol < 0 || shiftedCol >= 16_384 || shiftedRow < 1 || shiftedRow > 1_048_576) {
              out += "#REF!";
            } else {
              const newCol = colAbs ? colStr : colIndexToLetters(shiftedCol);
              out += `${colAbs ? "$" : ""}${newCol}${rowAbs ? "$" : ""}${shiftedRow}`;
            }
            i = j;
            continue;
          }
        }
      }
    }
    out += formula[i]!;
    i++;
  }
  return out;
}

function matchName(buf: Uint8Array, s: number, e: number, target: string): boolean {
  let start = s;
  for (let i = s; i < e; i++) {
    if (buf[i] === 0x3a) {
      start = i + 1;
      break;
    }
  }
  if (e - start !== target.length) {return false;}
  for (let i = 0; i < target.length; i++) {
    if (buf[start + i] !== target.charCodeAt(i)) {return false;}
  }
  return true;
}

interface TagEndResult {
  gt: number;
  quote: number;
}

interface CellCoordResult {
  row: number;
  col: number;
}

function findTagEndQuote(
  buf: Uint8Array,
  start: number,
  end: number,
  initQuote: number,
): TagEndResult {
  let quote = initQuote;
  for (let i = start; i < end; i++) {
    const b = buf[i]!;
    if (quote !== 0) {
      if (b === quote) {quote = 0;}
    } else if (b === 0x22 || b === 0x27) {
      quote = b;
    } else if (b === 0x3e) {
      return { gt: i, quote: 0 };
    }
  }
  return { gt: -1, quote };
}

function findSafeUtf8End(buf: Uint8Array, limit: number): number {
  if (limit <= 0) {return 0;}
  let i = limit - 1;
  const minStart = Math.max(0, limit - 4);
  while (i > minStart && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  const lead = buf[i]!;
  if (lead < 0x80) {return limit;}
  const expected = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  return i + expected > limit ? i : limit;
}

function parseCellRefBytesStrict(
  buf: Uint8Array,
  start: number,
  end: number,
): CellCoordResult {
  let i = start;
  let col = 0;
  let colChars = 0;
  while (i < end) {
    const c = buf[i]!;
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
      colChars++;
      i++;
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
      colChars++;
      i++;
    } else {
      break;
    }
    if (colChars > 3) {
      throw new XLSXFormatError("Cell column reference exceeds Excel limit");
    }
  }
  if (colChars === 0 || i >= end) {
    throw new XLSXFormatError(`Invalid cell reference: ${latin1Decoder.decode(buf.subarray(start, end))}`);
  }
  let row = 0;
  let rowChars = 0;
  while (i < end) {
    const d = buf[i]! - 48;
    if (d < 0 || d > 9) {
      throw new XLSXFormatError(`Invalid cell reference: ${latin1Decoder.decode(buf.subarray(start, end))}`);
    }
    row = row * 10 + d;
    rowChars++;
    if (row > 1_048_576) {
      throw new XLSXFormatError(`Cell row index ${row} exceeds Excel limit`);
    }
    i++;
  }
  if (rowChars === 0 || row < 1 || col < 1 || col > 16_384) {
    throw new XLSXFormatError(`Cell reference out of Excel bounds: ${latin1Decoder.decode(buf.subarray(start, end))}`);
  }
  return { row: row - 1, col: col - 1 };
}

function hasNonWhitespace(buf: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (buf[i]! > 32) {return true;}
  }
  return false;
}

function findThreeBytes(
  buf: Uint8Array,
  start: number,
  end: number,
  b0: number,
  b1: number,
  b2: number,
): number {
  for (let i = start; i + 2 < end; i++) {
    if (buf[i] === b0 && buf[i + 1] === b1 && buf[i + 2] === b2) {return i;}
  }
  return -1;
}

function findTwoBytes(buf: Uint8Array, start: number, end: number, b0: number, b1: number): number {
  for (let i = start; i + 1 < end; i++) {
    if (buf[i] === b0 && buf[i + 1] === b1) {return i;}
  }
  return -1;
}

function hasHighByte(buf: Uint8Array, start: number, end: number): boolean {
  return fastHasHighByte(buf, start, end);
}

export class SheetXMLReader {
  private readonly ctx: SheetReadContext;
  private wasmDateXfLen = -1;
  private wasmKeepMaskRef: Uint8Array | null = null;
  private wasmKeepLen = 0;
  private wasmConsecutiveBails = 0;
  private wasmCooldownUntil = 0;
  private totalOffset = 0;
  private carry: Uint8Array | null = null;
  private carryLen = 0;
  private stopped = false;
  private inComment = false;
  private inPI = false;
  private inCdata = false;
  private inTag = false;
  private inTagQuote = 0;
  private tagScanOffset = 0;

  // Row & cell state
  private inSheetData = false;
  private inRow = false;
  private currentRowIdx = -1;
  private rowCells: Array<CellValue> = [];
  private rowMaxCol = -1;
  private rowHasNonNullCell = false;

  private inCell = false;
  private cellCol = -1;
  private cellType = CELL_TYPE_N;
  private cellStyle = 0;
  private skipCell = false;
  private skippedCellHasData = false;

  private inV = false;
  private inT = false;
  private inF = false;
  private phoneticDepth = 0;
  private vStartText = "";
  private vByteStart = -1;
  private vByteEnd = -1;
  private vBuf: Uint8Array | null = null;
  private vHasNum = false;
  private vDirectNum = 0;
  private vHasSst = false;
  private vDirectSst = -1;
  private tParts: Array<string> = [];
  private fText = "";
  private fType = "";
  private fSi = "";
  private hasFormula = false;
  private readonly sharedFormulas = new Map<string, SharedFormulaDef>();

  // Metadata state
  readonly metadata: SheetMetadata = {
    merges: [],
    hyperlinks: [],
    colWidths: [],
  };
  private readonly hyperlinkRels = new Map<string, string>();
  private inCols = false;

  constructor(ctx: SheetReadContext) {
    this.ctx = ctx;
    if (ctx.includeMetadata) {
      this.loadSheetRels();
    }
  }

  enterSheetData(): void {
    this.inSheetData = true;
  }

  private loadSheetRels(): void {
    if (!this.ctx.zip) {return;}
    const target = this.ctx.target;
    const slash = target.lastIndexOf("/");
    const dir = slash === -1 ? "" : target.slice(0, slash);
    const base = slash === -1 ? target : target.slice(slash + 1);
    const relsPath = dir ? `${dir}/_rels/${base}.rels` : `_rels/${base}.rels`;
    const bytes = this.ctx.zip.readEntry(relsPath);
    if (!bytes) {return;}
    const scanner = new StreamingXMLScanner({
      onOpenTag: (name, attrs) => {
        if (name === "Relationship" && attrs.Id && attrs.Target) {
          this.hyperlinkRels.set(attrs.Id, attrs.Target);
        }
      },
    }, false);
    scanner.push(bytes);
    scanner.finish();
  }

  push(chunk: Uint8Array): boolean {
    if (this.stopped || chunk.length === 0) {return !this.stopped;}
    let buf: Uint8Array;
    let totalLen: number;
    if (this.carry && this.carryLen > 0) {
      totalLen = this.carryLen + chunk.length;
      if (this.carry.length < totalLen) {
        const grown = new Uint8Array(Math.max(totalLen, this.carry.length * 2));
        grown.set(this.carry.subarray(0, this.carryLen));
        this.carry = grown;
      }
      this.carry.set(chunk, this.carryLen);
      buf = this.carry.subarray(0, totalLen);
      this.carryLen = 0;
    } else {
      buf = chunk;
      totalLen = chunk.length;
    }

    const consumed = this.scanBuffer(buf, totalLen, false);
    if (!this.stopped && consumed < totalLen) {
      const rem = totalLen - consumed;
      if (!this.carry || this.carry.length < rem) {
        this.carry = new Uint8Array(Math.max(rem, 8192));
      }
      this.carry.set(buf.subarray(consumed, totalLen), 0);
      this.carryLen = rem;
    }
    return !this.stopped;
  }

  finish(): void {
    if (this.stopped) {return;}
    if (this.carry && this.carryLen > 0) {
      const buf = this.carry.subarray(0, this.carryLen);
      const consumed = this.scanBuffer(buf, this.carryLen, true);
      if (!this.stopped && consumed < this.carryLen) {
        for (let i = consumed; i < this.carryLen; i++) {
          if (buf[i]! > 32) {
            throw new XLSXFormatError("Truncated XML at end of worksheet");
          }
        }
      }
      this.carryLen = 0;
    }
    if (!this.stopped && (this.inComment || this.inPI || this.inCdata || this.inTag)) {
      throw new XLSXFormatError("Truncated XML at end of worksheet");
    }
    if (this.inRow && !this.stopped) {
      this.emitRow();
    }
  }

  private flushVBytes(buf: Uint8Array, endPos: number, hasNonAscii: boolean): void {
    if (this.inV && this.vByteStart >= 0 && this.vBuf === buf) {
      if (endPos > this.vByteStart) {
        const raw = decodeTextSlice(buf, this.vByteStart, endPos, hasNonAscii);
        const decoded = raw.includes("&") ? decodeXMLEntities(raw) : raw;
        this.vStartText += decoded;
      }
      this.vByteStart = -1;
      this.vByteEnd = -1;
      this.vBuf = null;
    }
  }

  private appendCdataContent(buf: Uint8Array, start: number, end: number, hasNonAscii: boolean): void {
    if (end <= start) {return;}
    if (this.skipCell) {
      if (this.inV) {
        if (this.cellType === CELL_TYPE_N) {
          if (hasNonWhitespace(buf, start, end)) {this.skippedCellHasData = true;}
        } else if (this.cellType !== CELL_TYPE_S) {
          this.skippedCellHasData = true;
        }
      } else if ((this.inT && this.phoneticDepth === 0) || (this.inF && this.ctx.includeFormulas)) {
        this.skippedCellHasData = true;
      }
      return;
    }
    const text = decodeTextSlice(buf, start, end, hasNonAscii);
    if (this.inV) {this.vStartText += text;}
    else if (this.inT && this.phoneticDepth === 0) {this.tParts.push(text);}
    else if (this.inF) {this.fText += text;}
  }

  private processTagAt(
    buf: Uint8Array,
    lt: number,
    gt: number,
    end: number,
    hasNonAscii: boolean,
  ): number {
    const next = buf[lt + 1]!;
    if (next === 0x2f) {
      let nStart = lt + 2;
      while (nStart < gt && buf[nStart]! <= 32) {nStart++;}
      let nEnd = gt;
      while (nEnd > nStart && buf[nEnd - 1]! <= 32) {nEnd--;}
      this.onCloseTagBytes(buf, nStart, nEnd, hasNonAscii);
      return gt + 1;
    }
    const selfClosing = buf[gt - 1] === 0x2f;
    const contentEnd = selfClosing ? gt - 1 : gt;
    const nStart = lt + 1;
    let nEnd = nStart;
    while (nEnd < contentEnd && buf[nEnd]! > 32) {nEnd++;}
    const jumped = this.onOpenTagBytes(buf, nStart, nEnd, contentEnd, gt, end, selfClosing, hasNonAscii);
    return jumped > 0 ? jumped : gt + 1;
  }

  private scanBuffer(buf: Uint8Array, len: number, isFinal: boolean): number {
    let offset = 0;
    if (this.inComment) {
      const close = findThreeBytes(buf, 0, len, 0x2d, 0x2d, 0x3e);
      if (close === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML comment at end of worksheet");}
        return Math.max(0, len - 2);
      }
      this.inComment = false;
      offset = close + 3;
    } else if (this.inPI) {
      const close = findTwoBytes(buf, 0, len, 0x3f, 0x3e);
      if (close === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML processing instruction at end of worksheet");}
        return Math.max(0, len - 1);
      }
      if (hasHighByte(buf, 0, close)) {decodeTextSlice(buf, 0, close, true);}
      this.inPI = false;
      offset = close + 2;
    } else if (this.inCdata) {
      const close = findThreeBytes(buf, 0, len, 0x5d, 0x5d, 0x3e);
      if (close === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML CDATA at end of worksheet");}
        const safeEnd = findSafeUtf8End(buf, Math.max(0, len - 2));
        this.appendCdataContent(buf, 0, safeEnd, hasHighByte(buf, 0, safeEnd));
        return safeEnd;
      }
      this.appendCdataContent(buf, 0, close, hasHighByte(buf, 0, close));
      this.inCdata = false;
      offset = close + 3;
    } else if (this.inTag) {
      const res = findTagEndQuote(buf, this.tagScanOffset, len, this.inTagQuote);
      if (res.gt === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML at end of worksheet");}
        this.tagScanOffset = len;
        this.inTagQuote = res.quote;
        return 0;
      }
      this.inTag = false;
      this.tagScanOffset = 0;
      this.inTagQuote = 0;
      offset = this.processTagAt(buf, 0, res.gt, len, hasHighByte(buf, 0, len));
    }

    const wasm =
      this.ctx.useWASM === false ||
      this.ctx.includeFormulas ||
      (this.ctx.useWASM === "auto" && len - offset < WASM_CROSSOVER_BYTES)
        ? null
        : getWasmScanner();

    while (offset < len && !this.stopped) {
      if (
        wasm &&
        this.inSheetData &&
        !this.inRow &&
        !this.inCell &&
        !this.inComment &&
        !this.inPI &&
        !this.inCdata &&
        !this.inTag &&
        !this.ctx.awaitingHeader &&
        this.wasmConsecutiveBails < 8 &&
        this.totalOffset + offset >= this.wasmCooldownUntil &&
        (this.ctx.useWASM === true || len - offset >= WASM_CROSSOVER_BYTES)
      ) {
        const wasmConsumed = this.tryConsumeWasm(buf, offset, len, wasm);
        if (wasmConsumed > 0) {
          this.wasmConsecutiveBails = 0;
          offset += wasmConsumed;
          continue;
        }
        this.wasmConsecutiveBails++;
        // Space out retries across consecutive failing rows so 256KB memcpy never thrashes
        this.wasmCooldownUntil = this.totalOffset + offset + (this.wasmConsecutiveBails >= 4 ? 65_536 : 4096);
      }

      const sliceEnd = len;
      const hasNonAscii = hasHighByte(buf, offset, sliceEnd);
      const trySwitchToWasm =
        wasm !== null &&
        this.wasmConsecutiveBails < 8 &&
        this.totalOffset + offset >= this.wasmCooldownUntil &&
        (this.ctx.useWASM === true || len - offset >= WASM_CROSSOVER_BYTES);

      const consumedInSlice = this.scanSlice(
        buf,
        offset,
        sliceEnd,
        hasNonAscii,
        isFinal,
        true,
        trySwitchToWasm,
      );
      if (consumedInSlice === 0) {
        break;
      }
      offset += consumedInSlice;
      if (this.inComment || this.inPI || this.inCdata || this.inTag) {
        break;
      }
    }
    this.totalOffset += offset;
    return offset;
  }

  private tryConsumeWasm(
    buf: Uint8Array,
    offset: number,
    end: number,
    wasm: WasmScannerState,
  ): number {
    const avail = end - offset;
    const chunkLen = avail < WASM_CHUNK_SIZE ? avail : WASM_CHUNK_SIZE;
    if (chunkLen < 12) {return 0;}

    if (this.wasmDateXfLen < 0) {
      const xf = this.ctx.styles.xfIsDate;
      const n = Math.min(xf.length, WASM_MAX_DATE_XFS);
      if (n > 0) {
        wasm.dateXf.set(xf.subarray(0, n));
      }
      this.wasmDateXfLen = n;
    }

    let flags = this.ctx.datesMode === "serial" ? 2 : 0;
    const km = this.ctx.keepMask;
    if (km) {
      flags |= 1;
      if (this.wasmKeepMaskRef !== km) {
        const kLen = Math.min(km.length, WASM_MAX_KEEP_COLS);
        wasm.keepMask.fill(0, 0, Math.min(this.wasmKeepLen, WASM_MAX_KEEP_COLS));
        wasm.keepMask.set(km.subarray(0, kLen));
        this.wasmKeepMaskRef = km;
        this.wasmKeepLen = kLen;
      }
    }

    wasm.input.set(buf.subarray(offset, offset + chunkLen));
    const consumed = wasm.parseSheetRows(
      chunkLen,
      this.currentRowIdx,
      flags,
      this.ctx.sharedStrings.length,
      this.wasmDateXfLen,
      km ? this.wasmKeepLen : 0,
    );
    if (consumed <= 0) {return 0;}

    const numRows = wasm.regs[1]!;
    this.currentRowIdx = wasm.regs[3]!;
    if (numRows > 0) {
      if (this.ctx.onWasmBatch) {
        if (this.ctx.onWasmBatch(wasm, numRows) === false) {
          this.stopped = true;
        }
      } else {
        this.dispatchWasmRows(wasm, numRows);
      }
    }
    return consumed;
  }

  private dispatchWasmRows(wasm: WasmScannerState, numRows: number): void {
    const rowDesc = wasm.rowDesc;
    const cellRecI32 = wasm.cellRecI32;
    const cellRecF64 = wasm.cellRecF64;
    const sst = this.ctx.sharedStrings;
    const rowCells = this.rowCells;

    for (let r = 0; r < numRows && !this.stopped; r++) {
      const rb = r * 4;
      const lenAndFlag = rowDesc[rb + 3]!;
      if (lenAndFlag === 0) {continue;}
      const rowIdx = rowDesc[rb]!;
      const cellStart = rowDesc[rb + 1]!;
      const cellCount = rowDesc[rb + 2]!;
      const rowLen = lenAndFlag & 0xff_ff;

      rowCells.length = rowLen;
      for (let i = 0; i < rowLen; i++) {rowCells[i] = null;}
      for (let k = cellStart; k < cellStart + cellCount; k++) {
        const cb = k * 4;
        const col = cellRecI32[cb]!;
        const tag = cellRecI32[cb + 1]!;
        if (tag === 0) {
          rowCells[col] = cellRecF64[k * 2 + 1]!;
        } else if (tag === 3) {
          rowCells[col] = this.materializeSerialDate(cellRecF64[k * 2 + 1]!);
        } else if (tag === 1) {
          rowCells[col] = sst[cellRecI32[cb + 2]!]!;
        } else if (tag === 2) {
          rowCells[col] = cellRecI32[cb + 2]! !== 0;
        } else {
          const s = decodeShortAscii(wasm.input, cellRecI32[cb + 2]!, cellRecI32[cb + 3]!);
          rowCells[col] = s;
        }
      }
      if (this.ctx.onRow(rowCells, rowLen, rowIdx) === false) {
        this.stopped = true;
        break;
      }
    }
    rowCells.length = 0;
  }

  private scanSlice(
    buf: Uint8Array,
    base: number,
    end: number,
    hasNonAscii: boolean,
    isFinal: boolean,
    atBufferEnd: boolean,
    switchToWasm = false,
  ): number {
    let pos = base;
    let triedTagAtBase = false;
    while (pos < end && !this.stopped) {
      if (
        switchToWasm &&
        triedTagAtBase &&
        !this.ctx.awaitingHeader &&
        this.inSheetData &&
        !this.inRow &&
        !this.inCell &&
        !this.inComment &&
        !this.inPI &&
        !this.inCdata &&
        !this.inTag &&
        (this.ctx.useWASM === true || end - pos >= WASM_CROSSOVER_BYTES)
      ) {
        break;
      }
      const lt = buf.indexOf(0x3c, pos);
      if (lt === -1 || lt >= end) {
        if (!isFinal) {break;}
        pos = end;
        break;
      }

      if (lt > pos) {
        if (!this.skipCell) {
          if (this.inV) {
            if (this.vByteStart >= 0 && this.vBuf === buf) {
              this.vByteEnd = lt;
            } else {
              const s = decodeTextSlice(buf, pos, lt, hasNonAscii);
              const decoded = s.includes("&") ? decodeXMLEntities(s) : s;
              this.vStartText = this.vStartText.length === 0 ? decoded : this.vStartText + decoded;
            }
          } else if (this.inT && this.phoneticDepth === 0) {
            const s = decodeTextSlice(buf, pos, lt, hasNonAscii);
            this.tParts.push(s.includes("&") ? decodeXMLEntities(s) : s);
          } else if (this.inF) {
            const s = decodeTextSlice(buf, pos, lt, hasNonAscii);
            this.fText += s.includes("&") ? decodeXMLEntities(s) : s;
          }
        } else if (this.inV) {
          if (this.cellType === CELL_TYPE_N) {
            if (hasNonWhitespace(buf, pos, lt)) {this.skippedCellHasData = true;}
          } else if (this.cellType === CELL_TYPE_S) {
            const idx = parseStrictUintBytes(buf, pos, lt);
            if (idx >= 0 && idx < this.ctx.sharedStrings.length) {this.skippedCellHasData = true;}
          } else if (this.cellType === CELL_TYPE_D) {
            if (hasNonWhitespace(buf, pos, lt)) {this.skippedCellHasData = true;}
          } else {
            this.skippedCellHasData = true;
          }
        } else if ((this.inT && this.phoneticDepth === 0) || (this.inF && this.ctx.includeFormulas)) {
          this.skippedCellHasData = true;
        }
      }

      if (lt + 1 >= end) {
        this.flushVBytes(buf, lt, hasNonAscii);
        pos = lt;
        break;
      }

      const next = buf[lt + 1]!;
      if (next === 0x21) {
        if (lt + 4 <= end && buf[lt + 2] === 0x2d && buf[lt + 3] === 0x2d) {
          this.flushVBytes(buf, lt, hasNonAscii);
          const close = findThreeBytes(buf, lt + 4, end, 0x2d, 0x2d, 0x3e);
          if (close === -1) {
            if (atBufferEnd && !isFinal) {
              this.inComment = true;
              pos = Math.max(lt + 4, end - 2);
            } else {
              pos = lt;
            }
            break;
          }
          pos = close + 3;
          continue;
        }
        if (lt + 9 <= end) {
          const head = latin1Decoder.decode(buf.subarray(lt + 2, lt + 9)).toUpperCase();
          if (head.startsWith("DOCTYPE") || head.startsWith("ENTITY")) {
            throw new XLSXSecurityError("XML DTD/DOCTYPE/ENTITY declarations are forbidden");
          }
        } else if (!isFinal) {
          this.flushVBytes(buf, lt, hasNonAscii);
          pos = lt;
          break;
        }
        if (lt + 9 <= end && latin1Decoder.decode(buf.subarray(lt + 2, lt + 9)) === "[CDATA[") {
          this.flushVBytes(buf, lt, hasNonAscii);
          const close = findThreeBytes(buf, lt + 9, end, 0x5d, 0x5d, 0x3e);
          if (close === -1) {
            if (atBufferEnd && !isFinal) {
              this.inCdata = true;
              const safeEnd = findSafeUtf8End(buf, Math.max(lt + 9, end - 2));
              this.appendCdataContent(buf, lt + 9, safeEnd, hasNonAscii);
              pos = Math.max(lt + 9, safeEnd);
            } else {
              pos = lt;
            }
            break;
          }
          this.appendCdataContent(buf, lt + 9, close, hasNonAscii);
          pos = close + 3;
          continue;
        }
        if (!isFinal && lt + 9 > end) {
          this.flushVBytes(buf, lt, hasNonAscii);
          pos = lt;
          break;
        }
        throw new XLSXSecurityError("Unsupported XML declaration starting with <!");
      }

      if (next === 0x3f) {
        this.flushVBytes(buf, lt, hasNonAscii);
        const close = findTwoBytes(buf, lt + 2, end, 0x3f, 0x3e);
        if (close === -1) {
          if (atBufferEnd && !isFinal) {
            this.inPI = true;
            pos = Math.max(lt + 2, end - 1);
          } else {
            pos = lt;
          }
          break;
        }
        if (hasNonAscii) {decodeTextSlice(buf, lt + 2, close, true);}
        pos = close + 2;
        continue;
      }

      const tagRes = findTagEndQuote(buf, lt + 1, end, 0);
      const gt = tagRes.gt;
      if (gt === -1) {
        this.flushVBytes(buf, lt, hasNonAscii);
        if (atBufferEnd && !isFinal) {
          this.inTag = true;
          this.tagScanOffset = end - lt;
          this.inTagQuote = tagRes.quote;
        }
        pos = lt;
        break;
      }

      pos = this.processTagAt(buf, lt, gt, end, hasNonAscii);
      triedTagAtBase = true;
    }
    this.flushVBytes(buf, pos, hasNonAscii);
    return pos - base;
  }

  private onOpenTagBytes(
    buf: Uint8Array,
    nStart: number,
    nEnd: number,
    contentEnd: number,
    gt: number,
    end: number,
    selfClosing: boolean,
    hasNonAscii: boolean,
  ): number {
    // Strip prefix for quick tag dispatch
    let tagStart = nStart;
    for (let i = nStart; i < nEnd; i++) {
      if (buf[i] === 0x3a) {
        tagStart = i + 1;
        break;
      }
    }
    const tagLen = nEnd - tagStart;
    const ch0 = tagLen > 0 ? buf[tagStart]! : 0;

    // Hot path inside <sheetData>
    if (this.inSheetData) {
      if (tagLen === 1 && ch0 === 0x63) {
        // <c ...>
        this.handleOpenCell(buf, nEnd, contentEnd, selfClosing);
        // Fused lookahead: <c ...><v>VALUE</v></c> in the same buffer slice!
        if (
          !selfClosing &&
          !this.skipCell &&
          gt + 4 < end &&
          buf[gt + 1] === 0x3c &&
          buf[gt + 2] === 0x76 &&
          buf[gt + 3] === 0x3e
        ) {
          const vs = gt + 4;
          const closeLt = buf.indexOf(0x3c, vs);
          if (
            closeLt >= vs &&
            closeLt + 3 < end &&
            buf[closeLt + 1] === 0x2f &&
            buf[closeLt + 2] === 0x76 &&
            buf[closeLt + 3] === 0x3e
          ) {
            if (this.cellType === CELL_TYPE_N && closeLt > vs) {
              const n = parseFastNumberBytes(buf, vs, closeLt);
              if (n !== null) {
                this.vHasNum = true;
                this.vDirectNum = n;
              }
            } else if (this.cellType === CELL_TYPE_S && closeLt > vs) {
              const idx = parseStrictUintBytes(buf, vs, closeLt);
              this.vHasSst = true;
              this.vDirectSst = idx;
            } else if (closeLt > vs) {
              const s = decodeTextSlice(buf, vs, closeLt, hasNonAscii);
              this.vStartText = s.includes("&") ? decodeXMLEntities(s) : s;
            }
            if (
              closeLt + 7 < end &&
              buf[closeLt + 4] === 0x3c &&
              buf[closeLt + 5] === 0x2f &&
              buf[closeLt + 6] === 0x63 &&
              buf[closeLt + 7] === 0x3e
            ) {
              this.finalizeCell();
              this.inCell = false;
              return closeLt + 8;
            }
            return closeLt + 4;
          }
        }
        // Fused lookahead: <c ... t="inlineStr"><is><t>VALUE</t></is></c> in same slice!
        if (
          !selfClosing &&
          !this.skipCell &&
          this.cellType === CELL_TYPE_INLINE &&
          gt + 7 < end &&
          buf[gt + 1] === 0x3c &&
          buf[gt + 2] === 0x69 &&
          buf[gt + 3] === 0x73 &&
          buf[gt + 4] === 0x3e &&
          buf[gt + 5] === 0x3c &&
          buf[gt + 6] === 0x74 &&
          buf[gt + 7] === 0x3e
        ) {
          const ts = gt + 8;
          const closeLt = buf.indexOf(0x3c, ts);
          if (
            closeLt >= ts &&
            closeLt + 12 < end &&
            buf[closeLt + 1] === 0x2f &&
            buf[closeLt + 2] === 0x74 &&
            buf[closeLt + 3] === 0x3e &&
            buf[closeLt + 4] === 0x3c &&
            buf[closeLt + 5] === 0x2f &&
            buf[closeLt + 6] === 0x69 &&
            buf[closeLt + 7] === 0x73 &&
            buf[closeLt + 8] === 0x3e &&
            buf[closeLt + 9] === 0x3c &&
            buf[closeLt + 10] === 0x2f &&
            buf[closeLt + 11] === 0x63 &&
            buf[closeLt + 12] === 0x3e
          ) {
            let val = decodeTextSlice(buf, ts, closeLt, hasNonAscii);
            if (val.includes("&")) {val = decodeXMLEntities(val);}
            if (val.includes("_x")) {val = decodeExcelEscapes(val);}
            this.setRowCell(this.cellCol, val);
            this.inCell = false;
            return closeLt + 13;
          }
        }
        return 0;
      }
      if (tagLen === 1 && ch0 === 0x76) {
        // <v>
        if (this.inCell && this.skipCell) {
          if (selfClosing) {
            if (this.cellType === CELL_TYPE_STR) {this.skippedCellHasData = true;}
          } else {
            this.inV = true;
          }
          return 0;
        }
        if (!selfClosing && this.inCell && !this.skipCell) {
          // Fast lookahead for <v>...</v> and <v>...</v></c> in same buffer slice
          const vs = gt + 1;
          const closeLt = vs < end ? buf.indexOf(0x3c, vs) : -1;
          if (
            closeLt >= vs &&
            closeLt + 3 < end &&
            buf[closeLt + 1] === 0x2f &&
            buf[closeLt + 2] === 0x76 &&
            buf[closeLt + 3] === 0x3e
          ) {
            if (this.cellType === CELL_TYPE_N && closeLt > vs) {
              const n = parseFastNumberBytes(buf, vs, closeLt);
              if (n !== null) {
                this.vHasNum = true;
                this.vDirectNum = n;
              }
            } else if (this.cellType === CELL_TYPE_S && closeLt > vs) {
              const idx = parseStrictUintBytes(buf, vs, closeLt);
              this.vHasSst = true;
              this.vDirectSst = idx;
            } else if (closeLt > vs) {
              const s = decodeTextSlice(buf, vs, closeLt, hasNonAscii);
              this.vStartText = s.includes("&") ? decodeXMLEntities(s) : s;
            }
            this.inV = false;
            if (
              closeLt + 7 < end &&
              buf[closeLt + 4] === 0x3c &&
              buf[closeLt + 5] === 0x2f &&
              buf[closeLt + 6] === 0x63 &&
              buf[closeLt + 7] === 0x3e
            ) {
              this.finalizeCell();
              this.inCell = false;
              return closeLt + 8;
            }
            return closeLt + 4;
          }
          this.inV = true;
          this.vStartText = "";
          this.vBuf = buf;
          this.vByteStart = vs;
          this.vByteEnd = vs;
        }
        return 0;
      }
      if (tagLen === 1 && ch0 === 0x74) {
        // <t>
        if (this.inCell && this.skipCell) {
          if (selfClosing) {
            if (this.cellType === CELL_TYPE_INLINE) {this.skippedCellHasData = true;}
          } else {
            this.inT = true;
          }
          return 0;
        }
        if (!selfClosing && this.inCell && !this.skipCell) {
          this.inT = true;
        }
        return 0;
      }
      if (tagLen === 1 && ch0 === 0x66) {
        // <f>
        if (this.inCell && this.ctx.includeFormulas) {
          if (this.skipCell) {
            this.skippedCellHasData = true;
          } else {
            this.handleOpenFormula(buf, nEnd, contentEnd, selfClosing, hasNonAscii);
          }
        }
        return 0;
      }
      if (tagLen === 3 && matchName(buf, tagStart, nEnd, "row")) {
        this.handleOpenRow(buf, nEnd, contentEnd, selfClosing);
        return 0;
      }
      if (tagLen === 3 && matchName(buf, tagStart, nEnd, "rPh")) {
        if (!selfClosing) {this.phoneticDepth++;}
        return 0;
      }
      return 0;
    }

    if (matchName(buf, tagStart, nEnd, "sheetData")) {
      if (!selfClosing) {this.inSheetData = true;}
      return 0;
    }

    if (!this.ctx.includeMetadata) {return 0;}

    if (matchName(buf, tagStart, nEnd, "cols")) {
      if (!selfClosing) {this.inCols = true;}
    } else if (this.inCols && matchName(buf, tagStart, nEnd, "col")) {
      const attrs = parseAttrsSimple(buf, nEnd, contentEnd, hasNonAscii);
      const min = Number(attrs.min ?? 1);
      const max = Number(attrs.max ?? min);
      const width = Number(attrs.width ?? 0);
      if (width > 0) {
        const info: ColWidthInfo = { min, max, width };
        if (attrs.customWidth === "1" || attrs.customWidth === "true") {
          info.customWidth = true;
        }
        this.metadata.colWidths.push(info);
      }
    } else if (matchName(buf, tagStart, nEnd, "pane")) {
      const attrs = parseAttrsSimple(buf, nEnd, contentEnd, hasNonAscii);
      const ySplit = Number(attrs.ySplit ?? 0);
      const xSplit = Number(attrs.xSplit ?? 0);
      if (ySplit > 0 || xSplit > 0) {
        const pane: FreezePane = { row: ySplit, col: xSplit };
        this.metadata.freezePane = pane;
      }
    } else if (matchName(buf, tagStart, nEnd, "autoFilter")) {
      const attrs = parseAttrsSimple(buf, nEnd, contentEnd, hasNonAscii);
      if (attrs.ref) {this.metadata.autoFilter = attrs.ref;}
    } else if (matchName(buf, tagStart, nEnd, "mergeCell")) {
      const attrs = parseAttrsSimple(buf, nEnd, contentEnd, hasNonAscii);
      if (attrs.ref) {this.metadata.merges.push(parseRangeRef(attrs.ref));}
    } else if (matchName(buf, tagStart, nEnd, "hyperlink")) {
      const attrs = parseAttrsSimple(buf, nEnd, contentEnd, hasNonAscii);
      if (attrs.ref) {
        const pos = parseCellRef(attrs.ref);
        const relTarget = attrs.id ? this.hyperlinkRels.get(attrs.id) : undefined;
        const target = relTarget ?? (attrs.location ? `#${attrs.location}` : "");
        const hl: HyperlinkInfo = {
          ref: attrs.ref,
          row: pos.row,
          col: pos.col,
          target,
        };
        if (attrs.display) {hl.display = attrs.display;}
        if (attrs.tooltip) {hl.tooltip = attrs.tooltip;}
        this.metadata.hyperlinks.push(hl);
      }
    }
    return 0;
  }

  private onCloseTagBytes(
    buf: Uint8Array,
    nStart: number,
    nEnd: number,
    hasNonAscii: boolean,
  ): void {
    let tagStart = nStart;
    for (let i = nStart; i < nEnd; i++) {
      if (buf[i] === 0x3a) {
        tagStart = i + 1;
        break;
      }
    }
    const tagLen = nEnd - tagStart;
    const ch0 = tagLen > 0 ? buf[tagStart]! : 0;

    if (this.inSheetData) {
      if (tagLen === 1 && ch0 === 0x76) {
        if (this.inV && this.vByteStart >= 0 && this.vBuf === buf) {
          const vs = this.vByteStart;
          const ve = this.vByteEnd;
          if (this.cellType === CELL_TYPE_N && ve > vs) {
            const n = parseFastNumberBytes(buf, vs, ve);
            if (n !== null) {
              this.vHasNum = true;
              this.vDirectNum = n;
            }
          } else if (this.cellType === CELL_TYPE_S && ve > vs) {
            const idx = parseStrictUintBytes(buf, vs, ve);
            this.vHasSst = true;
            this.vDirectSst = idx;
          } else if (ve > vs) {
            const s = decodeTextSlice(buf, vs, ve, hasNonAscii);
            this.vStartText = s.includes("&") ? decodeXMLEntities(s) : s;
          }
          this.vByteStart = -1;
          this.vBuf = null;
        }
        this.inV = false;
        return;
      }
      if (tagLen === 1 && ch0 === 0x74) {
        this.inT = false;
        return;
      }
      if (tagLen === 1 && ch0 === 0x66) {
        this.inF = false;
        return;
      }
      if (tagLen === 1 && ch0 === 0x63) {
        if (this.inCell) {
          if (this.skipCell) {
            if (this.skippedCellHasData) {
              this.rowHasNonNullCell = true;
            }
          } else {
            this.finalizeCell();
          }
          this.inCell = false;
        }
        return;
      }
      if (tagLen === 3 && matchName(buf, tagStart, nEnd, "row")) {
        if (this.inRow) {
          this.emitRow();
          this.inRow = false;
        }
        return;
      }
      if (tagLen === 3 && matchName(buf, tagStart, nEnd, "rPh")) {
        if (this.phoneticDepth > 0) {this.phoneticDepth--;}
        return;
      }
      if (matchName(buf, tagStart, nEnd, "sheetData")) {
        this.inSheetData = false;
        return;
      }
      return;
    }

    if (this.inCols && matchName(buf, tagStart, nEnd, "cols")) {
      this.inCols = false;
    }
  }

  private handleOpenRow(
    buf: Uint8Array,
    attrStart: number,
    attrEnd: number,
    selfClosing: boolean,
  ): void {
    let rVal = -1;
    let i = attrStart;
    while (i < attrEnd) {
      while (i < attrEnd && buf[i]! <= 32) {i++;}
      if (i >= attrEnd) {break;}
      const kStart = i;
      while (i < attrEnd && buf[i] !== 0x3d && buf[i]! > 32) {i++;}
      const kEnd = i;
      while (i < attrEnd && buf[i]! <= 32) {i++;}
      if (i >= attrEnd || buf[i] !== 0x3d) {continue;}
      i++;
      while (i < attrEnd && buf[i]! <= 32) {i++;}
      if (i >= attrEnd) {break;}
      const q = buf[i]!;
      i++;
      const vStart = i;
      const vEnd = buf.indexOf(q, vStart);
      if (vEnd === -1 || vEnd > attrEnd) {break;}
      if (kEnd - kStart === 1 && buf[kStart] === 0x72) {
        const rowNum = parseStrictUintBytes(buf, vStart, vEnd);
        if (rowNum < 1 || rowNum > 1_048_576) {
          throw new XLSXFormatError(`Invalid row index in worksheet XML`);
        }
        rVal = rowNum - 1;
      }
      i = vEnd + 1;
    }

    this.currentRowIdx = rVal >= 0 ? rVal : this.currentRowIdx + 1;
    if (this.currentRowIdx >= 1_048_576) {
      throw new XLSXFormatError(`Row index ${this.currentRowIdx + 1} exceeds Excel limit`);
    }
    this.rowMaxCol = -1;
    this.rowHasNonNullCell = false;
    this.cellCol = -1;
    this.rowCells.length = 0;

    if (selfClosing) {
      this.emitRow();
    } else {
      this.inRow = true;
    }
  }

  private handleOpenCell(
    buf: Uint8Array,
    attrStart: number,
    attrEnd: number,
    selfClosing: boolean,
  ): void {
    let cellType = CELL_TYPE_N;
    let styleIdx = 0;
    let colIdx = -1;
    let hasExplicitRef = false;

    let i = attrStart;
    while (i < attrEnd) {
      while (i < attrEnd && buf[i]! <= 32) {i++;}
      if (i >= attrEnd) {break;}
      const kStart = i;
      while (i < attrEnd && buf[i] !== 0x3d && buf[i]! > 32) {i++;}
      const kEnd = i;
      while (i < attrEnd && buf[i]! <= 32) {i++;}
      if (i >= attrEnd || buf[i] !== 0x3d) {continue;}
      i++;
      while (i < attrEnd && buf[i]! <= 32) {i++;}
      if (i >= attrEnd) {break;}
      const q = buf[i]!;
      i++;
      const vStart = i;
      const vEnd = buf.indexOf(q, vStart);
      if (vEnd === -1 || vEnd > attrEnd) {break;}

      const kLen = kEnd - kStart;
      if (kLen === 1) {
        const kc = buf[kStart]!;
        if (kc === 0x72) {
          // r="A1"
          colIdx = parseCellRefBytesStrict(buf, vStart, vEnd).col;
          hasExplicitRef = true;
        } else if (kc === 0x73) {
          // s="1"
          styleIdx = parseFastIntBytes(buf, vStart, vEnd);
        } else if (kc === 0x74) {
          // t="s"|"n"|"b"|"e"|"str"|"inlineStr"|"d"
          const vLen = vEnd - vStart;
          const v0 = vLen > 0 ? buf[vStart]! : 0;
          if (vLen === 1) {
            if (v0 === 0x73) {cellType = CELL_TYPE_S;}
            else if (v0 === 0x62) {cellType = CELL_TYPE_B;}
            else if (v0 === 0x65) {cellType = CELL_TYPE_E;}
            else if (v0 === 0x64) {cellType = CELL_TYPE_D;}
            else {cellType = CELL_TYPE_N;}
          } else if (vLen === 3 && v0 === 0x73 && buf[vStart + 1] === 0x74 && buf[vStart + 2] === 0x72) {
            cellType = CELL_TYPE_STR;
          } else if (vLen === 9 && v0 === 0x69) {
            cellType = CELL_TYPE_INLINE;
          }
        }
      }
      i = vEnd + 1;
    }

    if (colIdx < 0) {colIdx = this.cellCol + 1;}
    if (colIdx >= 16_384) {
      throw new XLSXFormatError(`Cell column index ${colIdx} exceeds Excel limit`);
    }
    this.cellCol = colIdx;
    this.cellType = cellType;
    this.cellStyle = styleIdx;
    this.vStartText = "";
    this.vByteStart = -1;
    this.vByteEnd = -1;
    this.vBuf = null;
    this.vHasNum = false;
    this.vDirectNum = 0;
    this.vHasSst = false;
    this.vDirectSst = -1;
    this.tParts.length = 0;
    this.fText = "";
    this.fType = "";
    this.fSi = "";
    this.hasFormula = false;
    this.inV = false;
    this.inT = false;
    this.inF = false;
    this.phoneticDepth = 0;

    this.skipCell = this.ctx.shouldKeepCol ? !this.ctx.shouldKeepCol(colIdx) : false;
    this.skippedCellHasData = false;

    if (!selfClosing) {
      this.inCell = true;
    } else if (!this.skipCell && hasExplicitRef && colIdx < this.rowCells.length) {
      this.rowCells[colIdx] = null;
    }
  }

  private handleOpenFormula(
    buf: Uint8Array,
    attrStart: number,
    attrEnd: number,
    selfClosing: boolean,
    hasNonAscii: boolean,
  ): void {
    this.hasFormula = true;
    const attrs = parseAttrsSimple(buf, attrStart, attrEnd, hasNonAscii);
    this.fType = attrs.t ?? "";
    this.fSi = attrs.si ?? "";
    if (!selfClosing) {
      this.inF = true;
    } else if (this.fType === "shared" && this.fSi) {
      const def = this.sharedFormulas.get(this.fSi);
      if (def) {
        this.fText = shiftSharedFormula(
          def.formula,
          this.currentRowIdx - def.masterRow,
          this.cellCol - def.masterCol,
        );
      }
    }
  }

  private finalizeCell(): void {
    if (this.skipCell) {return;}

    let value: CellValue = null;
    switch (this.cellType) {
      case CELL_TYPE_N: {
        let num: number | null = null;
        if (this.vHasNum) {
          num = this.vDirectNum;
        } else if (this.vStartText.length > 0) {
          const parsed = Number(this.vStartText.trim());
          if (!Number.isNaN(parsed)) {num = parsed;}
        }
        if (num !== null) {
          if (
            this.cellStyle < this.ctx.styles.xfIsDate.length &&
            this.ctx.styles.xfIsDate[this.cellStyle] === 1
          ) {
            value = this.materializeSerialDate(num);
          } else {
            value = num;
          }
        }
        break;
      }
      case CELL_TYPE_S: {
        if (this.vHasSst) {
          const idx = this.vDirectSst;
          value = idx >= 0 && idx < this.ctx.sharedStrings.length ? this.ctx.sharedStrings[idx]! : null;
        } else if (this.vStartText.length > 0) {
          const idx = Number.parseInt(this.vStartText.trim(), 10);
          value = idx >= 0 && idx < this.ctx.sharedStrings.length ? this.ctx.sharedStrings[idx]! : null;
        }
        break;
      }
      case CELL_TYPE_INLINE: {
        const raw = this.tParts.join("");
        value = raw.includes("_x") ? decodeExcelEscapes(raw) : raw;
        break;
      }
      case CELL_TYPE_STR: {
        value = this.vStartText.includes("_x") ? decodeExcelEscapes(this.vStartText) : this.vStartText;
        break;
      }
      case CELL_TYPE_B: {
        const t = this.vStartText.trim().toLowerCase();
        value = t === "1" || t === "true";
        break;
      }
      case CELL_TYPE_E: {
        const errCode = this.vStartText.trim();
        value = { type: "error", value: errCode || "#VALUE!" };
        break;
      }
      case CELL_TYPE_D: {
        const iso = this.vStartText.trim();
        if (iso.length > 0) {
          if (this.ctx.datesMode === "iso") {
            value = iso;
          } else {
            const parsed = parseISODateString(iso);
            if (this.ctx.datesMode === "serial") {
              value = parsed ? dateToSerial(parsed, this.ctx.date1904) : iso;
            } else {
              value = parsed ?? iso;
            }
          }
        }
        break;
      }
    }

    if (this.ctx.includeFormulas && this.hasFormula) {
      if (this.fType === "shared" && this.fSi) {
        if (this.fText.length > 0) {
          this.sharedFormulas.set(this.fSi, {
            formula: this.fText,
            masterRow: this.currentRowIdx,
            masterCol: this.cellCol,
          });
        } else {
          const def = this.sharedFormulas.get(this.fSi);
          if (def) {
            this.fText = shiftSharedFormula(
              def.formula,
              this.currentRowIdx - def.masterRow,
              this.cellCol - def.masterCol,
            );
          }
        }
      }
      if (this.fText.length > 0) {
        value = { formula: this.fText, value };
      }
    }

    if (value !== null) {
      this.setRowCell(this.cellCol, value);
    }
  }

  private materializeSerialDate(serial: number): CellValue {
    if (this.ctx.datesMode === "serial") {return serial;}
    if (!Number.isFinite(serial)) {return serial;}
    const d = serialToDate(serial, this.ctx.date1904);
    if (Number.isNaN(d.getTime())) {return serial;}
    return this.ctx.datesMode === "iso" ? d.toISOString() : d;
  }

  private setRowCell(colIdx: number, value: CellValue): void {
    while (this.rowCells.length <= colIdx) {
      this.rowCells.push(null);
    }
    this.rowCells[colIdx] = value;
    if (colIdx > this.rowMaxCol) {this.rowMaxCol = colIdx;}
    if (value !== null) {this.rowHasNonNullCell = true;}
  }

  private emitRow(): void {
    if (!this.rowHasNonNullCell) {return;}
    const len = Math.max(0, this.rowMaxCol + 1);
    const cont = this.ctx.onRow(this.rowCells, len, this.currentRowIdx);
    if (cont === false) {
      this.stopped = true;
    }
  }
}

function parseAttrsSimple(
  buf: Uint8Array,
  start: number,
  end: number,
  hasNonAscii: boolean,
) {
  const attrs: Record<string, string> = {};
  let i = start;
  while (i < end) {
    while (i < end && buf[i]! <= 32) {i++;}
    if (i >= end) {break;}
    const kStart = i;
    while (i < end && buf[i] !== 0x3d && buf[i]! > 32) {i++;}
    const kEnd = i;
    while (i < end && buf[i]! <= 32) {i++;}
    if (i >= end || buf[i] !== 0x3d) {continue;}
    i++;
    while (i < end && buf[i]! <= 32) {i++;}
    if (i >= end) {break;}
    const q = buf[i]!;
    i++;
    const vStart = i;
    const vEnd = buf.indexOf(q, vStart);
    if (vEnd === -1 || vEnd > end) {break;}
    let nameStart = kStart;
    for (let k = kStart; k < kEnd; k++) {
      if (buf[k] === 0x3a) {
        nameStart = k + 1;
        break;
      }
    }
    const key = decodeTextSlice(buf, nameStart, kEnd, hasNonAscii);
    const rawVal = decodeTextSlice(buf, vStart, vEnd, hasNonAscii);
    const val = rawVal.includes("&") ? decodeXMLEntities(rawVal) : rawVal;
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      Object.defineProperty(attrs, key, { value: val, enumerable: true, writable: true, configurable: true });
    } else {
      attrs[key] = val;
    }
    i = vEnd + 1;
  }
  return attrs;
}

export function readSheetSync(ctx: SheetReadContext): SheetMetadata {
  const reader = new SheetXMLReader(ctx);
  if (!ctx.zip) {
    throw new XLSXFormatError(`Missing ZIP reader for worksheet entry: ${ctx.target}`);
  }
  const found = ctx.zip.streamEntrySync(ctx.target, (chunk) => {
    return reader.push(chunk);
  });
  if (!found) {
    throw new XLSXFormatError(`Missing worksheet entry: ${ctx.target}`);
  }
  reader.finish();
  return reader.metadata;
}

export async function readSheetAsync(ctx: SheetReadContext): Promise<SheetMetadata> {
  const reader = new SheetXMLReader(ctx);
  if (!ctx.zip) {
    throw new XLSXFormatError(`Missing ZIP reader for worksheet entry: ${ctx.target}`);
  }
  const found = await ctx.zip.streamEntryAsync(ctx.target, (chunk) => {
    return reader.push(chunk);
  });
  if (!found) {
    throw new XLSXFormatError(`Missing worksheet entry: ${ctx.target}`);
  }
  reader.finish();
  return reader.metadata;
}
