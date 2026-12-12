/**
 * Generates WebAssembly SIMD128 kernels for supaxlsx without an external compiler:
 *   1. `hasNonAscii(len)` — 64B SIMD128 ASCII check
 *   2. `parseSheetRows(len, prevRowIdx, flags, sstLen, dateXfLen, keepLen)` — fused `<sheetData>`
 *      cell scanner, attribute parser, ref validator, and SWAR/IEEE f64 numeric decoder
 *   3. `encodeNumericGrid(startXmlRow, numRows, numCols, colMajor)` — fast numeric `<row>`/`<c>` XML encoder
 */
import path from "node:path";

function uleb(n: number): Array<number> {
  const out: Array<number> = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) {b |= 0x80;}
    out.push(b);
  } while (n !== 0);
  return out;
}

function sleb(n: number): Array<number> {
  const out: Array<number> = [];
  let more = true;
  while (more) {
    let b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    out.push(b);
  }
  return out;
}

function f64Bytes(val: number): Array<number> {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, val, true);
  return Array.from(new Uint8Array(buf));
}

function section(id: number, body: Array<number>): Array<number> {
  return [id, ...uleb(body.length), ...body];
}

function strBytes(s: string): Array<number> {
  const bytes = Array.from(new TextEncoder().encode(s));
  return [...uleb(bytes.length), ...bytes];
}

const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_RETURN = 0x0f;
const OP_CALL = 0x10;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_I32_LOAD = 0x28;
const OP_F64_LOAD = 0x2b;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_STORE = 0x36;
const OP_F64_STORE = 0x39;
const OP_I32_STORE8 = 0x3a;
const OP_I32_STORE16 = 0x3b;
const OP_I32_CONST = 0x41;
const OP_I64_CONST = 0x42;
const OP_F64_CONST = 0x44;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_NE = 0x47;
const OP_I32_LT_S = 0x48;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_S = 0x4a;
const OP_I32_GT_U = 0x4b;
const OP_I32_LE_S = 0x4c;
const OP_I32_LE_U = 0x4d;
const OP_I32_GE_S = 0x4e;
const OP_I32_GE_U = 0x4f;
const OP_I64_EQ = 0x51;
const OP_I64_LT_U = 0x54;
const OP_F64_EQ = 0x61;
const OP_F64_NE = 0x62;
const OP_F64_LT = 0x63;
const OP_F64_GE = 0x66;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_U = 0x6e;
const OP_I32_REM_U = 0x70;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_U = 0x76;
const OP_I64_ADD = 0x7c;
const OP_I64_MUL = 0x7e;
const OP_I64_DIV_U = 0x80;
const OP_I64_REM_U = 0x82;
const OP_I64_EXTEND_I32_U = 0xad;
const OP_I32_WRAP_I64 = 0xa7;
const OP_I32_TRUNC_F64_S = 0xaa;
const OP_I64_TRUNC_F64_S = 0xb0;
const OP_F64_NEG = 0x9a;
const OP_F64_TRUNC = 0x9d;
const OP_F64_ADD = 0xa0;
const OP_F64_MUL = 0xa2;
const OP_F64_DIV = 0xa3;
const OP_F64_CONVERT_I32_S = 0xb7;
const OP_F64_CONVERT_I64_S = 0xb9;

const SIMD = 0xfd;
const V128_LOAD = 0x00;
const V128_OR = 0x50;
const I8X16_BITMASK = 0x64;

const TYPE_I32 = 0x7f;
const TYPE_I64 = 0x7e;
const TYPE_F64 = 0x7c;
const VOID = 0x40;

export const REG_HAS_NON_ASCII = 0;
export const REG_OUT_ROWS = 4;
export const REG_OUT_CELLS = 8;
export const REG_NEXT_ROW_IDX = 12;

export const INPUT_OFFSET = 64;
export const CHUNK_SIZE = 262_144;
export const ROW_DESC_OFFSET = 262_272;
export const MAX_WASM_ROWS = 16_384;
export const CELL_REC_OFFSET = 524_416;
export const MAX_WASM_CELLS = 49_152;
export const POW10_OFFSET = 1_310_848;
export const DATE_XF_OFFSET = 1_311_040;
export const MAX_DATE_XFS = 4096;
export const KEEP_MASK_OFFSET = 1_315_136;
export const MAX_KEEP_COLS = 16_384;
export const COL_LETTERS_OFFSET = 1_331_520;
export const DIGIT_PAIRS_OFFSET = 1_397_056;
export const ENCODE_VALS_OFFSET = 64;
export const ENCODE_MAX_F64S = 32_768;
export const ENCODE_OUT_OFFSET = 262_208;
export const ENCODE_OUT_CAP = 1_048_576;
export const PAGES = 24;

const LE_ROW_OPEN = 0x77_6f_72_3c; // "<row"
const LE_ROW_CLOSE = 0x77_6f_72_2f; // "/row"
const LE_V_OPEN = 0x3e_76_3c; // "<v>" (24 bits)
const LE_V_CLOSE = 0x3e_76_2f_3c; // "</v>"
const LE_C_CLOSE = 0x3e_63_2f_3c; // "</c>"
const LE_INLI = 0x69_6c_6e_69; // "inli"
const LE_NEST = 0x74_53_65_6e; // "neSt"

class Emitter {
  readonly code: Array<number> = [];
  private readonly labels: Array<string> = [];

  push(...xs: Array<number>): void { this.code.push(...xs); }
  i32(n: number): void { this.code.push(OP_I32_CONST, ...sleb(n)); }
  i64(n: number): void { this.code.push(OP_I64_CONST, ...sleb(n)); }
  f64(v: number): void { this.code.push(OP_F64_CONST, ...f64Bytes(v)); }
  get(l: number): void { this.code.push(OP_LOCAL_GET, ...uleb(l)); }
  set(l: number): void { this.code.push(OP_LOCAL_SET, ...uleb(l)); }
  tee(l: number): void { this.code.push(OP_LOCAL_TEE, ...uleb(l)); }
  load8u(off = 0): void { this.code.push(OP_I32_LOAD8_U, 0x00, ...uleb(off)); }
  load32(off = 0): void { this.code.push(OP_I32_LOAD, 0x00, ...uleb(off)); }
  loadf64(off = 0): void { this.code.push(OP_F64_LOAD, 0x00, ...uleb(off)); }
  store8(off = 0): void { this.code.push(OP_I32_STORE8, 0x00, ...uleb(off)); }
  store16(off = 0): void { this.code.push(OP_I32_STORE16, 0x00, ...uleb(off)); }
  store32(off = 0): void { this.code.push(OP_I32_STORE, 0x00, ...uleb(off)); }
  storef64(off = 0): void { this.code.push(OP_F64_STORE, 0x00, ...uleb(off)); }

  block(label = "", ty = VOID): void {
    this.labels.push(label);
    this.code.push(OP_BLOCK, ty);
  }
  loop(label = "", ty = VOID): void {
    this.labels.push(label);
    this.code.push(OP_LOOP, ty);
  }
  if_(label = "", ty = VOID): void {
    this.labels.push(label);
    this.code.push(OP_IF, ty);
  }
  else_(): void {
    if (this.labels.length === 0) {throw new Error("else without if");}
    this.code.push(OP_ELSE);
  }
  end(): void {
    if (this.labels.pop() === undefined) {throw new Error("unmatched end");}
    this.code.push(OP_END);
  }
  depth(label: string): number {
    for (let i = this.labels.length - 1, d = 0; i >= 0; i--, d++) {
      if (this.labels[i] === label) {return d;}
    }
    throw new Error(`Unknown label: ${label}`);
  }
  br(label: string): void { this.code.push(OP_BR, ...uleb(this.depth(label))); }
  brIf(label: string): void { this.code.push(OP_BR_IF, ...uleb(this.depth(label))); }
  finishFunc(): Array<number> {
    if (this.labels.length !== 0) {
      throw new Error(`Unclosed blocks at end of function: ${this.labels.join(", ")}`);
    }
    this.code.push(OP_END);
    return this.code;
  }
}

/** Function 2: hasNonAscii(len: i32) -> i32 (0 or 1). */
function buildHasNonAsciiBody(): Array<number> {
  const e = new Emitter();
  e.i32(0);
  e.set(1);
  e.get(0);
  e.i32(-64);
  e.push(OP_I32_AND);
  e.set(2);

  e.block("sBreak");
  e.loop("sLoop");
  e.get(1);
  e.get(2);
  e.push(OP_I32_GE_U);
  e.brIf("sBreak");
  e.get(1);
  e.push(
    SIMD, V128_LOAD, 0x00, ...uleb(INPUT_OFFSET),
    OP_LOCAL_GET, 1,
    SIMD, V128_LOAD, 0x00, ...uleb(INPUT_OFFSET + 16),
    SIMD, V128_OR,
    OP_LOCAL_GET, 1,
    SIMD, V128_LOAD, 0x00, ...uleb(INPUT_OFFSET + 32),
    SIMD, V128_OR,
    OP_LOCAL_GET, 1,
    SIMD, V128_LOAD, 0x00, ...uleb(INPUT_OFFSET + 48),
    SIMD, V128_OR,
    SIMD, I8X16_BITMASK,
  );
  e.if_();
  e.i32(1);
  e.push(OP_RETURN);
  e.end();
  e.get(1);
  e.i32(64);
  e.push(OP_I32_ADD);
  e.set(1);
  e.br("sLoop");
  e.end();
  e.end();

  e.block("tBreak");
  e.loop("tLoop");
  e.get(1);
  e.get(0);
  e.push(OP_I32_GE_U);
  e.brIf("tBreak");
  e.get(1);
  e.load8u(INPUT_OFFSET);
  e.i32(0x80);
  e.push(OP_I32_AND);
  e.if_();
  e.i32(1);
  e.push(OP_RETURN);
  e.end();
  e.get(1);
  e.i32(1);
  e.push(OP_I32_ADD);
  e.set(1);
  e.br("tLoop");
  e.end();
  e.end();

  e.i32(0);
  const body = e.finishFunc();
  const locals = [...uleb(1), ...uleb(2), TYPE_I32];
  const full = [...locals, ...body];
  return [...uleb(full.length), ...full];
}

/** Function 3: parseSheetRows(len, prevRowIdx, flags, sstLen, dateXfLen, keepLen) -> consumedBytes */
function buildParseSheetRowsBody(): Array<number> {
  const e = new Emitter();
  const L_POS = 6;
  const L_SAFE_POS = 7;
  const L_ROW_COUNT = 8;
  const L_CELL_COUNT = 9;
  const L_PREV_ROW = 10;
  const L_CUR_ROW = 11;
  const L_RVAL = 12;
  const L_ROW_CSTART = 13;
  const L_ROW_CCOUNT = 14;
  const L_ROW_MAX_COL = 15;
  const L_ROW_HAS_DATA = 16;
  const L_PREV_COL = 17;
  const L_MAX_EMITTED_COL = 18;
  const L_CH = 19;
  const L_KSTART = 20;
  const L_KEND = 21;
  const L_VSTART = 22;
  const L_VEND = 23;
  const L_CTYPE = 24;
  const L_CSTYLE = 25;
  const L_CCOL = 26;
  const L_SELF_CLOSING = 27;
  const L_SKIP_CELL = 28;
  const L_TMP1 = 29;
  const L_TMP2 = 30;
  const L_TMP3 = 31;
  const L_TMP4 = 32;
  const L_NEG = 33;
  const L_DIGITS = 34;
  const L_FRAC = 35;
  const L_DOT = 36;
  const L_TAG = 37;
  const L_MANT = 38; // i64
  const L_FVAL = 39; // f64
  const L_SAFE_CELLS = 40; // i32

  e.i32(0); e.set(L_POS);
  e.i32(0); e.set(L_SAFE_POS);
  e.i32(0); e.set(L_ROW_COUNT);
  e.i32(0); e.set(L_CELL_COUNT);
  e.i32(0); e.set(L_SAFE_CELLS);
  e.get(1); e.set(L_PREV_ROW);

  const skipWsToDone = () => {
    e.block("wsBreak");
    e.loop("wsLoop");
    e.get(L_POS);
    e.get(0);
    e.push(OP_I32_GE_U);
    e.brIf("done");
    e.get(L_POS);
    e.load8u(INPUT_OFFSET);
    e.i32(32);
    e.push(OP_I32_GT_U);
    e.brIf("wsBreak");
    e.get(L_POS);
    e.i32(1);
    e.push(OP_I32_ADD);
    e.set(L_POS);
    e.br("wsLoop");
    e.end();
    e.end();
  };

  e.block("done");
  e.loop("rowLoop");

  skipWsToDone();

  // Expect "<row" + (ws or '>')
  e.get(L_POS); e.i32(5); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_POS); e.load32(INPUT_OFFSET); e.i32(LE_ROW_OPEN); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET + 4); e.tee(L_CH); e.i32(32); e.push(OP_I32_GT_U);
  e.get(L_CH); e.i32(0x3e); e.push(OP_I32_NE, OP_I32_AND); e.brIf("done");

  e.get(L_POS); e.i32(4); e.push(OP_I32_ADD); e.set(L_POS);
  e.i32(-1); e.set(L_RVAL);

  e.block("rowAttrsDone");
  e.loop("rowAttrsLoop");
  skipWsToDone();
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x3e); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("rowAttrsDone");
  e.end();

  e.get(L_CH); e.i32(0x2f); e.push(OP_I32_EQ);
  e.get(L_CH); e.i32(0x3c); e.push(OP_I32_EQ, OP_I32_OR);
  e.get(L_CH); e.i32(0x80); e.push(OP_I32_GE_U, OP_I32_OR); e.brIf("done");

  e.get(L_POS); e.set(L_KSTART);
  e.block("rkDone");
  e.loop("rkLoop");
  e.get(L_POS); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x3a); e.push(OP_I32_EQ);
  e.get(L_CH); e.i32(0x3e); e.push(OP_I32_EQ, OP_I32_OR);
  e.get(L_CH); e.i32(0x80); e.push(OP_I32_GE_U, OP_I32_OR); e.brIf("done");
  e.get(L_CH); e.i32(0x3d); e.push(OP_I32_EQ);
  e.get(L_CH); e.i32(32); e.push(OP_I32_LE_U, OP_I32_OR); e.brIf("rkDone");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("rkLoop");
  e.end();
  e.end();
  e.get(L_POS); e.set(L_KEND);

  skipWsToDone();
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.i32(0x3d); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  skipWsToDone();
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.i32(0x22); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.tee(L_POS); e.set(L_VSTART);

  e.block("rvDone");
  e.loop("rvLoop");
  e.get(L_POS); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x80); e.push(OP_I32_GE_U);
  e.get(L_CH); e.i32(0x26); e.push(OP_I32_EQ, OP_I32_OR); e.brIf("done");
  e.get(L_CH); e.i32(0x22); e.push(OP_I32_EQ); e.brIf("rvDone");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("rvLoop");
  e.end();
  e.end();
  e.get(L_POS); e.set(L_VEND);
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);

  e.get(L_KEND); e.get(L_KSTART); e.push(OP_I32_SUB); e.i32(1); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_KSTART); e.load8u(INPUT_OFFSET); e.i32(0x72); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_VSTART); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("done");
  e.i32(0); e.set(L_TMP1);
  e.get(L_VSTART); e.set(L_TMP2);
  e.block("ruDone");
  e.loop("ruLoop");
  e.get(L_TMP2); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("ruDone");
  e.get(L_TMP2); e.load8u(INPUT_OFFSET); e.i32(48); e.push(OP_I32_SUB); e.tee(L_CH);
  e.i32(9); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP1); e.i32(10); e.push(OP_I32_MUL); e.get(L_CH); e.push(OP_I32_ADD); e.tee(L_TMP1);
  e.i32(1_048_576); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP2); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP2);
  e.br("ruLoop");
  e.end();
  e.end();
  e.get(L_TMP1); e.i32(1); e.push(OP_I32_LT_U); e.brIf("done");
  e.get(L_TMP1); e.i32(1); e.push(OP_I32_SUB); e.set(L_RVAL);
  e.end();
  e.end();

  e.br("rowAttrsLoop");
  e.end();
  e.end(); // rowAttrsDone

  // Resolve row index
  e.get(L_RVAL); e.i32(0); e.push(OP_I32_GE_S);
  e.if_();
  e.get(L_RVAL); e.set(L_CUR_ROW);
  e.else_();
  e.get(L_PREV_ROW); e.i32(1); e.push(OP_I32_ADD); e.tee(L_CUR_ROW);
  e.i32(1_048_576); e.push(OP_I32_GE_U); e.brIf("done");
  e.end();

  e.get(L_CELL_COUNT); e.set(L_ROW_CSTART);
  e.i32(0); e.set(L_ROW_CCOUNT);
  e.i32(-1); e.set(L_ROW_MAX_COL);
  e.i32(0); e.set(L_ROW_HAS_DATA);
  e.i32(-1); e.set(L_PREV_COL);
  e.i32(-1); e.set(L_MAX_EMITTED_COL);

  e.block("cellsDone");
  e.loop("cellLoop");

  skipWsToDone();
  e.get(L_POS); e.i32(6); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.i32(0x3c); e.push(OP_I32_NE); e.brIf("done");

  // Check "</row>"
  e.get(L_POS); e.load32(INPUT_OFFSET + 1); e.i32(LE_ROW_CLOSE); e.push(OP_I32_EQ);
  e.get(L_POS); e.load8u(INPUT_OFFSET + 5); e.i32(0x3e); e.push(OP_I32_EQ, OP_I32_AND);
  e.if_();
  e.get(L_POS); e.i32(6); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("cellsDone");
  e.end();

  // Expect "<c" + (ws | '>' | '/')
  e.get(L_POS); e.load8u(INPUT_OFFSET + 1); e.i32(0x63); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET + 2); e.tee(L_CH);
  e.i32(32); e.push(OP_I32_GT_U);
  e.get(L_CH); e.i32(0x3e); e.push(OP_I32_NE, OP_I32_AND);
  e.get(L_CH); e.i32(0x2f); e.push(OP_I32_NE, OP_I32_AND); e.brIf("done");

  e.get(L_CELL_COUNT); e.i32(MAX_WASM_CELLS); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.i32(2); e.push(OP_I32_ADD); e.set(L_POS);

  e.i32(0); e.set(L_CTYPE);
  e.i32(0); e.set(L_CSTYLE);
  e.i32(-1); e.set(L_CCOL);
  e.i32(0); e.set(L_SELF_CLOSING);

  e.block("cAttrsDone");
  e.loop("cAttrsLoop");
  skipWsToDone();
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x3e); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("cAttrsDone");
  e.end();

  e.get(L_CH); e.i32(0x2f); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET + 1); e.i32(0x3e); e.push(OP_I32_NE); e.brIf("done");
  e.i32(1); e.set(L_SELF_CLOSING);
  e.get(L_POS); e.i32(2); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("cAttrsDone");
  e.end();

  e.get(L_CH); e.i32(0x3c); e.push(OP_I32_EQ);
  e.get(L_CH); e.i32(0x80); e.push(OP_I32_GE_U, OP_I32_OR); e.brIf("done");

  e.get(L_POS); e.set(L_KSTART);
  e.block("ckDone");
  e.loop("ckLoop");
  e.get(L_POS); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x3a); e.push(OP_I32_EQ);
  e.get(L_CH); e.i32(0x3e); e.push(OP_I32_EQ, OP_I32_OR);
  e.get(L_CH); e.i32(0x80); e.push(OP_I32_GE_U, OP_I32_OR); e.brIf("done");
  e.get(L_CH); e.i32(0x3d); e.push(OP_I32_EQ);
  e.get(L_CH); e.i32(32); e.push(OP_I32_LE_U, OP_I32_OR); e.brIf("ckDone");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("ckLoop");
  e.end();
  e.end();
  e.get(L_POS); e.set(L_KEND);

  skipWsToDone();
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.i32(0x3d); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  skipWsToDone();
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.i32(0x22); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.tee(L_POS); e.set(L_VSTART);

  e.block("cvDone");
  e.loop("cvLoop");
  e.get(L_POS); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x80); e.push(OP_I32_GE_U);
  e.get(L_CH); e.i32(0x26); e.push(OP_I32_EQ, OP_I32_OR); e.brIf("done");
  e.get(L_CH); e.i32(0x22); e.push(OP_I32_EQ); e.brIf("cvDone");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("cvLoop");
  e.end();
  e.end();
  e.get(L_POS); e.set(L_VEND);
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);

  e.get(L_KEND); e.get(L_KSTART); e.push(OP_I32_SUB); e.i32(1); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_KSTART); e.load8u(INPUT_OFFSET); e.set(L_TMP1);

  // k == 'r'
  e.get(L_TMP1); e.i32(0x72); e.push(OP_I32_EQ);
  e.if_();
  e.i32(0); e.set(L_TMP2);
  e.i32(0); e.set(L_TMP3);
  e.get(L_VSTART); e.set(L_TMP4);
  e.block("colLetDone");
  e.loop("colLetLoop");
  e.get(L_TMP4); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("colLetDone");
  e.get(L_TMP4); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(65); e.push(OP_I32_GE_U); e.get(L_CH); e.i32(90); e.push(OP_I32_LE_U, OP_I32_AND);
  e.if_();
  e.get(L_TMP2); e.i32(26); e.push(OP_I32_MUL); e.get(L_CH); e.i32(64); e.push(OP_I32_SUB, OP_I32_ADD); e.set(L_TMP2);
  e.get(L_TMP3); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP3);
  e.get(L_TMP4); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP4);
  e.br("colLetLoop");
  e.end();
  e.get(L_CH); e.i32(97); e.push(OP_I32_GE_U); e.get(L_CH); e.i32(122); e.push(OP_I32_LE_U, OP_I32_AND);
  e.if_();
  e.get(L_TMP2); e.i32(26); e.push(OP_I32_MUL); e.get(L_CH); e.i32(96); e.push(OP_I32_SUB, OP_I32_ADD); e.set(L_TMP2);
  e.get(L_TMP3); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP3);
  e.get(L_TMP4); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP4);
  e.br("colLetLoop");
  e.end();
  e.br("colLetDone");
  e.end();
  e.end();

  e.get(L_TMP3); e.i32(1); e.push(OP_I32_LT_U);
  e.get(L_TMP3); e.i32(3); e.push(OP_I32_GT_U, OP_I32_OR);
  e.get(L_TMP2); e.i32(1); e.push(OP_I32_LT_U, OP_I32_OR);
  e.get(L_TMP2); e.i32(16_384); e.push(OP_I32_GT_U, OP_I32_OR);
  e.get(L_TMP4); e.get(L_VEND); e.push(OP_I32_GE_U, OP_I32_OR); e.brIf("done");

  e.i32(0); e.set(L_TMP3);
  e.block("crDone");
  e.loop("crLoop");
  e.get(L_TMP4); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("crDone");
  e.get(L_TMP4); e.load8u(INPUT_OFFSET); e.i32(48); e.push(OP_I32_SUB); e.tee(L_CH);
  e.i32(9); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP3); e.i32(10); e.push(OP_I32_MUL); e.get(L_CH); e.push(OP_I32_ADD); e.tee(L_TMP3);
  e.i32(1_048_576); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP4); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP4);
  e.br("crLoop");
  e.end();
  e.end();
  e.get(L_TMP3); e.i32(1); e.push(OP_I32_LT_U); e.brIf("done");
  e.get(L_TMP2); e.i32(1); e.push(OP_I32_SUB); e.set(L_CCOL);
  e.end(); // k=='r'

  // k == 's'
  e.get(L_TMP1); e.i32(0x73); e.push(OP_I32_EQ);
  e.if_();
  e.i32(0); e.set(L_CSTYLE);
  e.get(L_VSTART); e.set(L_TMP2);
  e.block("csDone");
  e.loop("csLoop");
  e.get(L_TMP2); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("csDone");
  e.get(L_TMP2); e.load8u(INPUT_OFFSET); e.i32(48); e.push(OP_I32_SUB); e.tee(L_CH);
  e.i32(9); e.push(OP_I32_GT_U); e.brIf("csDone");
  e.get(L_CSTYLE); e.i32(10); e.push(OP_I32_MUL); e.get(L_CH); e.push(OP_I32_ADD); e.set(L_CSTYLE);
  e.get(L_CSTYLE); e.i32(100_000_000); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP2); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP2);
  e.br("csLoop");
  e.end();
  e.end();
  e.end();

  // k == 't'
  e.get(L_TMP1); e.i32(0x74); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_VEND); e.get(L_VSTART); e.push(OP_I32_SUB); e.tee(L_TMP2);
  e.i32(1); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_VSTART); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x6e); e.push(OP_I32_EQ);
  e.if_();
  e.i32(0); e.set(L_CTYPE);
  e.else_();
  e.get(L_CH); e.i32(0x73); e.push(OP_I32_EQ);
  e.if_();
  e.i32(1); e.set(L_CTYPE);
  e.else_();
  e.get(L_CH); e.i32(0x62); e.push(OP_I32_EQ);
  e.if_();
  e.i32(2); e.set(L_CTYPE);
  e.else_();
  e.br("done");
  e.end();
  e.end();
  e.end();
  e.else_();
  e.get(L_TMP2); e.i32(9); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_VSTART); e.load32(INPUT_OFFSET); e.i32(LE_INLI); e.push(OP_I32_EQ);
  e.get(L_VSTART); e.load32(INPUT_OFFSET + 4); e.i32(LE_NEST); e.push(OP_I32_EQ, OP_I32_AND);
  e.get(L_VSTART); e.load8u(INPUT_OFFSET + 8); e.i32(0x72); e.push(OP_I32_EQ, OP_I32_AND);
  e.if_();
  e.i32(4); e.set(L_CTYPE);
  e.else_();
  e.br("done");
  e.end();
  e.else_();
  e.br("done");
  e.end();
  e.end();
  e.end(); // k=='t'
  e.end(); // kLen==1

  e.br("cAttrsLoop");
  e.end();
  e.end(); // cAttrsDone

  // Resolve col
  e.get(L_CCOL); e.i32(0); e.push(OP_I32_LT_S);
  e.if_();
  e.get(L_PREV_COL); e.i32(1); e.push(OP_I32_ADD); e.tee(L_CCOL);
  e.i32(16_384); e.push(OP_I32_GE_U); e.brIf("done");
  e.else_();
  e.get(L_CCOL); e.get(L_MAX_EMITTED_COL); e.push(OP_I32_LE_S); e.brIf("done");
  e.end();
  e.get(L_CCOL); e.set(L_PREV_COL);

  // Projection check
  e.i32(0); e.set(L_SKIP_CELL);
  e.get(2); e.i32(1); e.push(OP_I32_AND);
  e.if_();
  e.get(L_CCOL); e.get(5); e.push(OP_I32_GE_U);
  e.if_();
  e.i32(1); e.set(L_SKIP_CELL);
  e.else_();
  e.get(L_CCOL); e.load8u(KEEP_MASK_OFFSET); e.push(OP_I32_EQZ); e.set(L_SKIP_CELL);
  e.end();
  e.end();

  e.get(L_SELF_CLOSING); e.brIf("cellLoop");

  e.get(L_CTYPE); e.i32(4); e.push(OP_I32_NE);
  e.if_();
  e.get(L_POS); e.i32(11); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_POS); e.load32(INPUT_OFFSET); e.i32(0x00_ff_ff_ff); e.push(OP_I32_AND);
  e.i32(LE_V_OPEN); e.push(OP_I32_NE); e.brIf("done");

  e.get(L_POS); e.i32(3); e.push(OP_I32_ADD); e.tee(L_POS); e.set(L_VSTART);

  e.block("vEndDone");
  e.loop("vEndLoop");
  e.get(L_POS); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x3c); e.push(OP_I32_EQ); e.brIf("vEndDone");
  e.get(L_CH); e.i32(0x80); e.push(OP_I32_GE_U);
  e.get(L_CH); e.i32(0x26); e.push(OP_I32_EQ, OP_I32_OR); e.brIf("done");
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("vEndLoop");
  e.end();
  e.end();
  e.get(L_POS); e.set(L_VEND);

  e.get(L_POS); e.i32(8); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_POS); e.load32(INPUT_OFFSET); e.i32(LE_V_CLOSE); e.push(OP_I32_NE);
  e.get(L_POS); e.load32(INPUT_OFFSET + 4); e.i32(LE_C_CLOSE); e.push(OP_I32_NE, OP_I32_OR); e.brIf("done");
  e.get(L_POS); e.i32(8); e.push(OP_I32_ADD); e.set(L_POS);

  e.get(L_VSTART); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("cellLoop");

  e.block("tlDone");
  e.loop("tlLoop");
  e.get(L_VSTART); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("tlDone");
  e.get(L_VSTART); e.load8u(INPUT_OFFSET); e.i32(32); e.push(OP_I32_GT_U); e.brIf("tlDone");
  e.get(L_VSTART); e.i32(1); e.push(OP_I32_ADD); e.set(L_VSTART);
  e.br("tlLoop");
  e.end();
  e.end();

  e.block("trDone");
  e.loop("trLoop");
  e.get(L_VEND); e.get(L_VSTART); e.push(OP_I32_LE_U); e.brIf("trDone");
  e.get(L_VEND); e.i32(1); e.push(OP_I32_SUB); e.load8u(INPUT_OFFSET); e.i32(32); e.push(OP_I32_GT_U); e.brIf("trDone");
  e.get(L_VEND); e.i32(1); e.push(OP_I32_SUB); e.set(L_VEND);
  e.br("trLoop");
  e.end();
  e.end();

  e.get(L_VSTART); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("cellLoop");

  e.get(L_VEND); e.get(L_VSTART); e.push(OP_I32_LE_U); e.brIf("done");
  e.get(L_SKIP_CELL);
  e.if_();
  e.get(L_CTYPE); e.push(OP_I32_EQZ);
  e.if_();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.else_();
  e.get(L_CTYPE); e.i32(1); e.push(OP_I32_EQ);
  e.if_();
  e.i32(0); e.set(L_TMP1);
  e.get(L_VSTART); e.set(L_TMP2);
  e.block("ssDone");
  e.loop("ssLoop");
  e.get(L_TMP2); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("ssDone");
  e.get(L_TMP2); e.load8u(INPUT_OFFSET); e.i32(48); e.push(OP_I32_SUB); e.tee(L_CH);
  e.i32(9); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP1); e.i32(10); e.push(OP_I32_MUL); e.get(L_CH); e.push(OP_I32_ADD); e.set(L_TMP1);
  e.get(L_TMP1); e.i32(100_000_000); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP2); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP2);
  e.br("ssLoop");
  e.end();
  e.end();
  e.get(L_TMP1); e.get(3); e.push(OP_I32_LT_U);
  e.if_();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.end();
  e.else_();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.end();
  e.end();
  e.br("cellLoop");
  e.end();

  e.get(L_CTYPE); e.push(OP_I32_EQZ);
  e.if_();
  e.get(L_CSTYLE); e.get(4); e.push(OP_I32_LT_U);
  e.if_();
  e.get(L_CSTYLE); e.load8u(DATE_XF_OFFSET);
  e.if_();
  e.i32(3); e.set(L_TAG);
  e.else_();
  e.i32(0); e.set(L_TAG);
  e.end();
  e.else_();
  e.i32(0); e.set(L_TAG);
  e.end();

  e.i32(0); e.set(L_NEG);
  e.get(L_VSTART); e.set(L_TMP1);
  e.get(L_TMP1); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x2d); e.push(OP_I32_EQ);
  e.if_();
  e.i32(1); e.set(L_NEG);
  e.get(L_TMP1); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP1);
  e.else_();
  e.get(L_CH); e.i32(0x2b); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_TMP1); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP1);
  e.end();
  e.end();
  e.get(L_TMP1); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("cellLoop");

  e.i64(0); e.set(L_MANT);
  e.i32(0); e.set(L_DIGITS);
  e.i32(0); e.set(L_FRAC);
  e.i32(0); e.set(L_DOT);
  e.i32(1); e.set(L_TMP2);

  e.get(L_VEND); e.get(L_TMP1); e.push(OP_I32_SUB); e.i32(15); e.push(OP_I32_LE_U);
  e.if_();
  e.block("numDone");
  e.loop("numLoop");
  e.get(L_TMP1); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("numDone");
  e.get(L_TMP1); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(48); e.push(OP_I32_SUB); e.tee(L_TMP3);
  e.i32(9); e.push(OP_I32_LE_U);
  e.if_();
  e.get(L_DIGITS); e.i32(14); e.push(OP_I32_EQ);
  e.if_();
  e.i32(0); e.set(L_TMP2);
  e.br("numDone");
  e.end();
  e.get(L_MANT); e.i64(10); e.push(OP_I64_MUL);
  e.get(L_TMP3); e.push(OP_I64_EXTEND_I32_U, OP_I64_ADD); e.set(L_MANT);
  e.get(L_DIGITS); e.i32(1); e.push(OP_I32_ADD); e.set(L_DIGITS);
  e.get(L_FRAC); e.get(L_DOT); e.push(OP_I32_ADD); e.set(L_FRAC);
  e.else_();
  e.get(L_CH); e.i32(0x2e); e.push(OP_I32_EQ);
  e.get(L_DOT); e.push(OP_I32_EQZ, OP_I32_AND);
  e.if_();
  e.i32(1); e.set(L_DOT);
  e.else_();
  e.i32(0); e.set(L_TMP2);
  e.br("numDone");
  e.end();
  e.end();
  e.get(L_TMP1); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP1);
  e.br("numLoop");
  e.end();
  e.end();
  e.else_();
  e.i32(0); e.set(L_TMP2);
  e.end();

  e.get(L_TMP2); e.get(L_DIGITS); e.i32(0); e.push(OP_I32_GT_S, OP_I32_AND);
  e.if_();
  e.get(L_FRAC); e.push(OP_I32_EQZ);
  e.if_();
  e.get(L_MANT); e.push(OP_F64_CONVERT_I64_S); e.set(L_FVAL);
  e.else_();
  e.get(L_MANT); e.push(OP_F64_CONVERT_I64_S);
  e.get(L_FRAC); e.i32(3); e.push(OP_I32_SHL); e.loadf64(POW10_OFFSET);
  e.push(OP_F64_DIV); e.set(L_FVAL);
  e.end();
  e.get(L_NEG);
  e.if_();
  e.get(L_FVAL); e.push(OP_F64_NEG); e.set(L_FVAL);
  e.end();
  e.else_();
  e.get(L_VSTART); e.get(L_VEND); e.push(OP_CALL, 0);
  e.tee(L_FVAL); e.get(L_FVAL); e.push(OP_F64_NE); e.brIf("cellLoop");
  e.end();

  e.get(L_CELL_COUNT); e.i32(4); e.push(OP_I32_SHL); e.i32(CELL_REC_OFFSET); e.push(OP_I32_ADD); e.tee(L_TMP4);
  e.get(L_CCOL); e.store32(0);
  e.get(L_TMP4); e.get(L_TAG); e.store32(4);
  e.get(L_TMP4); e.get(L_FVAL); e.storef64(8);
  e.get(L_CELL_COUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_CELL_COUNT);
  e.get(L_ROW_CCOUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_ROW_CCOUNT);
  e.get(L_CCOL); e.set(L_MAX_EMITTED_COL);
  e.get(L_CCOL); e.get(L_ROW_MAX_COL); e.push(OP_I32_GT_S);
  e.if_();
  e.get(L_CCOL); e.set(L_ROW_MAX_COL);
  e.end();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.br("cellLoop");

  e.else_(); // Type 1 (SST) or 2 (Bool)
  e.get(L_CTYPE); e.i32(1); e.push(OP_I32_EQ);
  e.if_();
  e.i32(0); e.set(L_TMP1);
  e.get(L_VSTART); e.set(L_TMP2);
  e.block("sIdxDone");
  e.loop("sIdxLoop");
  e.get(L_TMP2); e.get(L_VEND); e.push(OP_I32_GE_U); e.brIf("sIdxDone");
  e.get(L_TMP2); e.load8u(INPUT_OFFSET); e.i32(48); e.push(OP_I32_SUB); e.tee(L_CH);
  e.i32(9); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP1); e.i32(10); e.push(OP_I32_MUL); e.get(L_CH); e.push(OP_I32_ADD); e.set(L_TMP1);
  e.get(L_TMP1); e.i32(100_000_000); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_TMP2); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP2);
  e.br("sIdxLoop");
  e.end();
  e.end();
  e.get(L_TMP1); e.get(3); e.push(OP_I32_LT_U);
  e.if_();
  e.get(L_CELL_COUNT); e.i32(4); e.push(OP_I32_SHL); e.i32(CELL_REC_OFFSET); e.push(OP_I32_ADD); e.tee(L_TMP4);
  e.get(L_CCOL); e.store32(0);
  e.get(L_TMP4); e.i32(1); e.store32(4);
  e.get(L_TMP4); e.get(L_TMP1); e.store32(8);
  e.get(L_CELL_COUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_CELL_COUNT);
  e.get(L_ROW_CCOUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_ROW_CCOUNT);
  e.get(L_CCOL); e.set(L_MAX_EMITTED_COL);
  e.get(L_CCOL); e.get(L_ROW_MAX_COL); e.push(OP_I32_GT_S);
  e.if_();
  e.get(L_CCOL); e.set(L_ROW_MAX_COL);
  e.end();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.end();
  e.br("cellLoop");

  e.else_(); // Type 2: Bool
  e.get(L_VEND); e.get(L_VSTART); e.push(OP_I32_SUB); e.i32(1); e.push(OP_I32_NE); e.brIf("done");
  e.get(L_VSTART); e.load8u(INPUT_OFFSET); e.i32(48); e.push(OP_I32_SUB); e.tee(L_TMP1);
  e.i32(1); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_CELL_COUNT); e.i32(4); e.push(OP_I32_SHL); e.i32(CELL_REC_OFFSET); e.push(OP_I32_ADD); e.tee(L_TMP4);
  e.get(L_CCOL); e.store32(0);
  e.get(L_TMP4); e.i32(2); e.store32(4);
  e.get(L_TMP4); e.get(L_TMP1); e.store32(8);
  e.get(L_CELL_COUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_CELL_COUNT);
  e.get(L_ROW_CCOUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_ROW_CCOUNT);
  e.get(L_CCOL); e.set(L_MAX_EMITTED_COL);
  e.get(L_CCOL); e.get(L_ROW_MAX_COL); e.push(OP_I32_GT_S);
  e.if_();
  e.get(L_CCOL); e.set(L_ROW_MAX_COL);
  e.end();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.br("cellLoop");
  e.end();
  e.end();

  e.else_(); // ctype == 4 (inlineStr): <is><t>...</t></is></c>
  e.get(L_POS); e.i32(20); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_POS); e.load32(INPUT_OFFSET); e.i32(0x3e_73_69_3c); e.push(OP_I32_NE);
  e.get(L_POS); e.load32(INPUT_OFFSET + 3); e.i32(0x3e_74_3c_3e); e.push(OP_I32_NE, OP_I32_OR); e.brIf("done");
  e.get(L_POS); e.i32(7); e.push(OP_I32_ADD); e.tee(L_POS); e.set(L_VSTART);

  e.block("tEndDone");
  e.loop("tEndLoop");
  e.get(L_POS); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET); e.tee(L_CH);
  e.i32(0x3c); e.push(OP_I32_EQ); e.brIf("tEndDone");
  e.get(L_CH); e.i32(0x80); e.push(OP_I32_GE_U);
  e.get(L_CH); e.i32(0x26); e.push(OP_I32_EQ, OP_I32_OR); e.brIf("done");
  e.get(L_CH); e.i32(0x5f); e.push(OP_I32_EQ);
  e.if_();
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GE_U); e.brIf("done");
  e.get(L_POS); e.load8u(INPUT_OFFSET + 1); e.i32(0x78); e.push(OP_I32_EQ); e.brIf("done");
  e.end();
  e.get(L_POS); e.i32(1); e.push(OP_I32_ADD); e.set(L_POS);
  e.br("tEndLoop");
  e.end();
  e.end();
  e.get(L_POS); e.set(L_VEND);

  e.get(L_POS); e.i32(13); e.push(OP_I32_ADD); e.get(0); e.push(OP_I32_GT_U); e.brIf("done");
  e.get(L_POS); e.load32(INPUT_OFFSET); e.i32(0x3e_74_2f_3c); e.push(OP_I32_NE);
  e.get(L_POS); e.load32(INPUT_OFFSET + 4); e.i32(0x73_69_2f_3c); e.push(OP_I32_NE, OP_I32_OR);
  e.get(L_POS); e.load8u(INPUT_OFFSET + 8); e.i32(0x3e); e.push(OP_I32_NE, OP_I32_OR);
  e.get(L_POS); e.load32(INPUT_OFFSET + 9); e.i32(LE_C_CLOSE); e.push(OP_I32_NE, OP_I32_OR); e.brIf("done");
  e.get(L_POS); e.i32(13); e.push(OP_I32_ADD); e.set(L_POS);

  e.get(L_VEND); e.get(L_VSTART); e.push(OP_I32_LE_U); e.brIf("done");
  e.get(L_SKIP_CELL);
  e.if_();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.else_();
  e.get(L_CELL_COUNT); e.i32(4); e.push(OP_I32_SHL); e.i32(CELL_REC_OFFSET); e.push(OP_I32_ADD); e.tee(L_TMP4);
  e.get(L_CCOL); e.store32(0);
  e.get(L_TMP4); e.i32(4); e.store32(4);
  e.get(L_TMP4); e.get(L_VSTART); e.store32(8);
  e.get(L_TMP4); e.get(L_VEND); e.get(L_VSTART); e.push(OP_I32_SUB); e.store32(12);
  e.get(L_CELL_COUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_CELL_COUNT);
  e.get(L_ROW_CCOUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_ROW_CCOUNT);
  e.get(L_CCOL); e.set(L_MAX_EMITTED_COL);
  e.get(L_CCOL); e.get(L_ROW_MAX_COL); e.push(OP_I32_GT_S);
  e.if_();
  e.get(L_CCOL); e.set(L_ROW_MAX_COL);
  e.end();
  e.i32(1); e.set(L_ROW_HAS_DATA);
  e.end();
  e.br("cellLoop");
  e.end(); // ctype!=4

  e.br("cellLoop");
  e.end();
  e.end(); // cellsDone

  // Commit row descriptor
  e.get(L_ROW_COUNT); e.i32(4); e.push(OP_I32_SHL); e.i32(ROW_DESC_OFFSET); e.push(OP_I32_ADD); e.tee(L_TMP4);
  e.get(L_CUR_ROW); e.store32(0);
  e.get(L_TMP4); e.get(L_ROW_CSTART); e.store32(4);
  e.get(L_TMP4); e.get(L_ROW_CCOUNT); e.store32(8);
  e.get(L_TMP4);
  e.get(L_ROW_HAS_DATA);
  e.if_("", TYPE_I32);
  e.i32(65_536); e.get(L_ROW_MAX_COL); e.i32(1); e.push(OP_I32_ADD, OP_I32_OR);
  e.else_();
  e.i32(0);
  e.end();
  e.store32(12);

  e.get(L_CUR_ROW); e.set(L_PREV_ROW);
  e.get(L_ROW_COUNT); e.i32(1); e.push(OP_I32_ADD); e.set(L_ROW_COUNT);
  e.get(L_CELL_COUNT); e.set(L_SAFE_CELLS);
  e.get(L_POS); e.set(L_SAFE_POS);

  e.get(L_ROW_COUNT); e.i32(MAX_WASM_ROWS); e.push(OP_I32_GE_U);
  e.get(L_CELL_COUNT); e.i32(MAX_WASM_CELLS); e.push(OP_I32_GE_U, OP_I32_OR);
  e.brIf("done");

  e.br("rowLoop");
  e.end();
  e.end(); // done

  e.i32(REG_OUT_ROWS); e.get(L_ROW_COUNT); e.store32(0);
  e.i32(REG_OUT_CELLS); e.get(L_SAFE_CELLS); e.store32(0);
  e.i32(REG_NEXT_ROW_IDX); e.get(L_PREV_ROW); e.store32(0);
  e.get(L_SAFE_POS);

  const body = e.finishFunc();
  const locals = [
    ...uleb(4),
    ...uleb(32), TYPE_I32, // 6..37
    ...uleb(1), TYPE_I64,  // 38
    ...uleb(1), TYPE_F64,  // 39
    ...uleb(1), TYPE_I32,  // 40 (L_SAFE_CELLS)
  ];
  const full = [...locals, ...body];
  return [...uleb(full.length), ...full];
}

/** Function 4: encodeNumericGrid(startXmlRow, numRows, numCols, colMajor) -> outLen */
function buildEncodeNumericGridBody(): Array<number> {
  const e = new Emitter();
  const L_OUT = 4;
  const L_R = 5;
  const L_C = 6;
  const L_ROW_NUM = 7;
  const L_RDIG_START = 8;
  const L_COL_PACK = 9;
  const L_COL_LEN = 10;
  const L_TMP = 11;
  const L_TMP2 = 12;
  const L_SCALED = 13;
  const L_FRAC = 14;
  const L_WHOLE = 15;
  const L_IV = 16;   // i64
  const L_VAL = 17;  // f64
  const L_AV = 18;   // f64

  const emitAscii32s = (s: string) => {
    const bytes = Array.from(new TextEncoder().encode(s));
    let off = 0;
    while (off + 4 <= bytes.length) {
      const w = bytes[off]! | (bytes[off + 1]! << 8) | (bytes[off + 2]! << 16) | (bytes[off + 3]! << 24);
      e.get(L_OUT); e.i32(w | 0); e.store32(off);
      off += 4;
    }
    while (off + 2 <= bytes.length) {
      const w = bytes[off]! | (bytes[off + 1]! << 8);
      e.get(L_OUT); e.i32(w); e.store16(off);
      off += 2;
    }
    while (off < bytes.length) {
      e.get(L_OUT); e.i32(bytes[off]!); e.store8(off);
      off += 1;
    }
    e.get(L_OUT); e.i32(bytes.length); e.push(OP_I32_ADD); e.set(L_OUT);
  };

  const emitU64DigitsFrom = (val64Local: number) => {
    e.get(val64Local); e.i64(0); e.push(OP_I64_EQ);
    e.if_();
    e.get(L_OUT); e.i32(48); e.store8(0);
    e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
    e.else_();
    e.i32(56); e.set(L_TMP);
    e.block("dDone");
    e.loop("dLoop");
    e.get(val64Local); e.i64(100); e.push(OP_I64_LT_U); e.brIf("dDone");
    e.get(val64Local); e.i64(100); e.push(OP_I64_REM_U, OP_I32_WRAP_I64); e.i32(1); e.push(OP_I32_SHL); e.set(L_TMP2);
    e.get(L_TMP); e.i32(2); e.push(OP_I32_SUB); e.tee(L_TMP);
    e.get(L_TMP2); e.load8u(DIGIT_PAIRS_OFFSET + 1); e.i32(8); e.push(OP_I32_SHL);
    e.get(L_TMP2); e.load8u(DIGIT_PAIRS_OFFSET); e.push(OP_I32_OR); e.store16(0);
    e.get(val64Local); e.i64(100); e.push(OP_I64_DIV_U); e.set(val64Local);
    e.br("dLoop");
    e.end();
    e.end();

    e.get(val64Local); e.push(OP_I32_WRAP_I64); e.tee(L_TMP2); e.i32(10); e.push(OP_I32_GE_U);
    e.if_();
    e.get(L_TMP2); e.i32(1); e.push(OP_I32_SHL); e.set(L_TMP2);
    e.get(L_TMP); e.i32(2); e.push(OP_I32_SUB); e.tee(L_TMP);
    e.get(L_TMP2); e.load8u(DIGIT_PAIRS_OFFSET + 1); e.i32(8); e.push(OP_I32_SHL);
    e.get(L_TMP2); e.load8u(DIGIT_PAIRS_OFFSET); e.push(OP_I32_OR); e.store16(0);
    e.else_();
    e.get(L_TMP); e.i32(1); e.push(OP_I32_SUB); e.tee(L_TMP);
    e.get(L_TMP2); e.i32(48); e.push(OP_I32_ADD); e.store8(0);
    e.end();

    e.block("cpDone");
    e.loop("cpLoop");
    e.get(L_TMP); e.i32(56); e.push(OP_I32_GE_U); e.brIf("cpDone");
    e.get(L_OUT); e.get(L_TMP); e.load8u(0); e.store8(0);
    e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
    e.get(L_TMP); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP);
    e.br("cpLoop");
    e.end();
    e.end();
    e.end();
  };

  e.i32(ENCODE_OUT_OFFSET); e.set(L_OUT);
  e.i32(0); e.set(L_R);

  e.block("rDone");
  e.loop("rLoop");
  e.get(L_R); e.get(1); e.push(OP_I32_GE_U); e.brIf("rDone");

  e.get(0); e.get(L_R); e.push(OP_I32_ADD); e.i32(1); e.push(OP_I32_ADD); e.set(L_ROW_NUM);
  e.i32(32); e.set(L_RDIG_START);
  e.get(L_ROW_NUM); e.set(L_TMP);
  e.block("rdDone");
  e.loop("rdLoop");
  e.get(L_RDIG_START); e.i32(1); e.push(OP_I32_SUB); e.tee(L_RDIG_START);
  e.get(L_TMP); e.i32(10); e.push(OP_I32_REM_U); e.i32(48); e.push(OP_I32_ADD); e.store8(0);
  e.get(L_TMP); e.i32(10); e.push(OP_I32_DIV_U); e.tee(L_TMP);
  e.push(OP_I32_EQZ); e.brIf("rdDone");
  e.br("rdLoop");
  e.end();
  e.end();

  emitAscii32s('<row r="');
  e.get(L_RDIG_START); e.set(L_TMP);
  e.block("rcpDone");
  e.loop("rcpLoop");
  e.get(L_TMP); e.i32(32); e.push(OP_I32_GE_U); e.brIf("rcpDone");
  e.get(L_OUT); e.get(L_TMP); e.load8u(0); e.store8(0);
  e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
  e.get(L_TMP); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP);
  e.br("rcpLoop");
  e.end();
  e.end();
  emitAscii32s('">');

  e.i32(0); e.set(L_C);
  e.block("cDone");
  e.loop("cLoop");
  e.get(L_C); e.get(2); e.push(OP_I32_GE_U); e.brIf("cDone");

  e.get(3);
  e.if_("", TYPE_I32);
  e.get(L_C); e.get(1); e.push(OP_I32_MUL); e.get(L_R); e.push(OP_I32_ADD);
  e.else_();
  e.get(L_R); e.get(2); e.push(OP_I32_MUL); e.get(L_C); e.push(OP_I32_ADD);
  e.end();
  e.i32(3); e.push(OP_I32_SHL); e.loadf64(ENCODE_VALS_OFFSET); e.set(L_VAL);

  emitAscii32s('<c r="');
  e.get(L_C); e.i32(2); e.push(OP_I32_SHL); e.load32(COL_LETTERS_OFFSET);
  e.tee(L_COL_PACK); e.i32(0xff); e.push(OP_I32_AND); e.set(L_COL_LEN);
  e.get(L_OUT); e.get(L_COL_PACK); e.i32(8); e.push(OP_I32_SHR_U); e.store32(0);
  e.get(L_OUT); e.get(L_COL_LEN); e.push(OP_I32_ADD); e.set(L_OUT);

  e.get(L_RDIG_START); e.set(L_TMP);
  e.block("ccpDone");
  e.loop("ccpLoop");
  e.get(L_TMP); e.i32(32); e.push(OP_I32_GE_U); e.brIf("ccpDone");
  e.get(L_OUT); e.get(L_TMP); e.load8u(0); e.store8(0);
  e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
  e.get(L_TMP); e.i32(1); e.push(OP_I32_ADD); e.set(L_TMP);
  e.br("ccpLoop");
  e.end();
  e.end();

  e.get(L_VAL); e.get(L_VAL); e.push(OP_F64_NE);
  e.if_();
  emitAscii32s('" t="e"><v>#NUM!</v></c>');
  e.else_();
  e.get(L_VAL); e.f64(Infinity); e.push(OP_F64_EQ);
  e.get(L_VAL); e.f64(-Infinity); e.push(OP_F64_EQ, OP_I32_OR);
  e.if_();
  emitAscii32s('" t="e"><v>#DIV/0!</v></c>');
  e.else_();
  emitAscii32s('"><v>');

  e.get(L_VAL); e.f64(0.0); e.push(OP_F64_EQ);
  e.if_();
  e.get(L_OUT); e.i32(48); e.store8(0);
  e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
  e.else_();
  e.get(L_VAL); e.f64(0.0); e.push(OP_F64_LT);
  e.if_("", TYPE_F64);
  e.get(L_VAL); e.push(OP_F64_NEG);
  e.else_();
  e.get(L_VAL);
  e.end();
  e.set(L_AV);

  e.get(L_AV); e.get(L_AV); e.push(OP_F64_TRUNC, OP_F64_EQ);
  e.get(L_AV); e.f64(9_007_199_254_740_991.0); e.push(OP_F64_LT, OP_I32_AND);
  e.if_();
  e.get(L_VAL); e.f64(0.0); e.push(OP_F64_LT);
  e.if_();
  e.get(L_OUT); e.i32(45); e.store8(0);
  e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
  e.end();
  e.get(L_AV); e.push(OP_I64_TRUNC_F64_S); e.set(L_IV);
  emitU64DigitsFrom(L_IV);
  e.else_();

  e.i32(0); e.set(L_TMP);
  e.get(L_AV); e.f64(0.01); e.push(OP_F64_GE);
  e.get(L_AV); e.f64(1_000_000.0); e.push(OP_F64_LT, OP_I32_AND);
  e.if_();
  e.get(L_AV); e.f64(100.0); e.push(OP_F64_MUL); e.f64(0.5); e.push(OP_F64_ADD, OP_I32_TRUNC_F64_S);
  e.tee(L_SCALED); e.push(OP_F64_CONVERT_I32_S); e.f64(100.0); e.push(OP_F64_DIV);
  e.get(L_AV); e.push(OP_F64_EQ);
  e.if_();
  e.i32(1); e.set(L_TMP);
  e.get(L_VAL); e.f64(0.0); e.push(OP_F64_LT);
  e.if_();
  e.get(L_OUT); e.i32(45); e.store8(0);
  e.get(L_OUT); e.i32(1); e.push(OP_I32_ADD); e.set(L_OUT);
  e.end();
  e.get(L_SCALED); e.i32(100); e.push(OP_I32_DIV_U); e.set(L_WHOLE);
  e.get(L_SCALED); e.i32(100); e.push(OP_I32_REM_U); e.set(L_FRAC);
  e.get(L_WHOLE); e.push(OP_I64_EXTEND_I32_U); e.set(L_IV);
  emitU64DigitsFrom(L_IV);
  e.get(L_OUT); e.i32(0x2e); e.store8(0);
  e.get(L_OUT); e.get(L_FRAC); e.i32(1); e.push(OP_I32_SHL); e.tee(L_TMP2);
  e.load8u(DIGIT_PAIRS_OFFSET); e.store8(1);
  e.get(L_FRAC); e.i32(10); e.push(OP_I32_REM_U);
  e.if_();
  e.get(L_OUT); e.get(L_TMP2); e.load8u(DIGIT_PAIRS_OFFSET + 1); e.store8(2);
  e.get(L_OUT); e.i32(3); e.push(OP_I32_ADD); e.set(L_OUT);
  e.else_();
  e.get(L_OUT); e.i32(2); e.push(OP_I32_ADD); e.set(L_OUT);
  e.end();
  e.end();
  e.end();

  e.get(L_TMP); e.push(OP_I32_EQZ);
  e.if_();
  e.get(L_OUT); e.get(L_VAL); e.get(L_OUT); e.push(OP_CALL, 1, OP_I32_ADD); e.set(L_OUT);
  e.end();
  e.end();
  e.end();
  emitAscii32s('</v></c>');
  e.end();
  e.end();

  e.get(L_C); e.i32(1); e.push(OP_I32_ADD); e.set(L_C);
  e.br("cLoop");
  e.end();
  e.end();

  emitAscii32s('</row>');

  e.get(L_R); e.i32(1); e.push(OP_I32_ADD); e.set(L_R);
  e.br("rLoop");
  e.end();
  e.end();

  e.get(L_OUT); e.i32(ENCODE_OUT_OFFSET); e.push(OP_I32_SUB);
  const body = e.finishFunc();
  const locals = [
    ...uleb(3),
    ...uleb(12), TYPE_I32,
    ...uleb(1), TYPE_I64,
    ...uleb(2), TYPE_F64,
  ];
  const full = [...locals, ...body];
  return [...uleb(full.length), ...full];
}

function buildWasm(): Uint8Array {
  const magic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const typeSec = section(1, [
    ...uleb(5),
    0x60, 2, TYPE_I32, TYPE_I32, 1, TYPE_F64,
    0x60, 2, TYPE_F64, TYPE_I32, 1, TYPE_I32,
    0x60, 1, TYPE_I32, 1, TYPE_I32,
    0x60, 6, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, 1, TYPE_I32,
    0x60, 4, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, 1, TYPE_I32,
  ]);
  const importSec = section(2, [
    ...uleb(2),
    ...strBytes("env"), ...strBytes("parseF64Slow"), 0x00, 0,
    ...strBytes("env"), ...strBytes("formatF64Slow"), 0x00, 1,
  ]);
  const funcSec = section(3, [...uleb(3), 2, 3, 4]);
  const memSec = section(5, [...uleb(1), 0x01, ...uleb(PAGES), ...uleb(PAGES)]);
  const expSec = section(7, [
    ...uleb(4),
    ...strBytes("memory"), 0x02, 0,
    ...strBytes("hasNonAscii"), 0x00, 2,
    ...strBytes("parseSheetRows"), 0x00, 3,
    ...strBytes("encodeNumericGrid"), 0x00, 4,
  ]);
  const codeSec = section(10, [
    ...uleb(3),
    ...buildHasNonAsciiBody(),
    ...buildParseSheetRowsBody(),
    ...buildEncodeNumericGridBody(),
  ]);

  return new Uint8Array([
    ...magic,
    ...typeSec,
    ...importSec,
    ...funcSec,
    ...memSec,
    ...expSec,
    ...codeSec,
  ]);
}

function initStaticTables(mem: WebAssembly.Memory): void {
  const f64 = new Float64Array(mem.buffer, POW10_OFFSET, 23);
  for (let i = 0; i < 23; i++) {f64[i] = 10 ** i;}

  const u32 = new Uint32Array(mem.buffer, COL_LETTERS_OFFSET, 16_384);
  for (let col = 0; col < 16_384; col++) {
    let n = col;
    const cs: Array<number> = [];
    while (n >= 0) {
      cs.push(65 + (n % 26));
      n = Math.floor(n / 26) - 1;
    }
    const len = cs.length;
    const b0 = cs[len - 1] ?? 0;
    const b1 = len >= 2 ? cs[len - 2]! : 0;
    const b2 = len >= 3 ? cs[len - 3]! : 0;
    u32[col] = len | (b0 << 8) | (b1 << 16) | (b2 << 24);
  }

  const u8 = new Uint8Array(mem.buffer, DIGIT_PAIRS_OFFSET, 200);
  for (let i = 0; i < 100; i++) {
    u8[i * 2] = 48 + Math.floor(i / 10);
    u8[i * 2 + 1] = 48 + (i % 10);
  }
}

const wasm = buildWasm().slice();
if (!WebAssembly.validate(wasm)) {
  try {
    void new WebAssembly.Module(wasm);
  } catch (error) {
    console.error(error);
  }
  throw new Error("Generated WASM failed WebAssembly.validate!");
}

const mod = await WebAssembly.compile(wasm);
let memBuf = new Uint8Array(0);
const dec = new TextDecoder("latin1");
const enc = new TextEncoder();
const inst = new WebAssembly.Instance(mod, {
  env: {
    parseF64Slow(start: number, end: number): number {
      return Number(dec.decode(memBuf.subarray(INPUT_OFFSET + start, INPUT_OFFSET + end)));
    },
    formatF64Slow(val: number, dstPtr: number): number {
      const s = String(val);
      const bytes = enc.encode(s);
      memBuf.set(bytes, dstPtr);
      return bytes.length;
    },
  },
});
const mem = inst.exports.memory as WebAssembly.Memory;
memBuf = new Uint8Array(mem.buffer);
initStaticTables(mem);

const hasNonAsciiFn = inst.exports.hasNonAscii as (len: number) => number;
const parseSheetRowsFn = inst.exports.parseSheetRows as (
  len: number,
  prevRowIdx: number,
  flags: number,
  sstLen: number,
  dateXfLen: number,
  keepLen: number,
) => number;
const encodeNumericGridFn = inst.exports.encodeNumericGrid as (
  startXmlRow: number,
  numRows: number,
  numCols: number,
  colMajor: number,
) => number;

const asciiSample = enc.encode("hello world ".repeat(20));
new Uint8Array(mem.buffer, INPUT_OFFSET, asciiSample.length).set(asciiSample);
if (hasNonAsciiFn(asciiSample.length) !== 0) {throw new Error("hasNonAscii false positive");}
const utf8Sample = enc.encode("a".repeat(130) + "🌍");
new Uint8Array(mem.buffer, INPUT_OFFSET, utf8Sample.length).set(utf8Sample);
if (hasNonAsciiFn(utf8Sample.length) !== 1) {throw new Error("hasNonAscii missed UTF-8");}

const xmlSample = enc.encode(
  '<row r="1"><c r="A1"><v>42.5</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" t="b"><v>1</v></c><c r="D1" t="inlineStr"><is><t>hi</t></is></c><c r="E1"><v>-0</v></c><c r="F1"><v>1.23e-9</v></c></row>' +
  '<row><c r="A2"><v>99</v></c><!-- bail --><c r="B2"><v>1</v></c></row>',
);
new Uint8Array(mem.buffer, INPUT_OFFSET, xmlSample.length).set(xmlSample);
const consumed = parseSheetRowsFn(xmlSample.length, -1, 0, 5, 0, 0);
const regs = new Int32Array(mem.buffer, 0, 4);
if (regs[1] !== 1 || regs[2] !== 6 || consumed <= 0) {
  throw new Error(`parseSheetRows smoke failed: rows=${regs[1]}, cells=${regs[2]}, consumed=${consumed}`);
}

const vals = new Float64Array(mem.buffer, ENCODE_VALS_OFFSET, 6);
vals.set([0, -0, 42.5, -1.25, Number.NaN, 1.23e-12]);
const encLen = encodeNumericGridFn(0, 2, 3, 0);
const encStr = dec.decode(new Uint8Array(mem.buffer, ENCODE_OUT_OFFSET, encLen));
const expectedXml =
  '<row r="1"><c r="A1"><v>0</v></c><c r="B1"><v>0</v></c><c r="C1"><v>42.5</v></c></row>' +
  '<row r="2"><c r="A2"><v>-1.25</v></c><c r="B2" t="e"><v>#NUM!</v></c><c r="C2"><v>1.23e-12</v></c></row>';
if (encStr !== expectedXml) {
  throw new Error(`encodeNumericGrid smoke failed:\ngot:      ${encStr}\nexpected: ${expectedXml}`);
}

const tsOutPath = path.resolve(import.meta.dir, "../src/xml/wasm-simd-bytes.ts");
const wasmOutPath = path.resolve(import.meta.dir, "../src/xml/scanner.wasm");

const lines: Array<string> = [
  "// Generated by ts/scripts/gen-wasm.ts — do not edit by hand.",
  `export const WASM_INPUT_OFFSET = ${INPUT_OFFSET};`,
  `export const WASM_CHUNK_SIZE = ${CHUNK_SIZE};`,
  `export const WASM_ROW_DESC_OFFSET = ${ROW_DESC_OFFSET};`,
  `export const WASM_MAX_ROWS = ${MAX_WASM_ROWS};`,
  `export const WASM_CELL_REC_OFFSET = ${CELL_REC_OFFSET};`,
  `export const WASM_MAX_CELLS = ${MAX_WASM_CELLS};`,
  `export const WASM_POW10_OFFSET = ${POW10_OFFSET};`,
  `export const WASM_DATE_XF_OFFSET = ${DATE_XF_OFFSET};`,
  `export const WASM_MAX_DATE_XFS = ${MAX_DATE_XFS};`,
  `export const WASM_KEEP_MASK_OFFSET = ${KEEP_MASK_OFFSET};`,
  `export const WASM_MAX_KEEP_COLS = ${MAX_KEEP_COLS};`,
  `export const WASM_COL_LETTERS_OFFSET = ${COL_LETTERS_OFFSET};`,
  `export const WASM_DIGIT_PAIRS_OFFSET = ${DIGIT_PAIRS_OFFSET};`,
  `export const WASM_ENCODE_VALS_OFFSET = ${ENCODE_VALS_OFFSET};`,
  `export const WASM_ENCODE_MAX_F64S = ${ENCODE_MAX_F64S};`,
  `export const WASM_ENCODE_OUT_OFFSET = ${ENCODE_OUT_OFFSET};`,
  `export const WASM_ENCODE_OUT_CAP = ${ENCODE_OUT_CAP};`,
  `export const WASM_SIMD_BYTES = new Uint8Array([`,
];
for (let i = 0; i < wasm.length; i += 16) {
  lines.push("  " + Array.from(wasm.subarray(i, i + 16)).join(",") + ",");
}
lines.push("]);");

await Bun.write(tsOutPath, lines.join("\n") + "\n");
await Bun.write(wasmOutPath, wasm);
console.log(`Generated ${wasm.length}B WASM SIMD128 kernel (${regs[2]} parsed cells, ${encLen}B encoded XML)`);
