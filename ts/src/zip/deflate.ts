import { XLSXFormatError, XLSXLimitError } from "../errors";
import { crc32 } from "./crc32";
import { deflateRawStoredPureTS, inflateRawPureTS } from "./inflate-fallback";

interface NodeZlib {
  inflateRawSync: (buf: Uint8Array, options?: { maxOutputLength?: number }) => Uint8Array;
  deflateRawSync: (
    buf: Uint8Array,
    options?: { level?: number; finishFlush?: number },
  ) => Uint8Array;
  deflateRaw?: (
    buf: Uint8Array,
    options: { level?: number; finishFlush?: number },
    cb: (err: Error | null, res: Uint8Array) => void,
  ) => void;
  constants?: {
    Z_SYNC_FLUSH: number;
    Z_FINISH: number;
  };
  createInflateRaw: (options?: {
    chunkSize?: number;
    maxOutputLength?: number;
  }) => NodeInflateStream;
  createDeflateRaw: (options?: {
    chunkSize?: number;
    level?: number;
  }) => NodeDeflateStream;
}

export interface NodeInflateStream {
  write: (chunk: Uint8Array, cb?: (err?: Error | null) => void) => boolean;
  end: (cb?: () => void) => void;
  pause: () => void;
  resume: () => void;
  close?: () => void;
  destroy: (err?: Error) => void;
  on: (event: string, listener: (...args: Array<never>) => void) => this;
  once: (event: string, listener: (...args: Array<never>) => void) => this;
}

export interface NodeDeflateStream {
  write: (chunk: Uint8Array) => boolean;
  end: () => void;
  flush: (kind?: number, cb?: () => void) => void;
  on: (event: string, listener: (...args: Array<never>) => void) => this;
  once: (event: string, listener: (...args: Array<never>) => void) => this;
  read?: () => Uint8Array | null;
}

let cachedZlib: NodeZlib | null | undefined;

export function getNodeZlib(): NodeZlib | null {
  if (cachedZlib !== undefined) {return cachedZlib;}
  try {
    const proc = globalThis.process as {
      getBuiltinModule?: (id: string) => unknown;
    } | undefined;
    const mod = proc?.getBuiltinModule?.("node:zlib") as NodeZlib | undefined;
    if (mod && typeof mod.inflateRawSync === "function" && typeof mod.createInflateRaw === "function") {
      cachedZlib = mod;
      return cachedZlib;
    }
  } catch {
    // Not in Node/Bun or getBuiltinModule unavailable
  }
  cachedZlib = null;
  return null;
}

export function inflateRawBoundedSync(
  compressed: Uint8Array,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  expectedSize?: number,
): Uint8Array {
  const zlib = getNodeZlib();
  if (zlib) {
    const useExpectedCap = expectedSize !== undefined && expectedSize < maxBytes;
    const cap = useExpectedCap ? Math.max(1, expectedSize) : Math.max(1, maxBytes);
    try {
      const out = zlib.inflateRawSync(compressed, { maxOutputLength: cap });
      if (out.length > maxBytes) {
        throw new XLSXLimitError(
          `Decompressed entry exceeds maxEntryUncompressedBytes (${maxBytes})`,
        );
      }
      if (expectedSize !== undefined && out.length > expectedSize) {
        throw new XLSXFormatError(
          `Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`,
        );
      }
      if (
        out.length > graceBytes &&
        compressed.length > 0 &&
        out.length / compressed.length > maxRatio
      ) {
        throw new XLSXLimitError(
          `Decompression ratio exceeds maxCompressionRatio (${maxRatio})`,
        );
      }
      return out;
    } catch (error) {
      if (error instanceof XLSXLimitError || error instanceof XLSXFormatError) {throw error;}
      const code = (error as { code?: string })?.code;
      const msg = error instanceof Error ? error.message : String(error);
      if (code === "ERR_BUFFER_TOO_LARGE" || msg.includes("maxOutputLength")) {
        if (useExpectedCap) {
          throw new XLSXFormatError(
            `Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`,
          );
        }
        throw new XLSXLimitError(
          `Decompressed entry exceeds maxEntryUncompressedBytes (${maxBytes})`,
        );
      }
      throw new XLSXFormatError(`Invalid DEFLATE stream: ${msg}`);
    }
  }
  return inflateRawPureTS(compressed, maxBytes, maxRatio, graceBytes, expectedSize);
}

export function deflateRawBoundedSync(data: Uint8Array, level = 1): Uint8Array {
  if (level === 0) {
    return deflateRawStoredPureTS(data);
  }
  const zlib = getNodeZlib();
  if (zlib) {
    return zlib.deflateRawSync(data, { level });
  }
  return deflateRawStoredPureTS(data);
}

/** Synchronously compress a raw DEFLATE block ending with `Z_SYNC_FLUSH` (or `Z_FINISH` for the final block). */
export function deflateRawBlockSync(
  data: Uint8Array,
  level: number,
  isFinal: boolean,
): Uint8Array | null {
  const zlib = getNodeZlib();
  if (!zlib || !zlib.constants) {return null;}
  const finishFlush = isFinal ? zlib.constants.Z_FINISH : zlib.constants.Z_SYNC_FLUSH;
  return zlib.deflateRawSync(data, { level, finishFlush });
}

export interface DeflateBlockResult {
  compData: Uint8Array;
  uncompSize: number;
  crc: number;
}

/** Asynchronously compress a raw DEFLATE block on Node/Bun's native libuv C++ threadpool (zero JS Worker isolates). */
export function deflateRawBlockAsync(
  data: Uint8Array,
  level: number,
  isFinal: boolean,
): Promise<DeflateBlockResult> {
  const zlib = getNodeZlib();
  const crc = crc32(data);
  const uncompSize = data.length;
  if (level === 0 || !zlib || !zlib.deflateRaw || !zlib.constants) {
    return Promise.resolve({
      compData: level === 0 ? data : deflateRawBoundedSync(data, level),
      uncompSize,
      crc,
    });
  }
  const finishFlush = isFinal ? zlib.constants.Z_FINISH : zlib.constants.Z_SYNC_FLUSH;
  const deflateFn = zlib.deflateRaw;
  return new Promise<DeflateBlockResult>((resolve, reject) => {
    deflateFn(data, { level, finishFlush }, (err, res) => {
      if (err) {
        reject(err);
      } else {
        resolve({ compData: res, uncompSize, crc });
      }
    });
  });
}

export async function inflateRawStreamFromReader(
  readCompChunk: (maxBytes: number) => Uint8Array | null | Promise<Uint8Array | null>,
  compressedTotalSize: number,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  onChunk: (chunk: Uint8Array) => boolean | Promise<boolean | void> | void,
  expectedSize?: number,
): Promise<void> {
  const zlib = getNodeZlib();
  let totalOut = 0;
  const checkBudget = (chunkLen: number): void => {
    totalOut += chunkLen;
    if (expectedSize !== undefined && expectedSize < maxBytes && totalOut > expectedSize) {
      throw new XLSXFormatError(
        `Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`,
      );
    }
    if (totalOut > maxBytes) {
      throw new XLSXLimitError(
        `Decompressed entry exceeds maxEntryUncompressedBytes (${maxBytes})`,
      );
    }
    if (expectedSize !== undefined && totalOut > expectedSize) {
      throw new XLSXFormatError(
        `Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`,
      );
    }
    if (
      totalOut > graceBytes &&
      compressedTotalSize > 0 &&
      totalOut / compressedTotalSize > maxRatio
    ) {
      throw new XLSXLimitError(
        `Decompression ratio exceeds maxCompressionRatio (${maxRatio})`,
      );
    }
  };

  const SLICE = 256 * 1024;

  if (zlib) {
    await new Promise<void>((resolve, reject) => {
      const inflater = zlib.createInflateRaw({
        chunkSize: 256 * 1024,
        maxOutputLength: maxBytes,
      });
      let stopped = false;
      let paused = false;
      let draining = false;
      let streamEnded = false;
      let waitingPump = false;
      let pumpScheduled = false;
      let ended = false;
      const pending: Array<Uint8Array> = [];

      const drainPending = async (): Promise<void> => {
        if (draining) {return;}
        draining = true;
        try {
          while (pending.length > 0 && !stopped) {
            const chunk = pending.shift()!;
            checkBudget(chunk.length);
            const cont = await onChunk(chunk);
            if (cont === false) {
              stopped = true;
              inflater.destroy();
              resolve();
              return;
            }
          }
          if (stopped) {return;}
          if (streamEnded) {
            resolve();
            return;
          }
          paused = false;
          inflater.resume();
          if (waitingPump) {
            waitingPump = false;
            void pump();
          }
        } catch (error) {
          if (!stopped) {
            stopped = true;
            inflater.destroy();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        } finally {
          draining = false;
        }
      };

      inflater.on("data", (chunk: Uint8Array) => {
        if (stopped) {return;}
        paused = true;
        inflater.pause();
        pending.push(chunk);
        void drainPending();
      });
      inflater.on("error", (err: Error) => {
        if (stopped) {return;}
        stopped = true;
        const code = (err as { code?: string })?.code;
        const msg = err.message || String(err);
        if (code === "ERR_BUFFER_TOO_LARGE" || msg.includes("maxOutputLength")) {
          reject(new XLSXLimitError(`Decompressed entry exceeds maxEntryUncompressedBytes (${maxBytes})`));
        } else {
          reject(new XLSXFormatError(`Invalid DEFLATE stream: ${msg}`));
        }
      });
      inflater.on("end", () => {
        streamEnded = true;
        if (!draining && pending.length === 0 && !stopped) {
          resolve();
        } else {
          void drainPending();
        }
      });

      const pump = async (): Promise<void> => {
        if (stopped || pumpScheduled) {return;}
        if (paused) {
          waitingPump = true;
          return;
        }
        pumpScheduled = true;
        try {
          const slice = await readCompChunk(SLICE);
          if (stopped) {
            pumpScheduled = false;
            return;
          }
          if (!slice || slice.length === 0) {
            pumpScheduled = false;
            if (!ended) {
              ended = true;
              inflater.end();
            }
            return;
          }
          inflater.write(slice, () => {
            pumpScheduled = false;
            if (stopped) {return;}
            if (paused) {
              waitingPump = true;
              return;
            }
            void pump();
          });
        } catch (error) {
          pumpScheduled = false;
          if (!stopped) {
            stopped = true;
            inflater.destroy();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
      };
      void pump();
    });
    return;
  }

  // Web Streams fallback (Chrome / Workerd)
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const writePromise = (async () => {
      for (;;) {
        const slice = await readCompChunk(SLICE);
        if (!slice || slice.length === 0) {break;}
        await writer.write(slice as BufferSource);
      }
      await writer.close();
    })().catch(() => {});

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {break;}
        if (value && value.length > 0) {
          checkBudget(value.length);
          const cont = await onChunk(value);
          if (cont === false) {
            await reader.cancel();
            break;
          }
        }
      }
    } catch (error) {
      if (error instanceof XLSXLimitError || error instanceof XLSXFormatError) {throw error;}
      throw new XLSXFormatError(`Invalid DEFLATE stream: ${error instanceof Error ? error.message : String(error)}`);
    }
    await writePromise;
    return;
  }

  const parts: Array<Uint8Array> = [];
  let totalComp = 0;
  for (;;) {
    const slice = await readCompChunk(SLICE);
    if (!slice || slice.length === 0) {break;}
    parts.push(slice);
    totalComp += slice.length;
  }
  const merged = new Uint8Array(totalComp);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.length;
  }
  for (const chunk of inflateRawPureTSChunks(merged, maxBytes, maxRatio, graceBytes, expectedSize)) {
    const cont = await onChunk(chunk);
    if (cont === false) {break;}
  }
}

export async function inflateRawStreamChunks(
  compressed: Uint8Array,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  onChunk: (chunk: Uint8Array) => boolean | Promise<boolean | void> | void,
  expectedSize?: number,
): Promise<void> {
  let off = 0;
  await inflateRawStreamFromReader(
    (max) => {
      if (off >= compressed.length) {return null;}
      const end = Math.min(off + max, compressed.length);
      const slice = compressed.subarray(off, end);
      off = end;
      return slice;
    },
    compressed.length,
    maxBytes,
    maxRatio,
    graceBytes,
    onChunk,
    expectedSize,
  );
}

/**
 * Synchronous streaming chunked inflate for Node/Bun (uses synchronous zlib or
 * chunked slices if needed — avoids holding an entire 500MB sheet XML in RAM!).
 *
 * Note: In Node/Bun, `node:zlib` `inflateRawSync` returns the whole buffer,
 * whereas `createInflateRaw` is async. Wait — can we stream-inflate synchronously
 * in JS without keeping the whole buffer? In Node/Bun, `zlib` streams are libuv/C++
 * callbacks or Pure-TS streaming inflate! Wait: Pure-TS streaming inflate runs
 * synchronously chunk-by-chunk with a 32 KiB window, OR `node:zlib` `inflateRawSync`
 * when compressed entry is small (< 2 MB). Let's check!
 */
export function inflateRawSyncStream(
  compressed: Uint8Array,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  expectedSize: number,
  onChunk: (chunk: Uint8Array) => boolean | void,
): void {
  const zlib = getNodeZlib();
  // Use native C++ node:zlib inflateRawSync up to 32 MiB compressed / 128 MiB uncompressed;
  // beyond that, fall back to the constant-memory (~320 KiB) RFC 1951 streaming inflater.
  if (zlib && compressed.length < 32 * 1024 * 1024 && expectedSize < 128 * 1024 * 1024) {
    const out = inflateRawBoundedSync(compressed, maxBytes, maxRatio, graceBytes, expectedSize);
    onChunk(out);
    return;
  }
  inflateRawPureTSStreaming(compressed, maxBytes, maxRatio, graceBytes, onChunk, expectedSize);
}

// Streaming 256 KB chunk RFC 1951 inflater (constant ~320 KB memory even for 1 GB XML!)
const FIXED_LIT_LEN_S = new Uint8Array(288);
const FIXED_DIST_LEN_S = new Uint8Array(32);
(() => {
  FIXED_LIT_LEN_S.fill(8, 0, 144);
  FIXED_LIT_LEN_S.fill(9, 144, 256);
  FIXED_LIT_LEN_S.fill(7, 256, 280);
  FIXED_LIT_LEN_S.fill(8, 280, 288);
  FIXED_DIST_LEN_S.fill(5);
})();

const CL_ORDER_S = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);
const LEN_BASE_S = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]);
const LEN_EXTRA_S = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE_S = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12_289, 16_385, 24_577,
]);
const DIST_EXTRA_S = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

interface FastHuffTable {
  lut: Int32Array;
  bits: number;
}

// Fast 15-bit flat Huffman lookup table: entry = (len << 16) | symbol
function buildFastHuff(lengths: Uint8Array, numSyms: number): FastHuffTable {
  let maxBits = 0;
  const counts = new Uint16Array(16);
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i]!;
    if (l > 0) {
      counts[l]!++;
      if (l > maxBits) {maxBits = l;}
    }
  }
  if (maxBits === 0) {return { lut: new Int32Array(2).fill(-1), bits: 1 };}
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + counts[b - 1]!) << 1;
    nextCode[b] = code;
  }
  const lutSize = 1 << maxBits;
  const lut = new Int32Array(lutSize);
  lut.fill(-1);
  for (let sym = 0; sym < numSyms; sym++) {
    const len = lengths[sym]!;
    if (len === 0) {continue;}
    const c = nextCode[len]!;
    nextCode[len] = c + 1;
    // Reverse `len` bits of `c`
    let rev = 0;
    for (let k = 0; k < len; k++) {
      rev = (rev << 1) | ((c >>> k) & 1);
    }
    const val = (len << 16) | sym;
    const step = 1 << len;
    for (let idx = rev; idx < lutSize; idx += step) {
      lut[idx] = val;
    }
  }
  return { lut, bits: maxBits };
}

const FAST_FIXED_LIT = buildFastHuff(FIXED_LIT_LEN_S, 288);
const FAST_FIXED_DIST = buildFastHuff(FIXED_DIST_LEN_S, 32);

export function* inflateRawPureTSChunks(
  src: Uint8Array,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  expectedSize?: number,
): Generator<Uint8Array, void, undefined> {
  const WIN = 32_768;
  const OUT_CHUNK = 256 * 1024;
  // Buffer holds 32KB history window + 256KB emit region
  const buf = new Uint8Array(WIN + OUT_CHUNK + 512);
  let bufPos = 0;
  let totalOut = 0;
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  function fillBits(need: number): void {
    while (bitCount < need) {
      if (bytePos >= src.length) {
        throw new XLSXFormatError("Truncated DEFLATE stream");
      }
      bitBuf |= src[bytePos++]! << bitCount;
      bitCount += 8;
    }
  }

  function readBits(n: number): number {
    if (n === 0) {return 0;}
    fillBits(n);
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return v;
  }

  function decodeFast(t: { lut: Int32Array; bits: number }): number {
    while (bitCount < t.bits && bytePos < src.length) {
      bitBuf |= src[bytePos++]! << bitCount;
      bitCount += 8;
    }
    const entry = t.lut[bitBuf & ((1 << t.bits) - 1)]!;
    if (entry < 0) {throw new XLSXFormatError("Invalid Huffman code in DEFLATE stream");}
    const len = entry >>> 16;
    if (len > bitCount) {throw new XLSXFormatError("Truncated DEFLATE stream");}
    bitBuf >>>= len;
    bitCount -= len;
    return entry & 0xff_ff;
  }

  function checkLimits(nextTotal: number): void {
    if (expectedSize !== undefined && expectedSize < maxBytes && nextTotal > expectedSize) {
      throw new XLSXFormatError(
        `Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`,
      );
    }
    if (nextTotal > maxBytes) {
      throw new XLSXLimitError(`Decompressed entry exceeds maxEntryUncompressedBytes (${maxBytes})`);
    }
    if (expectedSize !== undefined && nextTotal > expectedSize) {
      throw new XLSXFormatError(
        `Uncompressed size mismatch: DEFLATE stream exceeds declared size (${expectedSize})`,
      );
    }
    if (nextTotal > graceBytes && src.length > 0 && nextTotal / src.length > maxRatio) {
      throw new XLSXLimitError(`Decompression ratio exceeds maxCompressionRatio (${maxRatio})`);
    }
  }

  let emittedPos = 0;
  function flushSlice(): Uint8Array {
    const out = buf.slice(emittedPos, bufPos);
    if (bufPos > WIN) {
      buf.copyWithin(0, bufPos - WIN, bufPos);
      bufPos = WIN;
    }
    emittedPos = bufPos;
    return out;
  }

  let bfinal: number;
  do {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > src.length) {throw new XLSXFormatError("Truncated stored DEFLATE block");}
      const len = src[bytePos]! | (src[bytePos + 1]! << 8);
      const nlen = src[bytePos + 2]! | (src[bytePos + 3]! << 8);
      bytePos += 4;
      if ((len ^ 0xff_ff) !== nlen || bytePos + len > src.length) {
        throw new XLSXFormatError("Invalid stored DEFLATE block length");
      }
      let rem = len;
      while (rem > 0) {
        const avail = OUT_CHUNK - (bufPos - emittedPos);
        if (avail <= 0) {
          yield flushSlice();
          continue;
        }
        const take = Math.min(rem, avail);
        checkLimits(totalOut + take);
        buf.set(src.subarray(bytePos, bytePos + take), bufPos);
        bytePos += take;
        bufPos += take;
        totalOut += take;
        rem -= take;
        if (bufPos - emittedPos >= OUT_CHUNK) {
          yield flushSlice();
        }
      }
      continue;
    }
    if (btype === 3) {throw new XLSXFormatError("Reserved DEFLATE block type");}

    let litTable = FAST_FIXED_LIT;
    let distTable = FAST_FIXED_DIST;

    if (btype === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        clLens[CL_ORDER_S[i]!] = readBits(3);
      }
      const clTable = buildFastHuff(clLens, 19);
      const total = hlit + hdist;
      const lens = new Uint8Array(total);
      let idx = 0;
      while (idx < total) {
        const sym = decodeFast(clTable);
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
      litTable = buildFastHuff(lens.subarray(0, hlit), hlit);
      distTable = buildFastHuff(lens.subarray(hlit, total), hdist);
    }

    for (;;) {
      const sym = decodeFast(litTable);
      if (sym < 256) {
        checkLimits(totalOut + 1);
        buf[bufPos++] = sym;
        totalOut++;
        if (bufPos - emittedPos >= OUT_CHUNK) {
          yield flushSlice();
        }
      } else if (sym === 256) {
        break;
      } else {
        const lIdx = sym - 257;
        if (lIdx >= LEN_BASE_S.length) {throw new XLSXFormatError("Invalid length symbol");}
        const len = LEN_BASE_S[lIdx]! + readBits(LEN_EXTRA_S[lIdx]!);
        const dIdx = decodeFast(distTable);
        if (dIdx >= DIST_BASE_S.length) {throw new XLSXFormatError("Invalid distance symbol");}
        const dist = DIST_BASE_S[dIdx]! + readBits(DIST_EXTRA_S[dIdx]!);
        if (dist > totalOut || dist > bufPos) {
          throw new XLSXFormatError("Invalid back-reference distance");
        }
        checkLimits(totalOut + len);
        totalOut += len;
        let srcOff = bufPos - dist;
        for (let i = 0; i < len; i++) {
          buf[bufPos++] = buf[srcOff++]!;
        }
        if (bufPos - emittedPos >= OUT_CHUNK) {
          yield flushSlice();
        }
      }
    }
  } while (bfinal === 0);

  if (bufPos > emittedPos) {
    yield flushSlice();
  }
}

export function inflateRawPureTSStreaming(
  src: Uint8Array,
  maxBytes: number,
  maxRatio: number,
  graceBytes: number,
  onChunk: (chunk: Uint8Array) => boolean | void,
  expectedSize?: number,
): void {
  for (const chunk of inflateRawPureTSChunks(src, maxBytes, maxRatio, graceBytes, expectedSize)) {
    if (onChunk(chunk) === false) {break;}
  }
}
