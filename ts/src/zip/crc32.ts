// Native hardware CRC32 (via node:zlib.crc32 in Node/Bun) with slice-by-8 fallback
// for Browser/Workerd, plus GF(2) crc32Combine for parallel multi-block DEFLATE.
interface ZlibWithCrc32 {
  crc32?: (data: Uint8Array, value?: number) => number;
}

let cachedNativeCrc32: ((data: Uint8Array, value?: number) => number) | null | undefined;

function getNativeCrc32(): ((data: Uint8Array, value?: number) => number) | null {
  if (cachedNativeCrc32 !== undefined) {return cachedNativeCrc32;}
  try {
    const proc = globalThis.process as { getBuiltinModule?: (id: string) => unknown } | undefined;
    const mod = proc?.getBuiltinModule?.("node:zlib") as ZlibWithCrc32 | undefined;
    if (mod && typeof mod.crc32 === "function") {
      cachedNativeCrc32 = mod.crc32;
      return cachedNativeCrc32;
    }
  } catch {
    // Browser/Workerd environment without node:zlib
  }
  cachedNativeCrc32 = null;
  return null;
}

// Slice-by-8 CRC32 lookup tables (IEEE 802.3 polynomial 0xEDB88320).
const TABLES = new Uint32Array(8 * 256);

(() => {
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    }
    TABLES[i] = c >>> 0;
  }
  for (let t = 1; t < 8; t++) {
    const prevBase = (t - 1) * 256;
    const currBase = t * 256;
    for (let i = 0; i < 256; i++) {
      const prev = TABLES[prevBase + i]!;
      TABLES[currBase + i] = (TABLES[prev & 0xff]! ^ (prev >>> 8)) >>> 0;
    }
  }
})();

function crc32UpdateJS(crc: number, data: Uint8Array, start: number, end: number): number {
  let c = (crc ^ 0xff_ff_ff_ff) >>> 0;
  let i = start;

  while (i + 8 <= end) {
    c ^=
      (data[i]! |
        (data[i + 1]! << 8) |
        (data[i + 2]! << 16) |
        (data[i + 3]! << 24)) >>>
      0;
    const d1 =
      (data[i + 4]! |
        (data[i + 5]! << 8) |
        (data[i + 6]! << 16) |
        (data[i + 7]! << 24)) >>>
      0;

    c =
      (TABLES[7 * 256 + (c & 0xff)]! ^
        TABLES[6 * 256 + ((c >>> 8) & 0xff)]! ^
        TABLES[5 * 256 + ((c >>> 16) & 0xff)]! ^
        TABLES[4 * 256 + (c >>> 24)]! ^
        TABLES[3 * 256 + (d1 & 0xff)]! ^
        TABLES[2 * 256 + ((d1 >>> 8) & 0xff)]! ^
        TABLES[1 * 256 + ((d1 >>> 16) & 0xff)]! ^
        TABLES[d1 >>> 24]!) >>>
      0;
    i += 8;
  }

  while (i < end) {
    c = (TABLES[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
    i++;
  }

  return (c ^ 0xff_ff_ff_ff) >>> 0;
}

export function crc32Update(crc: number, data: Uint8Array, start = 0, end = data.length): number {
  if (start >= end) {return crc >>> 0;}
  const native = getNativeCrc32();
  if (native !== null) {
    const view = start === 0 && end === data.length ? data : data.subarray(start, end);
    return native(view, crc >>> 0) >>> 0;
  }
  return crc32UpdateJS(crc, data, start, end);
}

export function crc32(data: Uint8Array): number {
  if (data.length === 0) {return 0;}
  const native = getNativeCrc32();
  if (native !== null) {
    return native(data) >>> 0;
  }
  return crc32UpdateJS(0, data, 0, data.length);
}

function gf2MatrixTimes(mat: Uint32Array, vec: number): number {
  let sum = 0;
  let v = vec >>> 0;
  let idx = 0;
  while (v !== 0) {
    if ((v & 1) !== 0) {sum ^= mat[idx]!;}
    v >>>= 1;
    idx++;
  }
  return sum >>> 0;
}

function gf2MatrixSquare(square: Uint32Array, mat: Uint32Array): void {
  for (let n = 0; n < 32; n++) {
    square[n] = gf2MatrixTimes(mat, mat[n]!);
  }
}

/** Combine two CRC32 checksums in O(log(len2)) time (zlib crc32_combine). */
export function crc32Combine(crc1: number, crc2: number, len2: number): number {
  if (len2 <= 0) {return crc1 >>> 0;}
  const odd = new Uint32Array(32);
  const even = new Uint32Array(32);

  odd[0] = 0xed_b8_83_20;
  let row = 1;
  for (let n = 1; n < 32; n++) {
    odd[n] = row >>> 0;
    row <<= 1;
  }
  gf2MatrixSquare(even, odd);
  gf2MatrixSquare(odd, even);

  let c1 = crc1 >>> 0;
  let rem = len2;
  do {
    gf2MatrixSquare(even, odd);
    if ((rem & 1) !== 0) {c1 = gf2MatrixTimes(even, c1);}
    rem = Math.floor(rem / 2);
    if (rem === 0) {break;}
    gf2MatrixSquare(odd, even);
    if ((rem & 1) !== 0) {c1 = gf2MatrixTimes(odd, c1);}
    rem = Math.floor(rem / 2);
  } while (rem !== 0);

  return (c1 ^ (crc2 >>> 0)) >>> 0;
}
