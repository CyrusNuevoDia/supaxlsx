import { getWasmScannerModule } from "./wasm-scanner-module";
import {
  WASM_CELL_REC_OFFSET,
  WASM_CHUNK_SIZE,
  WASM_COL_LETTERS_OFFSET,
  WASM_DATE_XF_OFFSET,
  WASM_DIGIT_PAIRS_OFFSET,
  WASM_ENCODE_MAX_F64S,
  WASM_ENCODE_OUT_CAP,
  WASM_ENCODE_OUT_OFFSET,
  WASM_ENCODE_VALS_OFFSET,
  WASM_INPUT_OFFSET,
  WASM_KEEP_MASK_OFFSET,
  WASM_MAX_DATE_XFS,
  WASM_MAX_KEEP_COLS,
  WASM_MAX_ROWS,
  WASM_POW10_OFFSET,
  WASM_ROW_DESC_OFFSET,
} from "./wasm-simd-bytes";

export const WASM_CROSSOVER_BYTES = 8192;
export {
  WASM_CHUNK_SIZE,
  WASM_ENCODE_MAX_F64S,
  WASM_ENCODE_OUT_CAP,
  WASM_MAX_DATE_XFS,
  WASM_MAX_KEEP_COLS,
};

const latin1Decoder = new TextDecoder("latin1");
const utf8Encoder = new TextEncoder();

export interface WasmScannerState {
  memU8: Uint8Array;
  input: Uint8Array;
  regs: Int32Array;
  rowDesc: Int32Array;
  cellRecI32: Int32Array;
  cellRecF64: Float64Array;
  dateXf: Uint8Array;
  keepMask: Uint8Array;
  hasNonAscii: (len: number) => number;
  parseSheetRows: (
    len: number,
    prevRowIdx: number,
    flags: number,
    sstLen: number,
    dateXfLen: number,
    keepLen: number,
  ) => number;
}

export interface WasmEncoderState {
  valsF64: Float64Array;
  outBytes: Uint8Array;
  encodeNumericGrid: (
    startXmlRow: number,
    numRows: number,
    numCols: number,
    colMajor: number,
  ) => number;
}

function initStaticTables(mem: WebAssembly.Memory): void {
  const f64 = new Float64Array(mem.buffer, WASM_POW10_OFFSET, 23);
  for (let i = 0; i < 23; i++) {f64[i] = 10 ** i;}

  const u32 = new Uint32Array(mem.buffer, WASM_COL_LETTERS_OFFSET, 16_384);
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

  const u8 = new Uint8Array(mem.buffer, WASM_DIGIT_PAIRS_OFFSET, 200);
  for (let i = 0; i < 100; i++) {
    u8[i * 2] = 48 + Math.floor(i / 10);
    u8[i * 2 + 1] = 48 + (i % 10);
  }
}

interface KernelInstance {
  inst: WebAssembly.Instance;
  mem: WebAssembly.Memory;
  memU8: Uint8Array;
}

function instantiateKernel(): KernelInstance {
  const mod = getWasmScannerModule();
  let memU8 = new Uint8Array(0);
  const inst = new WebAssembly.Instance(mod, {
    env: {
      parseF64Slow(start: number, end: number): number {
        return Number(latin1Decoder.decode(memU8.subarray(WASM_INPUT_OFFSET + start, WASM_INPUT_OFFSET + end)));
      },
      formatF64Slow(val: number, dstPtr: number): number {
        const s = String(val);
        const len = s.length;
        for (let i = 0; i < len; i++) {
          memU8[dstPtr + i] = s.charCodeAt(i);
        }
        return len;
      },
    },
  });
  const mem = inst.exports.memory as WebAssembly.Memory;
  memU8 = new Uint8Array(mem.buffer);
  initStaticTables(mem);
  return { inst, mem, memU8 };
}

let cachedScanner: WasmScannerState | null = null;
let cachedEncoder: WasmEncoderState | null = null;
let wasmUnavailable = false;

export function getWasmScanner(): WasmScannerState | null {
  if (cachedScanner) {return cachedScanner;}
  if (wasmUnavailable) {return null;}
  try {
    const { inst, mem, memU8 } = instantiateKernel();
    cachedScanner = {
      memU8,
      input: new Uint8Array(mem.buffer, WASM_INPUT_OFFSET, WASM_CHUNK_SIZE),
      regs: new Int32Array(mem.buffer, 0, 8),
      rowDesc: new Int32Array(mem.buffer, WASM_ROW_DESC_OFFSET, WASM_MAX_ROWS * 4),
      cellRecI32: new Int32Array(mem.buffer, WASM_CELL_REC_OFFSET, 49_152 * 4),
      cellRecF64: new Float64Array(mem.buffer, WASM_CELL_REC_OFFSET, 49_152 * 2),
      dateXf: new Uint8Array(mem.buffer, WASM_DATE_XF_OFFSET, WASM_MAX_DATE_XFS),
      keepMask: new Uint8Array(mem.buffer, WASM_KEEP_MASK_OFFSET, WASM_MAX_KEEP_COLS),
      hasNonAscii: inst.exports.hasNonAscii as WasmScannerState["hasNonAscii"],
      parseSheetRows: inst.exports.parseSheetRows as WasmScannerState["parseSheetRows"],
    };
    return cachedScanner;
  } catch {
    wasmUnavailable = true;
    return null;
  }
}

export function getWasmEncoder(): WasmEncoderState | null {
  if (cachedEncoder) {return cachedEncoder;}
  if (wasmUnavailable) {return null;}
  try {
    const { inst, mem } = instantiateKernel();
    cachedEncoder = {
      valsF64: new Float64Array(mem.buffer, WASM_ENCODE_VALS_OFFSET, WASM_ENCODE_MAX_F64S),
      outBytes: new Uint8Array(mem.buffer, WASM_ENCODE_OUT_OFFSET, WASM_ENCODE_OUT_CAP),
      encodeNumericGrid: inst.exports.encodeNumericGrid as WasmEncoderState["encodeNumericGrid"],
    };
    return cachedEncoder;
  } catch {
    wasmUnavailable = true;
    return null;
  }
}

void utf8Encoder;
