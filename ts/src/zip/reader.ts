import { XLSXFormatError, XLSXLimitError, XLSXSecurityError } from "../errors";
import { DEFAULT_SECURITY_LIMITS } from '../types';
import type { SecurityLimits } from '../types';
import { crc32, crc32Update } from "./crc32";
import {
  getNodeZlib,
  inflateRawBoundedSync,
  inflateRawPureTSChunks,
  inflateRawStreamChunks,
  inflateRawStreamFromReader,
  inflateRawSyncStream,
} from "./deflate";

interface NodeFs {
  openSync: (path: string, flags: string) => number;
  fstatSync: (fd: number) => { size: number };
  readSync: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => number;
  closeSync: (fd: number) => void;
}

let cachedFs: NodeFs | null | undefined;

function getNodeFs(): NodeFs | null {
  if (cachedFs !== undefined) {return cachedFs;}
  try {
    const proc = globalThis.process as {
      getBuiltinModule?: (id: string) => unknown;
    } | undefined;
    const mod = proc?.getBuiltinModule?.("node:fs") as NodeFs | undefined;
    if (mod && typeof mod.openSync === "function" && typeof mod.readSync === "function") {
      cachedFs = mod;
      return cachedFs;
    }
  } catch {
    // Not in Node/Bun
  }
  cachedFs = null;
  return null;
}

const SIG_LOCAL = 0x04_03_4b_50;
const SIG_CD = 0x02_01_4b_50;
const SIG_ZIP64_EOCD = 0x06_06_4b_50;
const SIG_ZIP64_LOCATOR = 0x07_06_4b_50;

interface EntryDataSpan {
  dataStart: number;
  dataEnd: number;
}

export interface ZipEntryInfo {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  flags: number;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

function readU16(b: Uint8Array, off: number): number {
  return b[off]! | (b[off + 1]! << 8);
}

function readU32(b: Uint8Array, off: number): number {
  return (b[off]! | (b[off + 1]! << 8) | (b[off + 2]! << 16) | (b[off + 3]! << 24)) >>> 0;
}

function readU64(b: Uint8Array, off: number): number {
  const lo = readU32(b, off);
  const hi = readU32(b, off + 4);
  const val = hi * 4_294_967_296 + lo;
  if (!Number.isSafeInteger(val)) {
    throw new XLSXLimitError("ZIP64 value exceeds JS safe integer range");
  }
  return val;
}

function tryReadU64(b: Uint8Array, off: number): number | null {
  const lo = readU32(b, off);
  const hi = readU32(b, off + 4);
  const val = hi * 4_294_967_296 + lo;
  return Number.isSafeInteger(val) ? val : null;
}

function isValidEocdCandidate(b: Uint8Array, len: number, eocdOff: number): boolean {
  if (eocdOff >= 20 && readU32(b, eocdOff - 20) === SIG_ZIP64_LOCATOR) {
    const zip64EocdOff = tryReadU64(b, eocdOff - 12);
    if (
      zip64EocdOff !== null &&
      zip64EocdOff + 56 <= eocdOff &&
      readU32(b, zip64EocdOff) === SIG_ZIP64_EOCD
    ) {
      const zTotal = tryReadU64(b, zip64EocdOff + 32);
      const zCdSize = tryReadU64(b, zip64EocdOff + 40);
      const zCdOff = tryReadU64(b, zip64EocdOff + 48);
      if (zTotal === null || zCdSize === null || zCdOff === null) {return false;}
      if (zCdOff + zCdSize > zip64EocdOff) {return false;}
      return zTotal === 0 || (zCdOff + 4 <= len && readU32(b, zCdOff) === SIG_CD);
    }
  }
  const totalEntries = readU16(b, eocdOff + 10);
  const cdSize = readU32(b, eocdOff + 12);
  const cdOffset = readU32(b, eocdOff + 16);
  if (cdOffset + cdSize > eocdOff) {return false;}
  return totalEntries === 0 || (cdOffset + 4 <= len && readU32(b, cdOffset) === SIG_CD);
}

export function validateZipPath(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new XLSXSecurityError(`Invalid NUL byte in ZIP entry path`);
  }
  const normalized = rawName.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new XLSXSecurityError(`Absolute path forbidden in ZIP entry: ${rawName}`);
  }
  const parts = normalized.split("/");
  const clean: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") {continue;}
    if (part === "..") {
      throw new XLSXSecurityError(`Path traversal forbidden in ZIP entry: ${rawName}`);
    }
    clean.push(part);
  }
  return clean.join("/");
}

export class ZipReader {
  readonly data: Uint8Array;
  readonly entries = new Map<string, ZipEntryInfo>();
  private readonly lowerEntries = new Map<string, ZipEntryInfo>();
  readonly limits: Required<SecurityLimits>;
  private totalDecompressedBytes = 0;
  private readonly fileLength: number;
  private fd: number | null = null;
  private fdReadBuf: Uint8Array | null = null;
  private readonly blob: Blob | null = null;

  constructor(
    data: Uint8Array,
    limits?: SecurityLimits,
    backing?: { fd?: number; blob?: Blob; fileLength?: number },
  ) {
    this.data = data;
    this.limits = { ...DEFAULT_SECURITY_LIMITS, ...limits };
    if (backing) {
      this.fd = backing.fd ?? null;
      this.blob = backing.blob ?? null;
      this.fileLength = backing.fileLength ?? data.length;
    } else {
      this.fileLength = data.length;
      this.parseCentralDirectory();
    }
  }

  /** Open a local `.xlsx` file via OS file descriptor without loading the archive into RAM. */
  static openFileSync(filePath: string, limits?: SecurityLimits): ZipReader {
    const fs = getNodeFs();
    if (!fs) {
      throw new XLSXFormatError("File path streaming requires Node.js or Bun (node:fs unavailable)");
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const reader = new ZipReader(new Uint8Array(0), limits, { fd, fileLength: size });
      reader.parseCentralDirectoryFromFd();
      return reader;
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on unwind
      }
      throw error;
    }
  }

  /** Open a `Blob`/`File` via random-access `Blob.slice` without calling whole-file `arrayBuffer()`. */
  static async openBlobAsync(blob: Blob, limits?: SecurityLimits): Promise<ZipReader> {
    const reader = new ZipReader(new Uint8Array(0), limits, { blob, fileLength: blob.size });
    await reader.parseCentralDirectoryFromBlob();
    return reader;
  }

  close(): void {
    if (this.fd !== null) {
      const fs = getNodeFs();
      const fd = this.fd;
      this.fd = null;
      try {
        fs?.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }

  private readRangeSync(offset: number, length: number): Uint8Array {
    if (offset < 0 || length < 0 || offset + length > this.fileLength) {
      throw new XLSXFormatError("ZIP read out of bounds");
    }
    if (length === 0) {return new Uint8Array(0);}
    if (this.fd !== null) {
      const fs = getNodeFs()!;
      const buf = new Uint8Array(length);
      let pos = 0;
      while (pos < length) {
        const n = fs.readSync(this.fd, buf, pos, length - pos, offset + pos);
        if (n <= 0) {
          throw new XLSXFormatError("Truncated ZIP archive");
        }
        pos += n;
      }
      return buf;
    }
    if (this.blob !== null) {
      throw new XLSXFormatError("Synchronous read is not supported on Blob-backed ZipReader");
    }
    return this.data.subarray(offset, offset + length);
  }

  private readRangeIntoSync(offset: number, length: number, dst: Uint8Array): Uint8Array {
    if (offset < 0 || length < 0 || offset + length > this.fileLength) {
      throw new XLSXFormatError("ZIP read out of bounds");
    }
    if (length === 0) {return dst.subarray(0, 0);}
    const fs = getNodeFs()!;
    let pos = 0;
    while (pos < length) {
      const n = fs.readSync(this.fd!, dst, pos, length - pos, offset + pos);
      if (n <= 0) {
        throw new XLSXFormatError("Truncated ZIP archive");
      }
      pos += n;
    }
    return dst.subarray(0, length);
  }

  private async readRangeAsync(offset: number, length: number): Promise<Uint8Array> {
    if (offset < 0 || length < 0 || offset + length > this.fileLength) {
      throw new XLSXFormatError("ZIP read out of bounds");
    }
    if (length === 0) {return new Uint8Array(0);}
    if (this.blob !== null) {
      const ab = await this.blob.slice(offset, offset + length).arrayBuffer();
      if (ab.byteLength !== length) {
        throw new XLSXFormatError("Truncated ZIP archive");
      }
      return new Uint8Array(ab);
    }
    return this.readRangeSync(offset, length);
  }

  private parseCdBuffer(cdBuf: Uint8Array, totalEntries: number): void {
    let pos = 0;
    const cdEnd = cdBuf.length;
    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > cdEnd || readU32(cdBuf, pos) !== SIG_CD) {
        throw new XLSXFormatError("Corrupt ZIP Central Directory header");
      }
      const flags = readU16(cdBuf, pos + 8);
      const method = readU16(cdBuf, pos + 10);
      const crc = readU32(cdBuf, pos + 16);
      let compSize = readU32(cdBuf, pos + 20);
      let uncompSize = readU32(cdBuf, pos + 24);
      const nameLen = readU16(cdBuf, pos + 28);
      const extraLen = readU16(cdBuf, pos + 30);
      const commentLen = readU16(cdBuf, pos + 32);
      let localOff = readU32(cdBuf, pos + 42);

      const nextPos = pos + 46 + nameLen + extraLen + commentLen;
      if (nextPos > cdEnd) {
        throw new XLSXFormatError("ZIP Central Directory entry extends past CD end");
      }

      const nameBytes = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
      const rawName = (flags & 0x08_00) !== 0
        ? utf8FatalDecoder.decode(nameBytes)
        : utf8Decoder.decode(nameBytes);
      const name = validateZipPath(rawName);

      const needUncomp64 = uncompSize === 0xff_ff_ff_ff;
      const needComp64 = compSize === 0xff_ff_ff_ff;
      const needLocal64 = localOff === 0xff_ff_ff_ff;
      let gotUncomp64 = !needUncomp64;
      let gotComp64 = !needComp64;
      let gotLocal64 = !needLocal64;

      if (extraLen > 0) {
        let ePos = pos + 46 + nameLen;
        const eEnd = ePos + extraLen;
        while (ePos + 4 <= eEnd) {
          const tag = readU16(cdBuf, ePos);
          const sz = readU16(cdBuf, ePos + 2);
          ePos += 4;
          if (ePos + sz > eEnd) {break;}
          if (tag === 0x00_01) {
            let fPos = ePos;
            const fEnd = ePos + sz;
            if (needUncomp64) {
              if (fPos + 8 > fEnd) {
                throw new XLSXFormatError(`Truncated ZIP64 extra field (uncompressedSize) for ${name}`);
              }
              uncompSize = readU64(cdBuf, fPos);
              fPos += 8;
              gotUncomp64 = true;
            }
            if (needComp64) {
              if (fPos + 8 > fEnd) {
                throw new XLSXFormatError(`Truncated ZIP64 extra field (compressedSize) for ${name}`);
              }
              compSize = readU64(cdBuf, fPos);
              fPos += 8;
              gotComp64 = true;
            }
            if (needLocal64) {
              if (fPos + 8 > fEnd) {
                throw new XLSXFormatError(`Truncated ZIP64 extra field (localHeaderOffset) for ${name}`);
              }
              localOff = readU64(cdBuf, fPos);
              gotLocal64 = true;
            }
          }
          ePos += sz;
        }
      }

      if (!gotUncomp64 || !gotComp64 || !gotLocal64) {
        throw new XLSXFormatError(`Missing required ZIP64 extra field values for ${name}`);
      }

      if (!rawName.endsWith("/")) {
        const lower = name.toLowerCase();
        if (this.entries.has(name) || this.lowerEntries.has(lower)) {
          throw new XLSXSecurityError(`Duplicate ZIP entry forbidden: ${name}`);
        }
        const entry: ZipEntryInfo = {
          name,
          method,
          crc32: crc,
          compressedSize: compSize,
          uncompressedSize: uncompSize,
          localHeaderOffset: localOff,
          flags,
        };
        this.entries.set(name, entry);
        this.lowerEntries.set(lower, entry);
      }
      pos = nextPos;
    }
  }

  private parseCentralDirectoryFromFd(): void {
    const len = this.fileLength;
    if (len < 22) {
      throw new XLSXFormatError("File too small to be a valid ZIP archive");
    }
    const tailLen = Math.min(len, 22 + 65_535);
    const tailStart = len - tailLen;
    const tail = this.readRangeSync(tailStart, tailLen);

    let eocdRel = -1;
    let fallbackRel = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        const commentLen = readU16(tail, i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdRel = i;
          break;
        }
        if (fallbackRel === -1 && i + 22 + commentLen < tailLen) {
          fallbackRel = i;
        }
      }
    }
    if (eocdRel === -1) {eocdRel = fallbackRel;}
    if (eocdRel === -1) {
      throw new XLSXFormatError("Missing ZIP End of Central Directory record");
    }
    const eocdOff = tailStart + eocdRel;
    let totalEntries = readU16(tail, eocdRel + 10);
    let cdSize = readU32(tail, eocdRel + 12);
    let cdOffset = readU32(tail, eocdRel + 16);

    if (eocdOff >= 20) {
      const locOff = eocdOff - 20;
      const locBuf = locOff >= tailStart
        ? tail.subarray(locOff - tailStart, locOff - tailStart + 20)
        : this.readRangeSync(locOff, 20);
      if (readU32(locBuf, 0) === SIG_ZIP64_LOCATOR) {
        const zip64EocdOff = readU64(locBuf, 8);
        if (zip64EocdOff + 56 > len) {
          throw new XLSXFormatError("Invalid ZIP64 End of Central Directory record");
        }
        const zBuf = this.readRangeSync(zip64EocdOff, 56);
        if (readU32(zBuf, 0) !== SIG_ZIP64_EOCD) {
          throw new XLSXFormatError("Invalid ZIP64 End of Central Directory record");
        }
        totalEntries = readU64(zBuf, 32);
        cdSize = readU64(zBuf, 40);
        cdOffset = readU64(zBuf, 48);
      }
    }

    if (totalEntries > this.limits.maxEntries) {
      throw new XLSXLimitError(
        `ZIP entry count ${totalEntries} exceeds maxEntries (${this.limits.maxEntries})`,
      );
    }
    if (cdOffset + cdSize > len) {
      throw new XLSXFormatError("ZIP Central Directory extends past end of file");
    }

    const cdBuf = this.readRangeSync(cdOffset, cdSize);
    this.parseCdBuffer(cdBuf, totalEntries);

    if (this.entries.size > 0) {
      const spans: Array<{ start: number; end: number; name: string }> = [];
      for (const entry of this.entries.values()) {
        const off = entry.localHeaderOffset;
        if (off + 30 > len) {
          throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
        }
        const lfh = this.readRangeSync(off, 30);
        if (readU32(lfh, 0) !== SIG_LOCAL) {
          throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
        }
        const lfhMethod = readU16(lfh, 8);
        if (lfhMethod !== entry.method) {
          throw new XLSXFormatError(
            `ZIP local header method mismatch for ${entry.name}: expected ${entry.method}, got ${lfhMethod}`,
          );
        }
        const nameLen = readU16(lfh, 26);
        const extraLen = readU16(lfh, 28);
        const dataEnd = off + 30 + nameLen + extraLen + entry.compressedSize;
        if (dataEnd > len) {
          throw new XLSXFormatError(`Truncated ZIP entry data for ${entry.name}`);
        }
        spans.push({ start: off, end: dataEnd, name: entry.name });
      }
      spans.sort((a, z) => a.start - z.start);
      for (let i = 1; i < spans.length; i++) {
        if (spans[i - 1]!.end > spans[i]!.start) {
          throw new XLSXFormatError(
            `Overlapping ZIP entry spans: ${spans[i - 1]!.name} and ${spans[i]!.name}`,
          );
        }
      }
    }
  }

  private async parseCentralDirectoryFromBlob(): Promise<void> {
    const len = this.fileLength;
    if (len < 22) {
      throw new XLSXFormatError("File too small to be a valid ZIP archive");
    }
    const tailLen = Math.min(len, 22 + 65_535);
    const tailStart = len - tailLen;
    const tail = await this.readRangeAsync(tailStart, tailLen);

    let eocdRel = -1;
    let fallbackRel = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        const commentLen = readU16(tail, i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdRel = i;
          break;
        }
        if (fallbackRel === -1 && i + 22 + commentLen < tailLen) {
          fallbackRel = i;
        }
      }
    }
    if (eocdRel === -1) {eocdRel = fallbackRel;}
    if (eocdRel === -1) {
      throw new XLSXFormatError("Missing ZIP End of Central Directory record");
    }
    const eocdOff = tailStart + eocdRel;
    let totalEntries = readU16(tail, eocdRel + 10);
    let cdSize = readU32(tail, eocdRel + 12);
    let cdOffset = readU32(tail, eocdRel + 16);

    if (eocdOff >= 20) {
      const locOff = eocdOff - 20;
      const locBuf = locOff >= tailStart
        ? tail.subarray(locOff - tailStart, locOff - tailStart + 20)
        : await this.readRangeAsync(locOff, 20);
      if (readU32(locBuf, 0) === SIG_ZIP64_LOCATOR) {
        const zip64EocdOff = readU64(locBuf, 8);
        if (zip64EocdOff + 56 > len) {
          throw new XLSXFormatError("Invalid ZIP64 End of Central Directory record");
        }
        const zBuf = await this.readRangeAsync(zip64EocdOff, 56);
        if (readU32(zBuf, 0) !== SIG_ZIP64_EOCD) {
          throw new XLSXFormatError("Invalid ZIP64 End of Central Directory record");
        }
        totalEntries = readU64(zBuf, 32);
        cdSize = readU64(zBuf, 40);
        cdOffset = readU64(zBuf, 48);
      }
    }

    if (totalEntries > this.limits.maxEntries) {
      throw new XLSXLimitError(
        `ZIP entry count ${totalEntries} exceeds maxEntries (${this.limits.maxEntries})`,
      );
    }
    if (cdOffset + cdSize > len) {
      throw new XLSXFormatError("ZIP Central Directory extends past end of file");
    }

    const cdBuf = await this.readRangeAsync(cdOffset, cdSize);
    this.parseCdBuffer(cdBuf, totalEntries);

    if (this.entries.size > 0) {
      const spans: Array<{ start: number; end: number; name: string }> = [];
      for (const entry of this.entries.values()) {
        const off = entry.localHeaderOffset;
        if (off + 30 > len) {
          throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
        }
        const lfh = await this.readRangeAsync(off, 30);
        if (readU32(lfh, 0) !== SIG_LOCAL) {
          throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
        }
        const lfhMethod = readU16(lfh, 8);
        if (lfhMethod !== entry.method) {
          throw new XLSXFormatError(
            `ZIP local header method mismatch for ${entry.name}: expected ${entry.method}, got ${lfhMethod}`,
          );
        }
        const nameLen = readU16(lfh, 26);
        const extraLen = readU16(lfh, 28);
        const dataEnd = off + 30 + nameLen + extraLen + entry.compressedSize;
        if (dataEnd > len) {
          throw new XLSXFormatError(`Truncated ZIP entry data for ${entry.name}`);
        }
        spans.push({ start: off, end: dataEnd, name: entry.name });
      }
      spans.sort((a, z) => a.start - z.start);
      for (let i = 1; i < spans.length; i++) {
        if (spans[i - 1]!.end > spans[i]!.start) {
          throw new XLSXFormatError(
            `Overlapping ZIP entry spans: ${spans[i - 1]!.name} and ${spans[i]!.name}`,
          );
        }
      }
    }
  }

  private parseCentralDirectory(): void {
    const b = this.data;
    const len = b.length;
    if (len < 22) {
      throw new XLSXFormatError("File too small to be a valid ZIP archive");
    }

    const minOff = Math.max(0, len - 22 - 65_535);
    let eocdOff = -1;
    let fallbackEocdOff = -1;
    for (let i = len - 22; i >= minOff; i--) {
      if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) {
        const commentLen = readU16(b, i + 20);
        if (i + 22 + commentLen === len) {
          if (isValidEocdCandidate(b, len, i)) {
            eocdOff = i;
            break;
          }
        } else if (fallbackEocdOff === -1 && i + 22 + commentLen < len) {
          if (isValidEocdCandidate(b, len, i)) {
            fallbackEocdOff = i;
          }
        }
      }
    }
    if (eocdOff === -1) {eocdOff = fallbackEocdOff;}
    if (eocdOff === -1) {
      throw new XLSXFormatError("Missing ZIP End of Central Directory record");
    }

    let totalEntries = readU16(b, eocdOff + 10);
    let cdSize = readU32(b, eocdOff + 12);
    let cdOffset = readU32(b, eocdOff + 16);

    // Check ZIP64 Locator right before EOCD
    if (eocdOff >= 20) {
      const locOff = eocdOff - 20;
      if (readU32(b, locOff) === SIG_ZIP64_LOCATOR) {
        const zip64EocdOff = readU64(b, locOff + 8);
        if (zip64EocdOff + 56 > len || readU32(b, zip64EocdOff) !== SIG_ZIP64_EOCD) {
          throw new XLSXFormatError("Invalid ZIP64 End of Central Directory record");
        }
        totalEntries = readU64(b, zip64EocdOff + 32);
        cdSize = readU64(b, zip64EocdOff + 40);
        cdOffset = readU64(b, zip64EocdOff + 48);
      }
    }

    if (totalEntries > this.limits.maxEntries) {
      throw new XLSXLimitError(
        `ZIP entry count ${totalEntries} exceeds maxEntries (${this.limits.maxEntries})`,
      );
    }
    if (cdOffset + cdSize > len) {
      throw new XLSXFormatError("ZIP Central Directory extends past end of file");
    }

    let pos = cdOffset;
    const cdEnd = cdOffset + cdSize;
    for (let i = 0; i < totalEntries; i++) {
      if (pos + 46 > cdEnd || readU32(b, pos) !== SIG_CD) {
        throw new XLSXFormatError("Corrupt ZIP Central Directory header");
      }
      const flags = readU16(b, pos + 8);
      const method = readU16(b, pos + 10);
      const crc = readU32(b, pos + 16);
      let compSize = readU32(b, pos + 20);
      let uncompSize = readU32(b, pos + 24);
      const nameLen = readU16(b, pos + 28);
      const extraLen = readU16(b, pos + 30);
      const commentLen = readU16(b, pos + 32);
      let localOff = readU32(b, pos + 42);

      const nextPos = pos + 46 + nameLen + extraLen + commentLen;
      if (nextPos > cdEnd) {
        throw new XLSXFormatError("ZIP Central Directory entry extends past CD end");
      }

      const nameBytes = b.subarray(pos + 46, pos + 46 + nameLen);
      const rawName = (flags & 0x08_00) !== 0
        ? utf8FatalDecoder.decode(nameBytes)
        : utf8Decoder.decode(nameBytes);
      const name = validateZipPath(rawName);

      // Parse ZIP64 extended information extra field (0x0001)
      const needUncomp64 = uncompSize === 0xff_ff_ff_ff;
      const needComp64 = compSize === 0xff_ff_ff_ff;
      const needLocal64 = localOff === 0xff_ff_ff_ff;
      let gotUncomp64 = !needUncomp64;
      let gotComp64 = !needComp64;
      let gotLocal64 = !needLocal64;

      if (extraLen > 0) {
        let ePos = pos + 46 + nameLen;
        const eEnd = ePos + extraLen;
        while (ePos + 4 <= eEnd) {
          const tag = readU16(b, ePos);
          const sz = readU16(b, ePos + 2);
          ePos += 4;
          if (ePos + sz > eEnd) {break;}
          if (tag === 0x00_01) {
            let fPos = ePos;
            const fEnd = ePos + sz;
            if (needUncomp64) {
              if (fPos + 8 > fEnd) {
                throw new XLSXFormatError(`Truncated ZIP64 extra field (uncompressedSize) for ${name}`);
              }
              uncompSize = readU64(b, fPos);
              fPos += 8;
              gotUncomp64 = true;
            }
            if (needComp64) {
              if (fPos + 8 > fEnd) {
                throw new XLSXFormatError(`Truncated ZIP64 extra field (compressedSize) for ${name}`);
              }
              compSize = readU64(b, fPos);
              fPos += 8;
              gotComp64 = true;
            }
            if (needLocal64) {
              if (fPos + 8 > fEnd) {
                throw new XLSXFormatError(`Truncated ZIP64 extra field (localHeaderOffset) for ${name}`);
              }
              localOff = readU64(b, fPos);
              gotLocal64 = true;
            }
          }
          ePos += sz;
        }
      }

      if (!gotUncomp64 || !gotComp64 || !gotLocal64) {
        throw new XLSXFormatError(`Missing required ZIP64 extra field values for ${name}`);
      }

      // Skip directory entries
      if (!rawName.endsWith("/")) {
        const lower = name.toLowerCase();
        if (this.entries.has(name) || this.lowerEntries.has(lower)) {
          throw new XLSXSecurityError(`Duplicate ZIP entry forbidden: ${name}`);
        }
        const entry: ZipEntryInfo = {
          name,
          method,
          crc32: crc,
          compressedSize: compSize,
          uncompressedSize: uncompSize,
          localHeaderOffset: localOff,
          flags,
        };
        this.entries.set(name, entry);
        this.lowerEntries.set(lower, entry);
      }
      pos = nextPos;
    }

    // Validate LFH integrity (signature, compression method) and non-overlapping spans across all entries
    if (this.entries.size > 0) {
      const spans: Array<{ start: number; end: number; name: string }> = [];
      for (const entry of this.entries.values()) {
        const off = entry.localHeaderOffset;
        if (off + 30 > b.length || readU32(b, off) !== SIG_LOCAL) {
          throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
        }
        const lfhMethod = readU16(b, off + 8);
        if (lfhMethod !== entry.method) {
          throw new XLSXFormatError(
            `ZIP local header method mismatch for ${entry.name}: expected ${entry.method}, got ${lfhMethod}`,
          );
        }
        const nameLen = readU16(b, off + 26);
        const extraLen = readU16(b, off + 28);
        const dataEnd = off + 30 + nameLen + extraLen + entry.compressedSize;
        if (dataEnd > b.length) {
          throw new XLSXFormatError(`Truncated ZIP entry data for ${entry.name}`);
        }
        spans.push({ start: off, end: dataEnd, name: entry.name });
      }
      spans.sort((a, z) => a.start - z.start);
      for (let i = 1; i < spans.length; i++) {
        if (spans[i - 1]!.end > spans[i]!.start) {
          throw new XLSXFormatError(
            `Overlapping ZIP entry spans: ${spans[i - 1]!.name} and ${spans[i]!.name}`,
          );
        }
      }
    }
  }

  getEntry(name: string): ZipEntryInfo | undefined {
    const clean = validateZipPath(name);
    return this.entries.get(clean) ?? this.lowerEntries.get(clean.toLowerCase());
  }

  /** Return raw compressed entry bytes + metadata without inflating (for zero-copy worker offload). */
  getCompressedEntryData(
    name: string,
  ): { entry: ZipEntryInfo; compressed: Uint8Array } | null {
    const entry = this.getEntry(name);
    if (!entry) {return null;}
    const compressed = this.getCompressedSlice(entry);
    return { entry, compressed };
  }

  private resolveEntryDataSpanSync(entry: ZipEntryInfo): EntryDataSpan {
    const off = entry.localHeaderOffset;
    if (off + 30 > this.fileLength) {
      throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
    }
    const lfh = this.fd !== null ? this.readRangeSync(off, 30) : this.data.subarray(off, off + 30);
    if (readU32(lfh, 0) !== SIG_LOCAL) {
      throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
    }
    const lfhMethod = readU16(lfh, 8);
    if (lfhMethod !== entry.method) {
      throw new XLSXFormatError(
        `ZIP local header method mismatch for ${entry.name}: expected ${entry.method}, got ${lfhMethod}`,
      );
    }
    const nameLen = readU16(lfh, 26);
    const extraLen = readU16(lfh, 28);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.fileLength) {
      throw new XLSXFormatError(`Truncated ZIP entry data for ${entry.name}`);
    }
    if ((entry.flags & 0x00_01) !== 0) {
      throw new XLSXSecurityError(`Encrypted ZIP entries are not supported: ${entry.name}`);
    }
    if (entry.uncompressedSize > this.limits.maxEntryUncompressedBytes) {
      throw new XLSXLimitError(
        `Entry ${entry.name} exceeds maxEntryUncompressedBytes (${this.limits.maxEntryUncompressedBytes})`,
      );
    }
    if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) {
      throw new XLSXFormatError(
        `Stored entry size mismatch for ${entry.name}: compressed=${entry.compressedSize}, uncompressed=${entry.uncompressedSize}`,
      );
    }
    return { dataStart, dataEnd };
  }

  private async resolveEntryDataSpanAsync(entry: ZipEntryInfo): Promise<EntryDataSpan> {
    if (this.blob === null) {
      return this.resolveEntryDataSpanSync(entry);
    }
    const off = entry.localHeaderOffset;
    if (off + 30 > this.fileLength) {
      throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
    }
    const lfh = await this.readRangeAsync(off, 30);
    if (readU32(lfh, 0) !== SIG_LOCAL) {
      throw new XLSXFormatError(`Invalid ZIP local file header for ${entry.name}`);
    }
    const lfhMethod = readU16(lfh, 8);
    if (lfhMethod !== entry.method) {
      throw new XLSXFormatError(
        `ZIP local header method mismatch for ${entry.name}: expected ${entry.method}, got ${lfhMethod}`,
      );
    }
    const nameLen = readU16(lfh, 26);
    const extraLen = readU16(lfh, 28);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.fileLength) {
      throw new XLSXFormatError(`Truncated ZIP entry data for ${entry.name}`);
    }
    if ((entry.flags & 0x00_01) !== 0) {
      throw new XLSXSecurityError(`Encrypted ZIP entries are not supported: ${entry.name}`);
    }
    if (entry.uncompressedSize > this.limits.maxEntryUncompressedBytes) {
      throw new XLSXLimitError(
        `Entry ${entry.name} exceeds maxEntryUncompressedBytes (${this.limits.maxEntryUncompressedBytes})`,
      );
    }
    if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) {
      throw new XLSXFormatError(
        `Stored entry size mismatch for ${entry.name}: compressed=${entry.compressedSize}, uncompressed=${entry.uncompressedSize}`,
      );
    }
    return { dataStart, dataEnd };
  }

  private getCompressedSlice(entry: ZipEntryInfo): Uint8Array {
    const { dataStart, dataEnd } = this.resolveEntryDataSpanSync(entry);
    return this.readRangeSync(dataStart, dataEnd - dataStart);
  }

  private trackTotalBytes(bytes: number): void {
    this.totalDecompressedBytes += bytes;
    if (this.totalDecompressedBytes > this.limits.maxUncompressedBytes) {
      throw new XLSXLimitError(
        `Total decompressed bytes exceeds maxUncompressedBytes (${this.limits.maxUncompressedBytes})`,
      );
    }
  }

  readEntry(name: string): Uint8Array | null {
    const entry = this.getEntry(name);
    if (!entry) {return null;}
    const comp = this.getCompressedSlice(entry);

    let out: Uint8Array;
    if (entry.method === 0) {
      if (comp.length > this.limits.maxEntryUncompressedBytes) {
        throw new XLSXLimitError(`Stored entry exceeds maxEntryUncompressedBytes`);
      }
      out = comp;
    } else if (entry.method === 8) {
      out = inflateRawBoundedSync(
        comp,
        this.limits.maxEntryUncompressedBytes,
        this.limits.maxCompressionRatio,
        this.limits.ratioGraceBytes,
        entry.uncompressedSize,
      );
    } else {
      throw new XLSXFormatError(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
    }

    this.trackTotalBytes(out.length);
    if (out.length !== entry.uncompressedSize) {
      throw new XLSXFormatError(
        `Uncompressed size mismatch for ${entry.name}: expected ${entry.uncompressedSize}, got ${out.length}`,
      );
    }
    const actualCrc = crc32(out);
    if (actualCrc !== entry.crc32) {
      throw new XLSXFormatError(
        `CRC32 mismatch for ${entry.name}: expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}`,
      );
    }
    return out;
  }

  *streamEntrySyncChunks(name: string): Generator<Uint8Array, void, undefined> {
    const entry = this.getEntry(name);
    if (!entry) {
      throw new XLSXFormatError(`Missing ZIP entry: ${name}`);
    }
    const comp = this.getCompressedSlice(entry);

    let crc = 0;
    let outLen = 0;
    if (entry.method === 0) {
      const SLICE = 256 * 1024;
      for (let off = 0; off < comp.length; off += SLICE) {
        const chunk = comp.subarray(off, Math.min(off + SLICE, comp.length));
        outLen += chunk.length;
        this.trackTotalBytes(chunk.length);
        crc = crc32Update(crc, chunk);
        yield chunk;
      }
    } else if (entry.method === 8) {
      const zlib = getNodeZlib();
      if (zlib && comp.length < 32 * 1024 * 1024 && entry.uncompressedSize < 128 * 1024 * 1024) {
        const out = inflateRawBoundedSync(
          comp,
          this.limits.maxEntryUncompressedBytes,
          this.limits.maxCompressionRatio,
          this.limits.ratioGraceBytes,
          entry.uncompressedSize,
        );
        outLen += out.length;
        this.trackTotalBytes(out.length);
        crc = crc32Update(crc, out);
        yield out;
      } else {
        for (const chunk of inflateRawPureTSChunks(
          comp,
          this.limits.maxEntryUncompressedBytes,
          this.limits.maxCompressionRatio,
          this.limits.ratioGraceBytes,
          entry.uncompressedSize,
        )) {
          outLen += chunk.length;
          this.trackTotalBytes(chunk.length);
          crc = crc32Update(crc, chunk);
          yield chunk;
        }
      }
    } else {
      throw new XLSXFormatError(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
    }

    if (crc !== entry.crc32) {
      throw new XLSXFormatError(`CRC32 mismatch for ${entry.name}`);
    }
    if (outLen !== entry.uncompressedSize) {
      throw new XLSXFormatError(`Uncompressed size mismatch for ${entry.name}`);
    }
  }

  streamEntrySync(name: string, onChunk: (chunk: Uint8Array) => boolean | void): boolean {
    const entry = this.getEntry(name);
    if (!entry) {return false;}
    const comp = this.getCompressedSlice(entry);

    let crc = 0;
    let outLen = 0;
    let stoppedEarly = false;
    const handleChunk = (chunk: Uint8Array): boolean | void => {
      outLen += chunk.length;
      this.trackTotalBytes(chunk.length);
      crc = crc32Update(crc, chunk);
      const cont = onChunk(chunk);
      if (cont === false) {
        stoppedEarly = true;
      }
      return cont;
    };

    if (entry.method === 0) {
      const SLICE = 256 * 1024;
      for (let off = 0; off < comp.length; off += SLICE) {
        if (handleChunk(comp.subarray(off, Math.min(off + SLICE, comp.length))) === false) {
          break;
        }
      }
    } else if (entry.method === 8) {
      inflateRawSyncStream(
        comp,
        this.limits.maxEntryUncompressedBytes,
        this.limits.maxCompressionRatio,
        this.limits.ratioGraceBytes,
        entry.uncompressedSize,
        handleChunk,
      );
    } else {
      throw new XLSXFormatError(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
    }

    if (!stoppedEarly) {
      if (crc !== entry.crc32) {
        throw new XLSXFormatError(`CRC32 mismatch for ${entry.name}`);
      }
      if (outLen !== entry.uncompressedSize) {
        throw new XLSXFormatError(`Uncompressed size mismatch for ${entry.name}`);
      }
    }
    return true;
  }

  async readEntryAsync(name: string): Promise<Uint8Array | null> {
    if (this.blob === null) {
      return this.readEntry(name);
    }
    const entry = this.getEntry(name);
    if (!entry) {return null;}
    const { dataStart, dataEnd } = await this.resolveEntryDataSpanAsync(entry);
    const comp = await this.readRangeAsync(dataStart, dataEnd - dataStart);

    let out: Uint8Array;
    if (entry.method === 0) {
      if (comp.length > this.limits.maxEntryUncompressedBytes) {
        throw new XLSXLimitError(`Stored entry exceeds maxEntryUncompressedBytes`);
      }
      out = comp;
    } else if (entry.method === 8) {
      out = inflateRawBoundedSync(
        comp,
        this.limits.maxEntryUncompressedBytes,
        this.limits.maxCompressionRatio,
        this.limits.ratioGraceBytes,
        entry.uncompressedSize,
      );
    } else {
      throw new XLSXFormatError(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
    }

    this.trackTotalBytes(out.length);
    if (out.length !== entry.uncompressedSize) {
      throw new XLSXFormatError(
        `Uncompressed size mismatch for ${entry.name}: expected ${entry.uncompressedSize}, got ${out.length}`,
      );
    }
    const actualCrc = crc32(out);
    if (actualCrc !== entry.crc32) {
      throw new XLSXFormatError(
        `CRC32 mismatch for ${entry.name}: expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc.toString(16)}`,
      );
    }
    return out;
  }

  async streamEntryAsync(
    name: string,
    onChunk: (chunk: Uint8Array) => boolean | Promise<boolean | void> | void,
  ): Promise<boolean> {
    const entry = this.getEntry(name);
    if (!entry) {return false;}

    let crc = 0;
    let outLen = 0;
    let stoppedEarly = false;
    const handleChunk = async (chunk: Uint8Array): Promise<boolean | void> => {
      outLen += chunk.length;
      this.trackTotalBytes(chunk.length);
      crc = crc32Update(crc, chunk);
      const cont = await onChunk(chunk);
      if (cont === false) {
        stoppedEarly = true;
      }
      return cont;
    };

    if (this.fd !== null || this.blob !== null) {
      const { dataStart, dataEnd } = await this.resolveEntryDataSpanAsync(entry);
      const SLICE = 256 * 1024;
      let pos = dataStart;
      if (entry.method === 0) {
        while (pos < dataEnd) {
          const take = Math.min(SLICE, dataEnd - pos);
          const chunk = await this.readRangeAsync(pos, take);
          pos += take;
          if ((await handleChunk(chunk)) === false) {break;}
        }
      } else if (entry.method === 8) {
        await inflateRawStreamFromReader(
          async (maxBytes) => {
            if (pos >= dataEnd) {return null;}
            const take = Math.min(maxBytes, dataEnd - pos);
            if (this.fd !== null) {
              if (!this.fdReadBuf || this.fdReadBuf.length < take) {
                this.fdReadBuf = new Uint8Array(Math.max(take, SLICE));
              }
              const slice = this.readRangeIntoSync(pos, take, this.fdReadBuf);
              pos += take;
              return slice;
            }
            const slice = await this.readRangeAsync(pos, take);
            pos += take;
            return slice;
          },
          entry.compressedSize,
          this.limits.maxEntryUncompressedBytes,
          this.limits.maxCompressionRatio,
          this.limits.ratioGraceBytes,
          handleChunk,
          entry.uncompressedSize,
        );
      } else {
        throw new XLSXFormatError(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
      }
    } else {
      const comp = this.getCompressedSlice(entry);
      if (entry.method === 0) {
        const SLICE = 256 * 1024;
        for (let off = 0; off < comp.length; off += SLICE) {
          if ((await handleChunk(comp.subarray(off, Math.min(off + SLICE, comp.length)))) === false) {
            break;
          }
        }
      } else if (entry.method === 8) {
        await inflateRawStreamChunks(
          comp,
          this.limits.maxEntryUncompressedBytes,
          this.limits.maxCompressionRatio,
          this.limits.ratioGraceBytes,
          handleChunk,
          entry.uncompressedSize,
        );
      } else {
        throw new XLSXFormatError(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
      }
    }

    if (!stoppedEarly) {
      if (crc !== entry.crc32) {
        throw new XLSXFormatError(`CRC32 mismatch for ${entry.name}`);
      }
      if (outLen !== entry.uncompressedSize) {
        throw new XLSXFormatError(`Uncompressed size mismatch for ${entry.name}`);
      }
    }
    return true;
  }
}
