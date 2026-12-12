import { crc32, crc32Combine, crc32Update } from "./crc32";
import { deflateRawBoundedSync, getNodeZlib } from './deflate';
import type { NodeDeflateStream } from './deflate';

const SIG_LOCAL = 0x04_03_4b_50;
const SIG_DATA_DESC = 0x08_07_4b_50;
const SIG_CD = 0x02_01_4b_50;
const SIG_EOCD = 0x06_05_4b_50;
const SIG_ZIP64_EOCD = 0x06_06_4b_50;
const SIG_ZIP64_LOCATOR = 0x07_06_4b_50;
const U32_MAX = 0xff_ff_ff_ff;
const U16_MAX = 0xff_ff;

const utf8Encoder = new TextEncoder();

interface WrittenEntry {
  nameBytes: Uint8Array;
  method: number;
  crc32: number;
  compSize: number;
  uncompSize: number;
  localHeaderOffset: number;
  flags: number;
  zip64: boolean;
}

function writeU16(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
}

function writeU32(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function writeU64(buf: Uint8Array, off: number, val: number): void {
  const lo = val >>> 0;
  const hi = Math.floor(val / 4_294_967_296) >>> 0;
  writeU32(buf, off, lo);
  writeU32(buf, off + 4, hi);
}

export interface ZipWriterOptions {
  compressionLevel?: number;
  forceZip64?: boolean;
  onChunk?: (chunk: Uint8Array) => void;
}

export class ZipStreamWriter {
  private readonly chunks: Array<Uint8Array> = [];
  private readonly onChunk?: (chunk: Uint8Array) => void;
  private readonly entries: Array<WrittenEntry> = [];
  private readonly compressionLevel: number;
  private readonly forceZip64: boolean;
  private offset = 0;

  // Streaming active entry state
  private activeEntry: {
    nameBytes: Uint8Array;
    localHeaderOffset: number;
    method: number;
    crc: number;
    uncompSize: number;
    compSize: number;
    deflater: NodeDeflateStream | null;
    compChunks: Array<Uint8Array>;
    precompressed: boolean;
  } | null = null;

  constructor(options?: ZipWriterOptions) {
    this.compressionLevel = options?.compressionLevel ?? 1;
    this.forceZip64 = options?.forceZip64 ?? false;
    this.onChunk = options?.onChunk;
  }

  private emit(chunk: Uint8Array): void {
    if (chunk.length === 0) {return;}
    this.offset += chunk.length;
    if (this.onChunk) {
      this.onChunk(chunk);
    } else {
      this.chunks.push(chunk);
    }
  }

  /** Write a complete entry whose bytes are already in memory. */
  writeEntry(name: string, data: Uint8Array): void {
    if (this.activeEntry) {
      throw new Error("Cannot writeEntry while a streaming entry is open");
    }
    const uncompSize = data.length;
    const method = this.compressionLevel === 0 ? 0 : 8;
    const compData = method === 0 ? data : deflateRawBoundedSync(data, this.compressionLevel);
    const crc = crc32(data);
    this.writePrecompressedEntry(name, compData, uncompSize, crc, method);
  }

  /** Write a complete entry whose compressed payload and CRC32 are already computed. */
  writePrecompressedEntry(
    name: string,
    compData: Uint8Array,
    uncompSize: number,
    crc: number,
    method: number,
  ): void {
    if (this.activeEntry) {
      throw new Error("Cannot writeEntry while a streaming entry is open");
    }
    const nameBytes = utf8Encoder.encode(name);
    const compSize = compData.length;

    const needsZip64 =
      this.forceZip64 ||
      uncompSize >= U32_MAX ||
      compSize >= U32_MAX ||
      this.offset >= U32_MAX;

    const extraLen = needsZip64 ? 20 : 0;
    const lfh = new Uint8Array(30 + nameBytes.length + extraLen);
    writeU32(lfh, 0, SIG_LOCAL);
    writeU16(lfh, 4, needsZip64 ? 45 : 20);
    writeU16(lfh, 6, 0x08_00); // UTF-8 filename flag
    writeU16(lfh, 8, method);
    writeU16(lfh, 10, 0); // mod time
    writeU16(lfh, 12, 0x54_21); // mod date (2022-01-01)
    writeU32(lfh, 14, crc);
    writeU32(lfh, 18, needsZip64 ? U32_MAX : compSize);
    writeU32(lfh, 22, needsZip64 ? U32_MAX : uncompSize);
    writeU16(lfh, 26, nameBytes.length);
    writeU16(lfh, 28, extraLen);
    lfh.set(nameBytes, 30);

    if (needsZip64) {
      const eOff = 30 + nameBytes.length;
      writeU16(lfh, eOff, 0x00_01);
      writeU16(lfh, eOff + 2, 16);
      writeU64(lfh, eOff + 4, uncompSize);
      writeU64(lfh, eOff + 12, compSize);
    }

    const localHeaderOffset = this.offset;
    this.emit(lfh);
    this.emit(compData);

    this.entries.push({
      nameBytes,
      method,
      crc32: crc,
      compSize,
      uncompSize,
      localHeaderOffset,
      flags: 0x08_00,
      zip64: needsZip64,
    });
  }

  /** Write a complete precompressed entry from multiple compressed chunks without concatenating them first. */
  writePrecompressedChunksEntry(
    name: string,
    compChunks: ReadonlyArray<Uint8Array>,
    compSize: number,
    uncompSize: number,
    crc: number,
    method: number,
  ): void {
    if (this.activeEntry) {
      throw new Error("Cannot writeEntry while a streaming entry is open");
    }
    const nameBytes = utf8Encoder.encode(name);
    const needsZip64 =
      this.forceZip64 ||
      uncompSize >= U32_MAX ||
      compSize >= U32_MAX ||
      this.offset >= U32_MAX;

    const extraLen = needsZip64 ? 20 : 0;
    const lfh = new Uint8Array(30 + nameBytes.length + extraLen);
    writeU32(lfh, 0, SIG_LOCAL);
    writeU16(lfh, 4, needsZip64 ? 45 : 20);
    writeU16(lfh, 6, 0x08_00);
    writeU16(lfh, 8, method);
    writeU16(lfh, 10, 0);
    writeU16(lfh, 12, 0x54_21);
    writeU32(lfh, 14, crc);
    writeU32(lfh, 18, needsZip64 ? U32_MAX : compSize);
    writeU32(lfh, 22, needsZip64 ? U32_MAX : uncompSize);
    writeU16(lfh, 26, nameBytes.length);
    writeU16(lfh, 28, extraLen);
    lfh.set(nameBytes, 30);

    if (needsZip64) {
      const eOff = 30 + nameBytes.length;
      writeU16(lfh, eOff, 0x00_01);
      writeU16(lfh, eOff + 2, 16);
      writeU64(lfh, eOff + 4, uncompSize);
      writeU64(lfh, eOff + 12, compSize);
    }

    const localHeaderOffset = this.offset;
    this.emit(lfh);
    for (let i = 0; i < compChunks.length; i++) {
      this.emit(compChunks[i]!);
    }

    this.entries.push({
      nameBytes,
      method,
      crc32: crc,
      compSize,
      uncompSize,
      localHeaderOffset,
      flags: 0x08_00,
      zip64: needsZip64,
    });
  }

  /** Begin a streaming entry using GP bit 3 (Data Descriptor). */
  async beginStreamEntry(name: string, opts?: { precompressed?: boolean }): Promise<void> {
    if (this.activeEntry) {
      throw new Error("A streaming entry is already open");
    }
    const nameBytes = utf8Encoder.encode(name);
    const method = this.compressionLevel === 0 ? 0 : 8;
    const precompressed = Boolean(opts?.precompressed);
    const localHeaderOffset = this.offset;

    const lfh = new Uint8Array(30 + nameBytes.length);
    writeU32(lfh, 0, SIG_LOCAL);
    writeU16(lfh, 4, this.forceZip64 ? 45 : 20);
    writeU16(lfh, 6, 0x08_08); // UTF-8 + bit 3 (data descriptor)
    writeU16(lfh, 8, method);
    writeU16(lfh, 10, 0);
    writeU16(lfh, 12, 0x54_21);
    writeU32(lfh, 14, 0);
    writeU32(lfh, 18, 0);
    writeU32(lfh, 22, 0);
    writeU16(lfh, 26, nameBytes.length);
    writeU16(lfh, 28, 0);
    lfh.set(nameBytes, 30);
    this.emit(lfh);

    const zlib = !precompressed && method === 8 ? getNodeZlib() : null;
    const compChunks: Array<Uint8Array> = [];
    let deflater: NodeDeflateStream | null = null;
    if (zlib && method === 8) {
      deflater = zlib.createDeflateRaw({
        chunkSize: 64 * 1024,
        level: this.compressionLevel,
      });
      deflater.on("data", (c: Uint8Array) => {
        if (this.activeEntry) {
          this.activeEntry.compSize += c.length;
        }
        this.emit(c);
      });
    }

    this.activeEntry = {
      nameBytes,
      localHeaderOffset,
      method,
      crc: 0,
      uncompSize: 0,
      compSize: 0,
      deflater,
      compChunks,
      precompressed,
    };
  }

  /** Write a precompressed raw DEFLATE block + CRC32 to an open precompressed streaming entry. */
  writePrecompressedStreamChunk(compChunk: Uint8Array, uncompSize: number, chunkCrc: number): void {
    const active = this.activeEntry;
    if (!active || !active.precompressed) {
      throw new Error("No precompressed streaming entry open");
    }
    if (uncompSize > 0) {
      active.crc =
        active.uncompSize === 0
          ? (chunkCrc >>> 0)
          : crc32Combine(active.crc, chunkCrc, uncompSize);
      active.uncompSize += uncompSize;
    }
    if (compChunk.length > 0) {
      active.compSize += compChunk.length;
      this.emit(compChunk);
    }
  }

  /** Write a chunk to the currently open streaming entry. Returns false if zlib signals backpressure. */
  writeStreamChunk(chunk: Uint8Array): boolean {
    const active = this.activeEntry;
    if (!active) {throw new Error("No streaming entry open");}
    if (chunk.length === 0) {return true;}

    active.uncompSize += chunk.length;
    active.crc = crc32Update(active.crc, chunk);

    if (active.method === 0) {
      active.compSize += chunk.length;
      this.emit(chunk);
      return true;
    }
    if (active.precompressed) {
      // Precompressed blocks already emitted via writePrecompressedStreamChunk
    } else if (active.deflater) {
      return active.deflater.write(chunk);
    }
    // Pure-TS stored/deflate fallback when node:zlib is absent (browser/workerd)
    active.compChunks.push(chunk.slice());
    return true;
  }

  /** Wait for zlib stream backpressure to drain before writing more chunks. */
  drainStream(): Promise<void> {
    const deflater = this.activeEntry?.deflater;
    if (!deflater) {return Promise.resolve();}
    return new Promise<void>((resolve) => {
      deflater.once("drain", () => resolve());
    });
  }

  /** Finish the currently open streaming entry and write its Data Descriptor. */
  async endStreamEntry(): Promise<void> {
    const active = this.activeEntry;
    if (!active) {throw new Error("No streaming entry open");}

    if (active.precompressed) {
      // Precompressed blocks already emitted via writePrecompressedStreamChunk
    } else if (active.deflater) {
      await new Promise<void>((resolve, reject) => {
        active.deflater!.on("end", () => resolve());
        active.deflater!.on("error", (err: Error) => reject(err));
        active.deflater!.end();
      });
    } else if (active.method === 8) {
      // Browser/workerd streaming fallback using CompressionStream("deflate-raw") if available
      if (typeof CompressionStream !== "undefined") {
        const cs = new CompressionStream("deflate-raw");
        const writer = cs.writable.getWriter();
        const reader = cs.readable.getReader();
        const writeDone = (async () => {
          for (const c of active.compChunks) {
            await writer.write(c as BufferSource);
          }
          await writer.close();
        })();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {break;}
          if (value && value.length > 0) {
            active.compSize += value.length;
            this.emit(value);
          }
        }
        await writeDone;
      } else {
        for (const c of active.compChunks) {
          const d = deflateRawBoundedSync(c, 0);
          active.compSize += d.length;
          this.emit(d);
        }
      }
    }

    const useZip64DD =
      this.forceZip64 || active.compSize >= U32_MAX || active.uncompSize >= U32_MAX;

    if (useZip64DD) {
      const dd = new Uint8Array(24);
      writeU32(dd, 0, SIG_DATA_DESC);
      writeU32(dd, 4, active.crc);
      writeU64(dd, 8, active.compSize);
      writeU64(dd, 16, active.uncompSize);
      this.emit(dd);
    } else {
      const dd = new Uint8Array(16);
      writeU32(dd, 0, SIG_DATA_DESC);
      writeU32(dd, 4, active.crc);
      writeU32(dd, 8, active.compSize);
      writeU32(dd, 12, active.uncompSize);
      this.emit(dd);
    }

    const needsZip64CD =
      useZip64DD || active.localHeaderOffset >= U32_MAX || this.forceZip64;

    this.entries.push({
      nameBytes: active.nameBytes,
      method: active.method,
      crc32: active.crc,
      compSize: active.compSize,
      uncompSize: active.uncompSize,
      localHeaderOffset: active.localHeaderOffset,
      flags: 0x08_08,
      zip64: needsZip64CD,
    });
    this.activeEntry = null;
  }

  /** Finalize Central Directory and EOCD (plus ZIP64 EOCD/Locator when required). */
  finish(): Uint8Array {
    if (this.activeEntry) {
      throw new Error("Cannot finish ZIP archive while streaming entry is open");
    }

    const cdStart = this.offset;
    for (const entry of this.entries) {
      const needsUncomp = this.forceZip64 || entry.uncompSize >= U32_MAX;
      const needsComp = this.forceZip64 || entry.compSize >= U32_MAX;
      const needsOff = this.forceZip64 || entry.localHeaderOffset >= U32_MAX;
      const hasZ64 = needsUncomp || needsComp || needsOff;

      const z64PayloadLen =
        (needsUncomp ? 8 : 0) + (needsComp ? 8 : 0) + (needsOff ? 8 : 0);
      const extraLen = hasZ64 ? 4 + z64PayloadLen : 0;

      const cdh = new Uint8Array(46 + entry.nameBytes.length + extraLen);
      writeU32(cdh, 0, SIG_CD);
      writeU16(cdh, 4, hasZ64 ? 45 : 20);
      writeU16(cdh, 6, hasZ64 ? 45 : 20);
      writeU16(cdh, 8, entry.flags);
      writeU16(cdh, 10, entry.method);
      writeU16(cdh, 12, 0);
      writeU16(cdh, 14, 0x54_21);
      writeU32(cdh, 16, entry.crc32);
      writeU32(cdh, 20, needsComp ? U32_MAX : entry.compSize);
      writeU32(cdh, 24, needsUncomp ? U32_MAX : entry.uncompSize);
      writeU16(cdh, 28, entry.nameBytes.length);
      writeU16(cdh, 30, extraLen);
      writeU16(cdh, 32, 0);
      writeU16(cdh, 34, 0);
      writeU16(cdh, 36, 0);
      writeU32(cdh, 38, 0);
      writeU32(cdh, 42, needsOff ? U32_MAX : entry.localHeaderOffset);
      cdh.set(entry.nameBytes, 46);

      if (hasZ64) {
        let eOff = 46 + entry.nameBytes.length;
        writeU16(cdh, eOff, 0x00_01);
        writeU16(cdh, eOff + 2, z64PayloadLen);
        eOff += 4;
        if (needsUncomp) {
          writeU64(cdh, eOff, entry.uncompSize);
          eOff += 8;
        }
        if (needsComp) {
          writeU64(cdh, eOff, entry.compSize);
          eOff += 8;
        }
        if (needsOff) {
          writeU64(cdh, eOff, entry.localHeaderOffset);
        }
      }
      this.emit(cdh);
    }

    const cdSize = this.offset - cdStart;
    const count = this.entries.length;
    const needsZip64Eocd =
      this.forceZip64 || count >= U16_MAX || cdSize >= U32_MAX || cdStart >= U32_MAX;

    if (needsZip64Eocd) {
      const zip64EocdOff = this.offset;
      const z64 = new Uint8Array(56);
      writeU32(z64, 0, SIG_ZIP64_EOCD);
      writeU64(z64, 4, 44);
      writeU16(z64, 12, 45);
      writeU16(z64, 14, 45);
      writeU32(z64, 16, 0);
      writeU32(z64, 20, 0);
      writeU64(z64, 24, count);
      writeU64(z64, 32, count);
      writeU64(z64, 40, cdSize);
      writeU64(z64, 48, cdStart);
      this.emit(z64);

      const loc = new Uint8Array(20);
      writeU32(loc, 0, SIG_ZIP64_LOCATOR);
      writeU32(loc, 4, 0);
      writeU64(loc, 8, zip64EocdOff);
      writeU32(loc, 16, 1);
      this.emit(loc);
    }

    const eocd = new Uint8Array(22);
    writeU32(eocd, 0, SIG_EOCD);
    writeU16(eocd, 4, 0);
    writeU16(eocd, 6, 0);
    writeU16(eocd, 8, needsZip64Eocd ? U16_MAX : count);
    writeU16(eocd, 10, needsZip64Eocd ? U16_MAX : count);
    writeU32(eocd, 12, needsZip64Eocd ? U32_MAX : cdSize);
    writeU32(eocd, 16, needsZip64Eocd ? U32_MAX : cdStart);
    writeU16(eocd, 20, 0);
    this.emit(eocd);

    if (this.onChunk) {
      return new Uint8Array(0);
    }
    const total = this.offset;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of this.chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    this.chunks.length = 0;
    return out;
  }
}
