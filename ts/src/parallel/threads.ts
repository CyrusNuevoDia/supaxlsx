import { existsSync } from "node:fs";
import { cpus } from "node:os";
import type { TransferListItem } from "node:worker_threads";
import { Worker } from "node:worker_threads";
import { bytes as bytesSync } from "../bytes";
import { XLSXFormatError, XLSXLimitError, XLSXSecurityError } from "../errors";
import { parseSharedStringsSync } from "../ooxml/shared-strings";
import { SheetXMLReader } from "../ooxml/sheet-reader";
import {
  buildPackageMetaFiles,
  normalizeSingleSheetInput,
  validateSheetNames,
  writeWorksheetHeadToBuffer,
  writeWorksheetTailToBuffer,
  XMLChunkBuffer,
} from "../ooxml/sheet-writer";
import { StylesBuilder, parseStyles } from "../ooxml/styles";
import { inspectWorkbook, resolveSheetMeta } from "../ooxml/workbook";
import { createColumnProjection, mergeColumnarPartitions } from "../parse/analytics";
import type { ColumnProjection } from "../parse/analytics";
import {
  inspect as inspectSync,
  parseAsync,
  parse as parseSync,
  parseWorkbook as parseWorkbookSync,
  toHeaderNames,
} from "../parse/index";
import { materializeTape } from "../parse/tape";
import type { CellTapeData } from "../parse/tape";
import {
  DEFAULT_SECURITY_LIMITS,
} from "../types";
import type {
  CellValue,
  EncodeInput,
  EncodeOptions,
  ParseOptions,
  SheetData,
  Workbook,
  WorkbookEncodeInput,
  WorkbookInfo,
  WorkbookParseOptions,
  XLSXColumnData,
  XLSXColumnarResult,
  XLSXInput,
  XLSXObjectRow,
  XLSXRow,
} from "../types";
import { bytes as workbookBytesSync, evaluate as workbookEvaluateSync } from "../workbook";
import type { EngineSource, FormulaEngineOptions } from "../formula/index";
import { crc32Combine } from "../zip/crc32";
import { ZipReader } from "../zip/reader";
import { ZipStreamWriter } from "../zip/writer";

export { createFormulaEngine, parseFormulaAST, tokenizeFormula } from "../formula/index";
export type {
  CellCoord,
  EngineSource,
  FormulaEngine,
  FormulaEngineOptions,
  FormulaErrorCode,
  SpillRange,
} from "../formula/index";
export * as stream from "../stream";
export * from "../errors";
export * from "../types";

const MAX_WORKERS = Math.max(1, Math.min(4, cpus().length - 1));
const WORKER_OFFLOAD_BYTES = 1024 * 1024; // 1 MiB for multi-sheet parallel dispatch
const STREAM_INFLATE_MIN_BYTES = 2 * 1024 * 1024;
const SINGLE_SHEET_PARSE_PARALLEL_MIN_BYTES = 64 * 1024 * 1024;
const SINGLE_SHEET_ENCODE_PARALLEL_MIN_CELLS = 100_000;

interface PendingJob {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

class WorkerPool {
  private readonly workers: Array<Worker> = [];
  private nextWorker = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingJob>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private getWorkerUrl(): URL {
    const mjs = new URL("./parallel-threads-worker.mjs", import.meta.url);
    if (mjs.protocol === "file:" && existsSync(mjs)) {
      return mjs;
    }
    return new URL("./threads-worker.ts", import.meta.url);
  }

  private acquireWorker(): Worker {
    if (this.workers.length < MAX_WORKERS) {
      const w = new Worker(this.getWorkerUrl());
      w.unref();
      w.on("message", (msg: { id: number; ok: boolean; result?: unknown; error?: { name: string; message: string } | string }) => {
        const job = this.pending.get(msg.id);
        if (!job) {return;}
        this.pending.delete(msg.id);
        this.scheduleIdleTeardown();
        if (msg.ok) {
          job.resolve(msg.result);
        } else {
          job.reject(rehydrateError(msg.error));
        }
      });
      w.on("error", (err) => {
        for (const [id, job] of this.pending) {
          this.pending.delete(id);
          job.reject(err);
        }
      });
      this.workers.push(w);
      return w;
    }
    const w = this.workers[this.nextWorker % this.workers.length]!;
    this.nextWorker++;
    return w;
  }

  private scheduleIdleTeardown(): void {
    if (this.idleTimer) {clearTimeout(this.idleTimer);}
    if (this.pending.size === 0 && this.workers.length > 0) {
      this.idleTimer = setTimeout(() => {
        if (this.pending.size === 0) {void this.terminate();}
      }, 10_000);
      if (typeof this.idleTimer === "object" && "unref" in this.idleTimer) {
        (this.idleTimer as { unref: () => void }).unref();
      }
    }
  }

  run<R>(
    op:
      | "inspect"
      | "parse"
      | "parseWorkbook"
      | "bytes"
      | "parseXmlSlice"
      | "encodeXmlDeflateSlice"
      | "deflateRawBlock"
      | "parseCompressedSheetToTape",
    payload: unknown,
    options?: unknown,
    transfers?: Array<TransferListItem>,
  ): Promise<R> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const id = this.nextId++;
    const worker = this.acquireWorker();
    return new Promise<R>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      if (transfers && transfers.length > 0) {
        worker.postMessage({ id, op, payload, options }, transfers);
      } else {
        worker.postMessage({ id, op, payload, options });
      }
    });
  }

  async terminate(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const ws = this.workers.splice(0, this.workers.length);
    await Promise.all(ws.map((w) => w.terminate()));
  }
}

function rehydrateError(err: { name: string; message: string } | string | undefined): Error {
  if (!err) {return new Error("Worker execution failed");}
  if (typeof err === "string") {return new Error(err);}
  if (err.name === "XLSXSecurityError") {return new XLSXSecurityError(err.message);}
  if (err.name === "XLSXLimitError") {return new XLSXLimitError(err.message);}
  if (err.name === "XLSXFormatError" || err.name === "SyntaxError") {
    return new XLSXFormatError(err.message);
  }
  return new Error(err.message);
}

let pool: WorkerPool | null = null;

function getPool(): WorkerPool {
  if (!pool) {pool = new WorkerPool();}
  return pool;
}

async function resolveInput(input: XLSXInput | Blob): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {return input;}
  if (input instanceof ArrayBuffer) {return new Uint8Array(input);}
  return new Uint8Array(await input.arrayBuffer());
}

function workerFileAvailable(): boolean {
  try {
    const mjs = new URL("./parallel-threads-worker.mjs", import.meta.url);
    if (mjs.protocol === "file:" && existsSync(mjs)) {return true;}
    const ts = new URL("./threads-worker.ts", import.meta.url);
    return ts.protocol === "file:" && existsSync(ts) && typeof Worker === "function";
  } catch {
    return false;
  }
}

function hasLtBang(buf: Uint8Array, start: number, end: number): boolean {
  let pos = start;
  while (pos < end) {
    const lt = buf.indexOf(0x3c, pos);
    if (lt === -1 || lt + 1 >= end) {return false;}
    if (buf[lt + 1] === 0x21) {return true;}
    pos = lt + 1;
  }
  return false;
}

function findRowBoundaryAtOrAfter(buf: Uint8Array, start: number, end: number): number {
  let pos = start;
  while (pos + 5 <= end) {
    const lt = buf.indexOf(0x3c, pos);
    if (lt === -1 || lt + 5 > end) {return end;}
    if (
      buf[lt + 1] === 0x72 &&
      buf[lt + 2] === 0x6f &&
      buf[lt + 3] === 0x77 &&
      (buf[lt + 4]! <= 32 || buf[lt + 4] === 0x3e)
    ) {
      return lt;
    }
    pos = lt + 1;
  }
  return end;
}

function findSheetDataBounds(xml: Uint8Array): { sdStart: number; sdEnd: number } | null {
  let pos = 0;
  let sdStart = -1;
  while (pos + 11 <= xml.length) {
    const lt = xml.indexOf(0x3c, pos);
    if (lt === -1) {break;}
    if (
      lt + 11 <= xml.length &&
      xml[lt + 1] === 0x73 &&
      xml[lt + 2] === 0x68 &&
      xml[lt + 3] === 0x65 &&
      xml[lt + 4] === 0x65 &&
      xml[lt + 5] === 0x74 &&
      xml[lt + 6] === 0x44 &&
      xml[lt + 7] === 0x61 &&
      xml[lt + 8] === 0x74 &&
      xml[lt + 9] === 0x61 &&
      (xml[lt + 10] === 0x3e || xml[lt + 10]! <= 32)
    ) {
      const gt = xml.indexOf(0x3e, lt + 10);
      if (gt === -1 || xml[gt - 1] === 0x2f) {return null;}
      sdStart = gt + 1;
      break;
    }
    pos = lt + 1;
  }
  if (sdStart === -1) {return null;}

  const closeTag = "</sheetData>";
  const tailStart = Math.max(sdStart, xml.length - 65_536);
  let scan = tailStart;
  let sdEnd = -1;
  while (scan + 12 <= xml.length) {
    const lt = xml.indexOf(0x3c, scan);
    if (lt === -1 || lt + 12 > xml.length) {break;}
    if (
      xml[lt + 1] === 0x2f &&
      xml[lt + 2] === 0x73 &&
      xml[lt + 3] === 0x68 &&
      xml[lt + 4] === 0x65 &&
      xml[lt + 5] === 0x65 &&
      xml[lt + 6] === 0x74 &&
      xml[lt + 7] === 0x44 &&
      xml[lt + 8] === 0x61 &&
      xml[lt + 9] === 0x74 &&
      xml[lt + 10] === 0x61 &&
      xml[lt + 11] === 0x3e
    ) {
      sdEnd = lt;
      break;
    }
    scan = lt + 1;
  }
  void closeTag;
  return sdEnd > sdStart ? { sdStart, sdEnd } : null;
}

function findFirstRowEnd(xml: Uint8Array, sdStart: number, sdEnd: number): number {
  let pos = sdStart;
  while (pos + 6 <= sdEnd) {
    const lt = xml.indexOf(0x3c, pos);
    if (lt === -1 || lt + 6 > sdEnd) {return -1;}
    if (
      xml[lt + 1] === 0x2f &&
      xml[lt + 2] === 0x72 &&
      xml[lt + 3] === 0x6f &&
      xml[lt + 4] === 0x77 &&
      xml[lt + 5] === 0x3e
    ) {
      return lt + 6;
    }
    if (
      xml[lt + 1] === 0x72 &&
      xml[lt + 2] === 0x6f &&
      xml[lt + 3] === 0x77 &&
      (xml[lt + 4]! <= 32 || xml[lt + 4] === 0x3e)
    ) {
      const gt = xml.indexOf(0x3e, lt + 4);
      if (gt !== -1 && gt < sdEnd && xml[gt - 1] === 0x2f) {
        return gt + 1;
      }
    }
    pos = lt + 1;
  }
  return -1;
}

async function inspectWorkbookAsync(
  input: XLSXInput | Blob,
  options?: { limits?: ParseOptions["limits"] },
): Promise<WorkbookInfo> {
  return inspectSync(await resolveInput(input), options);
}

export async function parse(
  input: XLSXInput | Blob,
  options: ParseOptions & { layout: "columns" },
): Promise<XLSXColumnarResult>;
export async function parse(
  input: XLSXInput | Blob,
  options: ParseOptions & { header: false },
): Promise<Array<XLSXRow>>;
export async function parse<T = XLSXObjectRow>(
  input: XLSXInput | Blob,
  options?: ParseOptions,
): Promise<Array<T>>;
export async function parse(
  input: XLSXInput | Blob,
  options?: ParseOptions,
): Promise<Array<XLSXObjectRow | XLSXRow> | XLSXColumnarResult> {
  const bytesInput = await resolveInput(input);
  const layout = options?.layout ?? "rows";
  const headerOpt = options?.header ?? true;

  if (
    MAX_WORKERS > 1 &&
    layout === "columns" &&
    !options?.evaluate &&
    !options?.formulas &&
    !options?.includeMetadata &&
    (options?.skip ?? 0) === 0 &&
    options?.limit === undefined &&
    bytesInput.length >= 256 * 1024 &&
    typeof SharedArrayBuffer !== "undefined" &&
    workerFileAvailable()
  ) {
    const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
    const zip = new ZipReader(bytesInput, limits);
    const pkg = inspectWorkbook(zip);
    const sheetMeta = resolveSheetMeta(pkg.info, options?.sheet);
    const entry = zip.getEntry(sheetMeta.target);

    if (entry && entry.uncompressedSize >= SINGLE_SHEET_PARSE_PARALLEL_MIN_BYTES) {
      const datesMode = options?.dates ?? "date";
      const styles = parseStyles(zip, pkg.stylesPath);
      const hasDateStyles = datesMode !== "serial" && styles.xfIsDate.includes(1);
      const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings);
      // Offload to workers only when output transfers are pure TypedArrays (no massive postMessage object cloning)
      if (sharedStrings.length === 0 && !hasDateStyles) {
        const xml = zip.readEntry(sheetMeta.target);
        if (xml && !hasLtBang(xml, 0, xml.length)) {
          const bounds = findSheetDataBounds(xml);
          if (bounds) {
            const useWASM = options?.useWASM ?? "auto";
            const columnsOpt = options?.columns;
            let sdStart = bounds.sdStart;
            const sdEnd = bounds.sdEnd;

            let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
            if (headerOpt === true) {
              const firstEnd = findFirstRowEnd(xml, sdStart, sdEnd);
              if (firstEnd > sdStart) {
                let firstRowCells: Array<CellValue> = [];
                let firstRowLen = 0;
                const hdrReader = new SheetXMLReader({
                  target: "",
                  sharedStrings,
                  styles,
                  date1904: pkg.info.date1904,
                  datesMode,
                  includeFormulas: false,
                  includeMetadata: false,
                  useWASM: false,
                  onRow: (cells, len) => {
                    firstRowCells = cells.slice(0, len);
                    firstRowLen = len;
                    return false;
                  },
                });
                hdrReader.enterSheetData();
                hdrReader.push(xml.subarray(sdStart, firstEnd));
                hdrReader.finish();
                headers = firstRowLen > 0 ? toHeaderNames(firstRowCells, firstRowLen) : [];
                sdStart = firstEnd;
              }
            }

            let projection: ColumnProjection | null = null;
            let keepMask: Uint8Array | null = null;
            if (headers && columnsOpt) {
              projection = createColumnProjection(headers, columnsOpt);
              keepMask = projection.keepMask;
            } else if (headerOpt === false && columnsOpt) {
              const src = new Int32Array(columnsOpt.length);
              const names = new Array<string>(columnsOpt.length);
              let maxIdx = -1;
              for (let i = 0; i < columnsOpt.length; i++) {
                const c = columnsOpt[i]!;
                const idx = typeof c === "number" && c >= 0 ? c : -1;
                src[i] = idx;
                if (idx > maxIdx) {maxIdx = idx;}
                names[i] = `col_${i}`;
              }
              keepMask = new Uint8Array(Math.max(0, maxIdx + 1));
              for (let i = 0; i < src.length; i++) {
                if (src[i]! >= 0) {keepMask[src[i]!] = 1;}
              }
              projection = { names, sourceIndices: src, keepMask, maxSourceIndex: maxIdx };
            }

            const dataLen = sdEnd - sdStart;
            const sab = new SharedArrayBuffer(dataLen);
            new Uint8Array(sab).set(xml.subarray(sdStart, sdEnd));

            const workersCount = Math.min(MAX_WORKERS, 8, Math.max(2, Math.floor(dataLen / (512 * 1024))));
            const boundaries: Array<number> = [0];
            for (let w = 1; w < workersCount; w++) {
              const target = Math.floor((dataLen * w) / workersCount);
              const split = findRowBoundaryAtOrAfter(xml, sdStart + target, sdEnd) - sdStart;
              const prev = boundaries.at(-1)!;
              if (split > prev && split < dataLen) {
                boundaries.push(split);
              }
            }
            boundaries.push(dataLen);

            if (boundaries.length >= 3) {
              try {
                const workerPool = getPool();
                const tasks: Array<Promise<unknown>> = [];
                for (let i = 0; i < boundaries.length - 1; i++) {
                  tasks.push(
                    workerPool.run("parseXmlSlice", {
                      sab,
                      start: boundaries[i]!,
                      end: boundaries[i + 1]!,
                      xfIsDate: styles.xfIsDate,
                      sharedStrings,
                      date1904: pkg.info.date1904,
                      datesMode,
                      useWASM,
                      layout,
                      hasHeaders: headerOpt !== false,
                      headers,
                      names: projection?.names ?? null,
                      sourceIndices: projection?.sourceIndices ?? null,
                      keepMask,
                      maxSourceIndex: projection?.maxSourceIndex ?? -1,
                    }),
                  );
                }
                const results = await Promise.all(tasks);
                const parts = results as Array<{
                  vectors: Array<XLSXColumnData>;
                  rowCount: number;
                  names: Array<string> | null;
                }>;
                const explicitNames =
                  headerOpt !== false ? (projection ? projection.names : headers) : null;
                return mergeColumnarPartitions(parts, headerOpt !== false, explicitNames) as XLSXColumnarResult;
              } catch {
                // Fall back to synchronous single-thread parse
              }
            }
          }
        }
      }
    }
  }

  if (!options?.evaluate && bytesInput.length >= 256 * 1024) {
    const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
    const zip = new ZipReader(bytesInput, limits);
    const pkg = inspectWorkbook(zip);
    const sheetMeta = resolveSheetMeta(pkg.info, options?.sheet);
    const entry = zip.getEntry(sheetMeta.target);
    if (entry && entry.uncompressedSize >= STREAM_INFLATE_MIN_BYTES) {
      return parseAsync(bytesInput, options);
    }
  }

  return parseSync(bytesInput, options as ParseOptions & { header: false });
}

async function parseWorkbookAsync<T = XLSXObjectRow>(
  input: XLSXInput | Blob,
  options?: WorkbookParseOptions,
): Promise<Workbook<T>> {
  const bytesInput = await resolveInput(input);
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
  const zip = new ZipReader(bytesInput, limits);
  const pkg = inspectWorkbook(zip);
  const info = pkg.info;
  const sheetIndices = options?.sheets
    ? options.sheets.map((sel) => {
        if (typeof sel === "number") {return sel < 0 ? info.sheets.length + sel : sel;}
        return info.sheets.findIndex((s) => s.name === sel);
      })
    : info.sheets.map((_, idx) => idx);

  const layout = options?.layout ?? "rows";
  if (
    sheetIndices.length >= 2 &&
    bytesInput.length >= WORKER_OFFLOAD_BYTES &&
    MAX_WORKERS > 1 &&
    !options?.evaluate &&
    !options?.formulas &&
    !options?.includeMetadata &&
    layout === "rows" &&
    workerFileAvailable()
  ) {
    try {
      const styles = parseStyles(zip, pkg.stylesPath);
      const sharedStrings = parseSharedStringsSync(
        zip,
        pkg.sharedStringsPath,
        limits.maxSharedStrings,
      );
      const datesMode = options?.dates ?? "date";
      const useWASM = options?.useWASM ?? "auto";
      const workerPool = getPool();
      const concurrency = Math.min(MAX_WORKERS, 4, sheetIndices.length);
      const sheets = new Array<SheetData<T>>(sheetIndices.length);
      let nextPos = 0;

      const runWorkerSlot = async (): Promise<void> => {
        while (nextPos < sheetIndices.length) {
          const pos = nextPos++;
          const idx = sheetIndices[pos]!;
          const meta = info.sheets[idx]!;
          const compEntry = zip.getCompressedEntryData(meta.target);
          if (!compEntry) {
            throw new XLSXFormatError(`Missing worksheet entry: ${meta.target}`);
          }
          const compCopy = compEntry.compressed.slice();
          const tape = await workerPool.run<CellTapeData>(
            "parseCompressedSheetToTape",
            {
              compressed: compCopy,
              method: compEntry.entry.method,
              expectedCrc: compEntry.entry.crc32,
              expectedSize: compEntry.entry.uncompressedSize,
              entryName: compEntry.entry.name,
              limits,
              xfIsDate: styles.xfIsDate,
              sharedStrings,
              date1904: info.date1904,
              datesMode,
              useWASM,
            },
            undefined,
            [compCopy.buffer],
          );
          const rows = materializeTape(
            tape,
            sharedStrings,
            info.date1904,
            datesMode,
            options,
          ) as Array<T>;
          sheets[pos] = {
            name: meta.name,
            index: idx,
            state: meta.state,
            rows,
          };
        }
      };

      const runners: Array<Promise<void>> = [];
      for (let w = 0; w < concurrency; w++) {
        runners.push(runWorkerSlot());
      }
      await Promise.all(runners);
      return { date1904: info.date1904, sheets };
    } catch {
      // Fall back cleanly if worker URL cannot be resolved in unbundled source runs
    }
  }

  return parseWorkbookSync<T>(bytesInput, options);
}

export async function bytes(input: EncodeInput, options?: EncodeOptions): Promise<Uint8Array> {
  const level = options?.compressionLevel ?? 1;
  if (level > 0 && MAX_WORKERS > 1 && workerFileAvailable()) {
    const sheet = normalizeSingleSheetInput(input, options);
    {
      const numCols = sheet.colVectors.length;
      const totalCells = sheet.colRowCount * numCols;
      const canParallelNumericColumnar =
        sheet.isColumnar &&
        !sheet.defaultStyle &&
        totalCells >= SINGLE_SHEET_ENCODE_PARALLEL_MIN_CELLS &&
        numCols > 0 &&
        numCols <= 16_384 &&
        sheet.colVectors.every((v) => v instanceof Float64Array && v.length === sheet.colRowCount);

      if (canParallelNumericColumnar) {
        try {
          validateSheetNames([sheet.name]);
          const date1904 = options?.date1904 ?? false;
          const styles = new StylesBuilder();
          const headChunks: Array<Uint8Array> = [];
          const headOut = new XMLChunkBuffer((c) => headChunks.push(c), 16 * 1024);
          const { xmlRow: startXmlRow, maxCols } = writeWorksheetHeadToBuffer(
            headOut,
            sheet,
            date1904,
            styles,
            null,
            0,
          );
          headOut.flush();
          const prefixBytes = concatChunks(headChunks);

          const tailChunks: Array<Uint8Array> = [];
          const tailOut = new XMLChunkBuffer((c) => tailChunks.push(c), 4096);
          writeWorksheetTailToBuffer(
            tailOut,
            sheet,
            Math.max(maxCols, numCols),
            startXmlRow + sheet.colRowCount,
            [],
          );
          tailOut.flush();
          const suffixBytes = concatChunks(tailChunks);

          const workersCount = Math.min(MAX_WORKERS, 8, Math.max(2, Math.floor(totalCells / 40_000)));
          const workerPool = getPool();
          const tasks: Array<
            Promise<{ compData: Uint8Array; uncompSize: number; crc: number }>
          > = [];
          let r = 0;
          for (let w = 0; w < workersCount; w++) {
            const remaining = sheet.colRowCount - r;
            const leftWorkers = workersCount - w;
            const count = Math.ceil(remaining / leftWorkers);
            const colSlices: Array<Float64Array> = [];
            const transfers: Array<TransferListItem> = [];
            for (let c = 0; c < numCols; c++) {
              const s = (sheet.colVectors[c] as Float64Array).subarray(r, r + count).slice();
              colSlices.push(s);
              transfers.push(s.buffer);
            }
            const pfx = w === 0 ? prefixBytes.slice() : null;
            const sfx = w === workersCount - 1 ? suffixBytes.slice() : null;
            if (pfx) {transfers.push(pfx.buffer);}
            if (sfx) {transfers.push(sfx.buffer);}
            tasks.push(
              workerPool.run(
                "encodeXmlDeflateSlice",
                {
                  prefixBytes: pfx,
                  suffixBytes: sfx,
                  startXmlRow: startXmlRow + r,
                  numRows: count,
                  colSlices,
                  level,
                  isFinal: w === workersCount - 1,
                },
                undefined,
                transfers,
              ),
            );
            r += count;
          }

          const parts = await Promise.all(tasks);
          let totalComp = 0;
          let totalUncomp = 0;
          let combinedCrc = 0;
          for (let i = 0; i < parts.length; i++) {
            const p = parts[i]!;
            totalComp += p.compData.length;
            totalUncomp += p.uncompSize;
            combinedCrc =
              i === 0 ? (p.crc >>> 0) : crc32Combine(combinedCrc, p.crc, p.uncompSize);
          }
          const mergedComp = new Uint8Array(totalComp);
          let compOff = 0;
          for (const p of parts) {
            mergedComp.set(p.compData, compOff);
            compOff += p.compData.length;
          }

          const metaFiles = buildPackageMetaFiles([sheet.name].length, [sheet.name], false, date1904, [[]]);
          const zip = new ZipStreamWriter({
            compressionLevel: level,
            forceZip64: options?.forceZip64 ?? false,
          });
          for (const mf of metaFiles) {
            zip.writeEntry(mf.path, mf.data);
          }
          zip.writeEntry("xl/styles.xml", styles.buildXML());
          zip.writePrecompressedEntry("xl/worksheets/sheet1.xml", mergedComp, totalUncomp, combinedCrc, 8);
          return zip.finish();
        } catch {
          // Fall back cleanly to sync single-threaded encode
        }
      }
    }
  }
  return bytesSync(input, options);
}

function concatChunks(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const c of chunks) {total += c.length;}
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function bytesWorkbookAsync(
  input: WorkbookEncodeInput,
  options?: EncodeOptions,
): Promise<Uint8Array> {
  return workbookBytesSync(input, options);
}

async function evaluateWorkbookAsync(
  input: EngineSource | Blob,
  options?: FormulaEngineOptions,
): Promise<Workbook<Array<CellValue>>> {
  const resolved: EngineSource =
    typeof Blob !== "undefined" && input instanceof Blob
      ? await resolveInput(input)
      : (input as EngineSource);
  return workbookEvaluateSync(resolved, options);
}

export const workbook = {
  parse: parseWorkbookAsync,
  bytes: bytesWorkbookAsync,
  inspect: inspectWorkbookAsync,
  evaluate: evaluateWorkbookAsync,
};

export async function terminatePool(): Promise<void> {
  if (pool) {
    await pool.terminate();
  }
}
