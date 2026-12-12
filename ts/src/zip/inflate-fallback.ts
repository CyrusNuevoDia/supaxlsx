import { XLSXFormatError, XLSXLimitError } from "../errors";

const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(32);
(() => {
  FIXED_LIT_LEN.fill(8, 0, 144);
  FIXED_LIT_LEN.fill(9, 144, 256);
  FIXED_LIT_LEN.fill(7, 256, 280);
  FIXED_LIT_LEN.fill(8, 280, 288);
  FIXED_DIST_LEN.fill(5);
})();

const CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);
const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12_289, 16_385, 24_577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

interface HuffTable {
  counts: Uint16Array;
  symbols: Uint16Array;
  maxBits: number;
}

function buildHuff(lengths: Uint8Array, numSyms: number): HuffTable {
  const counts = new Uint16Array(16);
  let maxBits = 0;
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i]!;
    if (l > 0) {
      counts[l]!++;
      if (l > maxBits) {maxBits = l;}
    }
  }
  const offsets = new Uint16Array(16);
  for (let b = 1; b <= 15; b++) {
    offsets[b] = offsets[b - 1]! + counts[b - 1]!;
  }
  const symbols = new Uint16Array(numSyms);
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i]!;
    if (l > 0) {
      const idx = offsets[l]!;
      offsets[l] = idx + 1;
      symbols[idx] = i;
    }
  }
  return { counts, symbols, maxBits };
}

const FIXED_LIT_TABLE = buildHuff(FIXED_LIT_LEN, 288);
const FIXED_DIST_TABLE = buildHuff(FIXED_DIST_LEN, 32);

export function inflateRawPureTS(
  src: Uint8Array,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  expectedSize?: number,
): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  function ensureBits(n: number): void {
    while (bitCount < n) {
      if (bytePos >= src.length) {
        throw new XLSXFormatError("Truncated DEFLATE stream");
      }
      bitBuf |= src[bytePos++]! << bitCount;
      bitCount += 8;
    }
  }

  function readBits(n: number): number {
    if (n === 0) {return 0;}
    ensureBits(n);
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return v;
  }

  function decodeSym(t: HuffTable): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= t.maxBits; len++) {
      ensureBits(1);
      code |= bitBuf & 1;
      bitBuf >>>= 1;
      bitCount--;
      const count = t.counts[len]!;
      if (code - count < first) {
        return t.symbols[index + (code - first)]!;
      }
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new XLSXFormatError("Invalid Huffman code in DEFLATE stream");
  }

  const initCap = expectedSize && expectedSize > 0 && expectedSize < 8 * 1024 * 1024 ? expectedSize : 1024;
  let out = new Uint8Array(Math.min(initCap, maxBytes));
  let outLen = 0;

  function ensureOut(add: number): void {
    const need = outLen + add;
    if (expectedSize !== undefined && expectedSize < maxBytes && need > expectedSize) {
      throw new XLSXFormatError(`Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`);
    }
    if (need > maxBytes) {
      throw new XLSXLimitError(`Decompressed entry exceeds maxEntryUncompressedBytes (${maxBytes})`);
    }
    if (expectedSize !== undefined && need > expectedSize) {
      throw new XLSXFormatError(`Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`);
    }
    if (need > graceBytes && src.length > 0 && need / src.length > maxRatio) {
      throw new XLSXLimitError(`Decompression ratio exceeds maxCompressionRatio (${maxRatio})`);
    }
    if (need > out.length) {
      let nextCap = out.length === 0 ? 1024 : out.length * 2;
      while (nextCap < need) {nextCap *= 2;}
      const grown = new Uint8Array(Math.min(nextCap, maxBytes));
      grown.set(out.subarray(0, outLen));
      out = grown;
    }
  }

  let bfinal: number;
  do {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > src.length) {
        throw new XLSXFormatError("Truncated stored DEFLATE block");
      }
      const len = src[bytePos]! | (src[bytePos + 1]! << 8);
      const nlen = src[bytePos + 2]! | (src[bytePos + 3]! << 8);
      bytePos += 4;
      if ((len ^ 0xff_ff) !== nlen || bytePos + len > src.length) {
        throw new XLSXFormatError("Invalid stored DEFLATE block length");
      }
      ensureOut(len);
      out.set(src.subarray(bytePos, bytePos + len), outLen);
      outLen += len;
      bytePos += len;
      continue;
    }

    if (btype === 3) {
      throw new XLSXFormatError("Reserved DEFLATE block type");
    }

    let litTable = FIXED_LIT_TABLE;
    let distTable = FIXED_DIST_TABLE;

    if (btype === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        clLens[CL_ORDER[i]!] = readBits(3);
      }
      const clTable = buildHuff(clLens, 19);
      const total = hlit + hdist;
      const lens = new Uint8Array(total);
      let idx = 0;
      while (idx < total) {
        const sym = decodeSym(clTable);
        if (sym < 16) {
          lens[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) {throw new XLSXFormatError("Invalid repeat code in DEFLATE");}
          const rep = readBits(2) + 3;
          if (idx + rep > total) {throw new XLSXFormatError("DEFLATE repeat code overflows code lengths");}
          const prev = lens[idx - 1]!;
          for (let r = 0; r < rep; r++) {lens[idx++] = prev;}
        } else if (sym === 17) {
          const rep = readBits(3) + 3;
          if (idx + rep > total) {throw new XLSXFormatError("DEFLATE zero-repeat code overflows code lengths");}
          idx += rep;
        } else {
          const rep = readBits(7) + 11;
          if (idx + rep > total) {throw new XLSXFormatError("DEFLATE zero-repeat code overflows code lengths");}
          idx += rep;
        }
      }
      litTable = buildHuff(lens.subarray(0, hlit), hlit);
      distTable = buildHuff(lens.subarray(hlit, total), hdist);
    }

    for (;;) {
      const sym = decodeSym(litTable);
      if (sym < 256) {
        ensureOut(1);
        out[outLen++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const lIdx = sym - 257;
        if (lIdx >= LEN_BASE.length) {throw new XLSXFormatError("Invalid length symbol");}
        const len = LEN_BASE[lIdx]! + readBits(LEN_EXTRA[lIdx]!);
        const dIdx = decodeSym(distTable);
        if (dIdx >= DIST_BASE.length) {throw new XLSXFormatError("Invalid distance symbol");}
        const dist = DIST_BASE[dIdx]! + readBits(DIST_EXTRA[dIdx]!);
        if (dist > outLen) {throw new XLSXFormatError("Invalid back-reference distance");}
        ensureOut(len);
        for (let i = 0; i < len; i++) {
          out[outLen] = out[outLen - dist]!;
          outLen++;
        }
      }
    }
  } while (bfinal === 0);

  return outLen === out.length ? out : out.subarray(0, outLen);
}

/** Pure-TS raw DEFLATE stored-block encoder fallback for sync browser/workerd calls. */
export function deflateRawStoredPureTS(src: Uint8Array): Uint8Array {
  if (src.length === 0) {
    return new Uint8Array([0x01, 0x00, 0x00, 0xff, 0xff]);
  }
  const blockCount = Math.ceil(src.length / 65_535);
  const out = new Uint8Array(src.length + blockCount * 5);
  let srcOff = 0;
  let dstOff = 0;
  while (srcOff < src.length) {
    const chunkLen = Math.min(65_535, src.length - srcOff);
    const isFinal = srcOff + chunkLen >= src.length ? 1 : 0;
    const nlen = chunkLen ^ 0xff_ff;
    out[dstOff++] = isFinal;
    out[dstOff++] = chunkLen & 0xff;
    out[dstOff++] = (chunkLen >>> 8) & 0xff;
    out[dstOff++] = nlen & 0xff;
    out[dstOff++] = (nlen >>> 8) & 0xff;
    out.set(src.subarray(srcOff, srcOff + chunkLen), dstOff);
    dstOff += chunkLen;
    srcOff += chunkLen;
  }
  return out;
}
