import { XLSXFormatError } from "./errors";
import { colIndexToLetters } from "./ooxml/cell-ref";
import { parseSharedStringsAsync, parseSharedStringsSync } from "./ooxml/shared-strings";
import { readSheetAsync, SheetXMLReader } from "./ooxml/sheet-reader";
import type { SheetReadContext } from "./ooxml/sheet-reader";
import {
  buildPackageMetaFiles,
  encodeCellXML,
  validateSheetName,
  XMLChunkBuffer,
} from "./ooxml/sheet-writer";
import { parseStyles, parseStylesAsync, StylesBuilder } from "./ooxml/styles";
import { inspectWorkbook, inspectWorkbookAsync, resolveSheetMeta } from "./ooxml/workbook";
import {
  ColumnarCollector,
  createColumnProjection,
  materializeWasmRow,
} from "./parse/analytics";
import type { ColumnProjection } from "./parse/analytics";
import { createRowBuilder } from "./parse/row-builder";
import type { RowObjectBuilder } from "./parse/row-builder";
import { DEFAULT_SECURITY_LIMITS } from "./types";
import type {
  CellValue,
  EncodeCell,
  EncodeOptions,
  EncodeRow,
  ParseOptions,
  XLSXColumnarResult,
  XLSXInput,
  XLSXObjectRow,
  XLSXRow,
  XLSXRowCallback,
  XLSXStreamAsyncInput,
  XLSXStreamSyncInput,
  XLSXSyncRowCallback,
} from "./types";
import { escapeXMLText } from "./xml/entities";
import { getWasmEncoder, WASM_ENCODE_MAX_F64S } from "./xml/wasm-simd";
import type { WasmScannerState } from "./xml/wasm-simd";
import { deflateRawBlockAsync, getNodeZlib } from "./zip/deflate";
import { ZipReader } from "./zip/reader";
import { ZipStreamWriter } from "./zip/writer";

export interface PigzCompressedBlock {
  compData: Uint8Array;
  uncompSize: number;
  crc: number;
}

export type PigzBlockCompressor = (
  xmlBytes: Uint8Array,
  level: number,
  isFinal: boolean,
) => Promise<PigzCompressedBlock>;

let pigzCompressor: PigzBlockCompressor | null = null;
let pigzMaxInFlight = 4;

/** Register an optional worker-pool raw DEFLATE block compressor (used by Node/Bun `threads.ts`). */
export function registerPigzCompressor(
  fn: PigzBlockCompressor | null,
  maxInFlight = 4,
): void {
  pigzCompressor = fn;
  pigzMaxInFlight = Math.max(1, maxInFlight);
}

const DEFAULT_COLUMNAR_BATCH_SIZE = 4096;
const PIGZ_BLOCK_BYTES = 256 * 1024;

function toUint8Array(input: XLSXInput): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function openSyncZip(input: XLSXStreamSyncInput, limits: Required<NonNullable<ParseOptions["limits"]>>): ZipReader {
  if (typeof input === "string") {
    return ZipReader.openFileSync(input, limits);
  }
  return new ZipReader(toUint8Array(input), limits);
}

async function openAsyncZip(
  input: XLSXStreamAsyncInput,
  limits: Required<NonNullable<ParseOptions["limits"]>>,
): Promise<ZipReader> {
  if (typeof input === "string") {
    return ZipReader.openFileSync(input, limits);
  }
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    return ZipReader.openBlobAsync(input, limits);
  }
  return new ZipReader(toUint8Array(input as XLSXInput), limits);
}

function isThenable(value: unknown): value is PromiseLike<boolean | void> {
  return (
    value !== null &&
    typeof value === "object" &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function toHeaderNames(cells: ReadonlyArray<CellValue>, len: number): Array<string> {
  const names = new Array<string>(len);
  const seen = new Map<string, number>();
  for (let i = 0; i < len; i++) {
    const raw = cells[i];
    const resolved =
      raw !== null && raw !== undefined && typeof raw === "object" && !(raw instanceof Date) && "value" in raw
        ? raw.value
        : raw;
    const base =
      resolved === null || resolved === undefined || resolved === ""
        ? `col_${i}`
        : resolved instanceof Date
          ? resolved.toISOString()
          : String(resolved);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    names[i] = count === 0 ? base : `${base}_${count}`;
  }
  return names;
}

interface StreamParsePipeline {
  reader: SheetXMLReader;
  flushFinal: () => void;
  isStopped: () => boolean;
}

function buildStreamPipeline<T>(
  zip: ZipReader,
  target: string,
  sharedStrings: ReadonlyArray<string>,
  styles: ReturnType<typeof parseStyles>,
  date1904: boolean,
  options: ParseOptions,
  emitItem: (item: T, index: number) => boolean | void,
): StreamParsePipeline {
  const headerOpt = options.header ?? true;
  const layout = options.layout ?? "rows";
  const isColumnar = layout === "columns";
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_COLUMNAR_BATCH_SIZE);
  const skip = Math.max(0, options.skip ?? 0);
  const limit = options.limit;
  const datesMode = options.dates ?? "date";
  const includeFormulas = options.formulas ?? false;
  const useWASM = options.useWASM ?? "auto";
  const columnsOpt = options.columns;

  let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
  let projection: ColumnProjection | null =
    headers && columnsOpt ? createColumnProjection(headers, columnsOpt) : null;
  let keepMask: Uint8Array | null = projection ? projection.keepMask : null;
  let numericKeepSet: Set<number> | null = null;
  let ctxKeepMask: Uint8Array | null = keepMask;

  if (headerOpt === false && columnsOpt) {
    numericKeepSet = new Set<number>();
    let maxIdx = -1;
    for (const c of columnsOpt) {
      if (typeof c === "number" && c >= 0) {
        numericKeepSet.add(c);
        if (c > maxIdx) {maxIdx = c;}
      }
    }
    ctxKeepMask = new Uint8Array(Math.max(0, maxIdx + 1));
    for (const idx of numericKeepSet) {ctxKeepMask[idx] = 1;}
  }

  let rowBuilder: RowObjectBuilder | null =
    !isColumnar && headerOpt !== false && headers
      ? createRowBuilder(projection ? projection.names : headers)
      : null;

  const collector = isColumnar ? new ColumnarCollector(headerOpt !== false) : null;
  if (collector) {
    if (headers && headerOpt !== false) {
      collector.initHeaders(headers, projection);
    } else if (headerOpt === false && numericKeepSet && columnsOpt && ctxKeepMask) {
      const src = new Int32Array(columnsOpt.length);
      const names = new Array<string>(columnsOpt.length);
      let maxIdx = -1;
      for (let i = 0; i < columnsOpt.length; i++) {
        const c = columnsOpt[i]!;
        const idx = typeof c === "number" && c >= 0 ? c : -1;
        src[i] = idx;
        names[i] = `col_${i}`;
        if (idx > maxIdx) {maxIdx = idx;}
      }
      collector.initHeaders(names, {
        names,
        sourceIndices: src,
        keepMask: ctxKeepMask,
        maxSourceIndex: maxIdx,
      });
    }
    collector.resetBatch(batchSize);
  }

  let needHeaderFromFirstRow = headerOpt === true;
  let skipped = 0;
  let emittedRows = 0;
  let batchIndex = 0;
  let stopped = false;
  const wasmRowScratch: Array<CellValue> = [];

  const flushCollectorBatch = (): boolean => {
    if (!collector || collector.rowCount === 0) {return !stopped;}
    const out = collector.finish() as T;
    collector.resetBatch(batchSize);
    const cont = emitItem(out, batchIndex++);
    if (cont === false) {
      stopped = true;
      return false;
    }
    return true;
  };

  const emitSingleRow = (rowCells: Array<CellValue>, rowLen: number): boolean => {
    let record: T;
    if (rowBuilder) {
      if (projection) {
        const src = projection.sourceIndices;
        const projected = new Array<CellValue>(src.length);
        for (let i = 0; i < src.length; i++) {
          const idx = src[i]!;
          projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
        }
        record = rowBuilder(projected) as T;
      } else {
        record = rowBuilder(rowCells) as T;
      }
    } else if (numericKeepSet && columnsOpt) {
      const projected = new Array<CellValue>(columnsOpt.length);
      for (let i = 0; i < columnsOpt.length; i++) {
        const c = columnsOpt[i]!;
        const idx = typeof c === "number" ? c : -1;
        projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
      }
      record = projected as T;
    } else {
      const copy = new Array<CellValue>(rowLen);
      for (let i = 0; i < rowLen; i++) {copy[i] = rowCells[i] ?? null;}
      record = copy as T;
    }
    const idx = emittedRows++;
    const cont = emitItem(record, idx);
    if (cont === false || (limit !== undefined && emittedRows >= limit)) {
      stopped = true;
      return false;
    }
    return true;
  };

  const sheetCtx: SheetReadContext = {
    zip,
    target,
    sharedStrings,
    styles,
    date1904,
    datesMode,
    includeFormulas,
    includeMetadata: false,
    useWASM,
    keepMask: ctxKeepMask,
    awaitingHeader: needHeaderFromFirstRow,
    shouldKeepCol: (colIdx) => {
      if (needHeaderFromFirstRow) {return true;}
      if (keepMask) {return colIdx < keepMask.length && keepMask[colIdx] === 1;}
      if (numericKeepSet) {return numericKeepSet.has(colIdx);}
      return true;
    },
    onWasmBatch: (wasm: WasmScannerState, numRows: number): boolean => {
      if (stopped) {return false;}
      if (collector) {
        let startRow = 0;
        while (startRow < numRows && !stopped) {
          const limLeft = limit !== undefined ? Math.max(0, limit - emittedRows) : Infinity;
          if (limLeft === 0) {
            stopped = true;
            break;
          }
          const roomInBatch = Math.max(1, batchSize - collector.rowCount);
          const stepLimit = Math.min(limLeft, roomInBatch);
          const res = collector.pushWasmBatch(
            wasm,
            numRows,
            sharedStrings,
            date1904,
            datesMode,
            Math.max(0, skip - skipped),
            stepLimit,
            startRow,
          );
          skipped += res.skipped;
          emittedRows += res.emitted;
          startRow = res.consumedRows;

          if (collector.rowCount >= batchSize) {
            if (!flushCollectorBatch()) {return false;}
          }
          if (limit !== undefined && emittedRows >= limit) {
            stopped = true;
            break;
          }
          if (!res.stopped) {break;}
        }
        return !stopped;
      }

      // Row-mode WASM fast path: materialize each row from WASM tape directly to emitItem
      for (let r = 0; r < numRows && !stopped; r++) {
        const rawLen = materializeWasmRow(
          wasm,
          r,
          sharedStrings,
          date1904,
          datesMode,
          wasmRowScratch,
        );
        if (rawLen < 0) {continue;}
        if (skipped < skip) {
          skipped++;
          continue;
        }
        if (limit !== undefined && emittedRows >= limit) {
          stopped = true;
          return false;
        }
        if (!emitSingleRow(wasmRowScratch, rawLen)) {return false;}
      }
      return !stopped;
    },
    onRow: (rowCells, rowLen) => {
      if (stopped) {return false;}
      if (needHeaderFromFirstRow) {
        needHeaderFromFirstRow = false;
        sheetCtx.awaitingHeader = false;
        headers = toHeaderNames(rowCells, rowLen);
        if (columnsOpt) {
          projection = createColumnProjection(headers, columnsOpt);
          keepMask = projection.keepMask;
          sheetCtx.keepMask = keepMask;
        }
        if (collector) {
          collector.initHeaders(headers, projection);
          collector.resetBatch(batchSize);
        } else {
          rowBuilder = createRowBuilder(projection ? projection.names : headers);
        }
        if (limit === 0) {
          stopped = true;
          return false;
        }
        return;
      }
      if (skipped < skip) {
        skipped++;
        return;
      }
      if (limit !== undefined && emittedRows >= limit) {
        stopped = true;
        return false;
      }
      if (collector) {
        collector.pushRow(rowCells, rowLen);
        emittedRows++;
        if (collector.rowCount >= batchSize) {
          if (!flushCollectorBatch()) {return false;}
        }
        if (limit !== undefined && emittedRows >= limit) {
          stopped = true;
          return false;
        }
        return;
      }
      return emitSingleRow(rowCells, rowLen);
    },
  };

  const reader = new SheetXMLReader(sheetCtx);
  return {
    reader,
    flushFinal: () => {
      if (collector && !stopped) {
        flushCollectorBatch();
      }
    },
    isStopped: () => stopped,
  };
}

function* parseSyncGenerator<T>(
  input: XLSXStreamSyncInput,
  options: ParseOptions,
): IterableIterator<T> {
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options.limits };
  const zip = openSyncZip(input, limits);
  try {
    const pkg = inspectWorkbook(zip);
    const sheetMeta = resolveSheetMeta(pkg.info, options.sheet);
    const styles = parseStyles(zip, pkg.stylesPath);
    const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings);
    const entry = zip.getEntry(sheetMeta.target);
    if (!entry) {
      throw new XLSXFormatError(`Missing worksheet entry: ${sheetMeta.target}`);
    }

    const batch: Array<T> = [];
    const pipeline = buildStreamPipeline<T>(
      zip,
      sheetMeta.target,
      sharedStrings,
      styles,
      pkg.info.date1904,
      options,
      (item) => {
        batch.push(item);
      },
    );

    let stopped = false;
    for (const chunk of zip.streamEntrySyncChunks(sheetMeta.target)) {
      const cont = pipeline.reader.push(chunk);
      if (batch.length > 0) {
        for (let i = 0; i < batch.length; i++) {
          yield batch[i]!;
        }
        batch.length = 0;
      }
      if (!cont || pipeline.isStopped()) {
        stopped = true;
        break;
      }
    }
    if (!stopped) {
      pipeline.reader.finish();
    }
    pipeline.flushFinal();
    for (let i = 0; i < batch.length; i++) {
      yield batch[i]!;
    }
  } finally {
    zip.close();
  }
}

function parseSyncCallback<T>(
  input: XLSXStreamSyncInput,
  options: ParseOptions,
  callback: XLSXSyncRowCallback<T>,
): void {
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options.limits };
  const zip = openSyncZip(input, limits);
  try {
    const pkg = inspectWorkbook(zip);
    const sheetMeta = resolveSheetMeta(pkg.info, options.sheet);
    const styles = parseStyles(zip, pkg.stylesPath);
    const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings);

    const pipeline = buildStreamPipeline<T>(
      zip,
      sheetMeta.target,
      sharedStrings,
      styles,
      pkg.info.date1904,
      options,
      (item, idx) => callback(item, idx),
    );

    let stopped = false;
    const found = zip.streamEntrySync(sheetMeta.target, (chunk) => {
      const cont = pipeline.reader.push(chunk);
      if (!cont || pipeline.isStopped()) {
        stopped = true;
        return false;
      }
      return true;
    });
    if (!found) {
      throw new XLSXFormatError(`Missing worksheet entry: ${sheetMeta.target}`);
    }
    if (!stopped) {
      pipeline.reader.finish();
    }
    pipeline.flushFinal();
  } finally {
    zip.close();
  }
}

/**
 * Constant-memory synchronous streaming reader over an XLSX buffer or file path.
 * Supports generator iteration and `supacsv`-style callback mode, plus `layout: "columns"` batching.
 */
export function parseSync(
  input: XLSXStreamSyncInput,
  options: ParseOptions & { layout: "columns" },
): IterableIterator<XLSXColumnarResult>;
export function parseSync<T = XLSXRow>(
  input: XLSXStreamSyncInput,
  options: ParseOptions & { header: false },
): IterableIterator<T>;
export function parseSync<T = XLSXObjectRow>(
  input: XLSXStreamSyncInput,
  options?: ParseOptions,
): IterableIterator<T>;
export function parseSync<T = XLSXObjectRow>(
  input: XLSXStreamSyncInput,
  callback: XLSXSyncRowCallback<T>,
): void;
export function parseSync(
  input: XLSXStreamSyncInput,
  options: ParseOptions & { layout: "columns" },
  callback: XLSXSyncRowCallback<XLSXColumnarResult>,
): void;
export function parseSync<T = XLSXRow>(
  input: XLSXStreamSyncInput,
  options: ParseOptions & { header: false },
  callback: XLSXSyncRowCallback<T>,
): void;
export function parseSync<T = XLSXObjectRow>(
  input: XLSXStreamSyncInput,
  options: ParseOptions,
  callback: XLSXSyncRowCallback<T>,
): void;
export function parseSync<T = unknown>(
  input: XLSXStreamSyncInput,
  optionsOrCallback?: ParseOptions | XLSXSyncRowCallback<T>,
  callback?: XLSXSyncRowCallback<T>,
): IterableIterator<T> | void {
  const opts = typeof optionsOrCallback === "function" ? {} : (optionsOrCallback ?? {});
  const cb = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
  if (cb) {
    parseSyncCallback(input, opts, cb);
    return;
  }
  return parseSyncGenerator<T>(input, opts);
}

interface StreamErrorHolder {
  error: Error | null;
}

async function parseAsyncCallback<T>(
  input: XLSXStreamAsyncInput,
  options: ParseOptions,
  callback: XLSXRowCallback<T>,
): Promise<void> {
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options.limits };
  const signal = options.signal;
  const zip = await openAsyncZip(input, limits);
  try {
    const pkg = await inspectWorkbookAsync(zip);
    const sheetMeta = resolveSheetMeta(pkg.info, options.sheet);
    const styles = await parseStylesAsync(zip, pkg.stylesPath);
    const sharedStrings = await parseSharedStringsAsync(
      zip,
      pkg.sharedStringsPath,
      limits.maxSharedStrings,
    );

    const pendingAsync: Array<{ item: T; idx: number }> = [];
    let asyncMode = false;
    let firstPendingPromise: PromiseLike<boolean | void> | null = null;
    let stopped = false;

    const pipeline = buildStreamPipeline<T>(
      zip,
      sheetMeta.target,
      sharedStrings,
      styles,
      pkg.info.date1904,
      options,
      (item, idx) => {
        if (stopped || signal?.aborted) {
          stopped = true;
          return false;
        }
        if (asyncMode) {
          pendingAsync.push({ item, idx });
          return true;
        }
        const res = callback(item, idx);
        if (res === false) {
          stopped = true;
          return false;
        }
        if (isThenable(res)) {
          asyncMode = true;
          firstPendingPromise = res;
        }
        return true;
      },
    );

    const drainAsyncCallbacks = async (): Promise<boolean> => {
      if (firstPendingPromise) {
        const p = firstPendingPromise;
        firstPendingPromise = null;
        const r = await p;
        if (r === false) {
          stopped = true;
          pendingAsync.length = 0;
          return false;
        }
      }
      if (pendingAsync.length > 0) {
        const items = pendingAsync.splice(0, pendingAsync.length);
        for (let i = 0; i < items.length; i++) {
          if (stopped || signal?.aborted) {
            stopped = true;
            return false;
          }
          const entry = items[i]!;
          const r = await callback(entry.item, entry.idx);
          if (r === false) {
            stopped = true;
            return false;
          }
        }
      }
      return !stopped && !signal?.aborted;
    };

    const found = await zip.streamEntryAsync(sheetMeta.target, async (chunk) => {
      if (stopped || signal?.aborted) {return false;}
      const cont = pipeline.reader.push(chunk);
      if (firstPendingPromise !== null || pendingAsync.length > 0) {
        const ok = await drainAsyncCallbacks();
        if (!ok) {return false;}
      }
      if (!cont || pipeline.isStopped()) {
        stopped = true;
        return false;
      }
      return true;
    });
    if (!found) {
      throw new XLSXFormatError(`Missing worksheet entry: ${sheetMeta.target}`);
    }
    if (!stopped && !signal?.aborted) {
      pipeline.reader.finish();
      pipeline.flushFinal();
      if (firstPendingPromise !== null || pendingAsync.length > 0) {
        await drainAsyncCallbacks();
      }
    }
  } finally {
    zip.close();
  }
}

async function* parseAsyncGenerator<T>(
  input: XLSXStreamAsyncInput,
  options: ParseOptions,
): AsyncIterableIterator<T> {
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options.limits };
  const signal = options.signal;
  const zip = await openAsyncZip(input, limits);

  let queue: Array<T> = [];
  let resolveWaiter: (() => void) | null = null;
  let resolveDrain: (() => void) | null = null;
  let doneFlag = false;
  let closedByConsumer = false;
  const errHolder: StreamErrorHolder = { error: null };

  const notify = (): void => {
    if (resolveWaiter) {
      const fn = resolveWaiter;
      resolveWaiter = null;
      fn();
    }
  };
  const notifyDrain = (): void => {
    if (resolveDrain) {
      const fn = resolveDrain;
      resolveDrain = null;
      fn();
    }
  };

  try {
    const pkg = await inspectWorkbookAsync(zip);
    const sheetMeta = resolveSheetMeta(pkg.info, options.sheet);
    const styles = await parseStylesAsync(zip, pkg.stylesPath);
    const sharedStrings = await parseSharedStringsAsync(
      zip,
      pkg.sharedStringsPath,
      limits.maxSharedStrings,
    );

    const pipeline = buildStreamPipeline<T>(
      zip,
      sheetMeta.target,
      sharedStrings,
      styles,
      pkg.info.date1904,
      options,
      (item) => {
        if (closedByConsumer || signal?.aborted) {return false;}
        queue.push(item);
        return true;
      },
    );

    const inflatePromise = (async () => {
      try {
        const found = await zip.streamEntryAsync(sheetMeta.target, async (chunk) => {
          if (closedByConsumer || signal?.aborted) {return false;}
          const cont = pipeline.reader.push(chunk);
          if (queue.length > 0 && !closedByConsumer) {
            notify();
            await new Promise<void>((r) => {
              resolveDrain = r;
            });
          }
          return cont && !pipeline.isStopped() && !closedByConsumer && !signal?.aborted;
        });
        if (!found) {
          throw new XLSXFormatError(`Missing worksheet entry: ${sheetMeta.target}`);
        }
        if (!closedByConsumer && !signal?.aborted) {
          pipeline.reader.finish();
          pipeline.flushFinal();
        }
      } catch (error) {
        errHolder.error = error instanceof Error ? error : new Error(String(error));
      } finally {
        doneFlag = true;
        notify();
      }
    })();

    try {
      while (!doneFlag || queue.length > 0) {
        if (signal?.aborted) {break;}
        if (queue.length === 0) {
          notifyDrain();
          if (doneFlag) {break;}
          await new Promise<void>((r) => {
            resolveWaiter = r;
          });
        }
        if (queue.length > 0) {
          const batch = queue;
          queue = [];
          for (let i = 0; i < batch.length; i++) {
            yield batch[i]!;
            if (signal?.aborted) {break;}
          }
          notifyDrain();
        }
      }
    } finally {
      closedByConsumer = true;
      notifyDrain();
      await inflatePromise;
    }
    if (errHolder.error) {throw errHolder.error;}
  } finally {
    zip.close();
  }
}

/**
 * Constant-memory async streaming reader over an XLSX buffer, `Blob`, or file path.
 * Supports async iteration and `supacsv`-style callback mode, plus `layout: "columns"` batching.
 */
export function parse(
  input: XLSXStreamAsyncInput,
  options: ParseOptions & { layout: "columns" },
): AsyncIterableIterator<XLSXColumnarResult>;
export function parse<T = XLSXRow>(
  input: XLSXStreamAsyncInput,
  options: ParseOptions & { header: false },
): AsyncIterableIterator<T>;
export function parse<T = XLSXObjectRow>(
  input: XLSXStreamAsyncInput,
  options?: ParseOptions,
): AsyncIterableIterator<T>;
export function parse<T = XLSXObjectRow>(
  input: XLSXStreamAsyncInput,
  callback: XLSXRowCallback<T>,
): Promise<void>;
export function parse(
  input: XLSXStreamAsyncInput,
  options: ParseOptions & { layout: "columns" },
  callback: XLSXRowCallback<XLSXColumnarResult>,
): Promise<void>;
export function parse<T = XLSXRow>(
  input: XLSXStreamAsyncInput,
  options: ParseOptions & { header: false },
  callback: XLSXRowCallback<T>,
): Promise<void>;
export function parse<T = XLSXObjectRow>(
  input: XLSXStreamAsyncInput,
  options: ParseOptions,
  callback: XLSXRowCallback<T>,
): Promise<void>;
export function parse<T = unknown>(
  input: XLSXStreamAsyncInput,
  optionsOrCallback?: ParseOptions | XLSXRowCallback<T>,
  callback?: XLSXRowCallback<T>,
): AsyncIterableIterator<T> | Promise<void> {
  const opts = typeof optionsOrCallback === "function" ? {} : (optionsOrCallback ?? {});
  const cb = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
  if (cb) {
    return parseAsyncCallback(input, opts, cb);
  }
  return parseAsyncGenerator<T>(input, opts);
}

function isColumnarStreamInput(
  value:
    | Iterable<EncodeRow>
    | AsyncIterable<EncodeRow>
    | Record<string, Float64Array | ReadonlyArray<EncodeCell>>,
): value is Record<string, Float64Array | ReadonlyArray<EncodeCell>> {
  if (value === null || typeof value !== "object") {return false;}
  if (Array.isArray(value)) {return false;}
  if (Symbol.iterator in value || Symbol.asyncIterator in value) {return false;}
  const keys = Object.keys(value);
  if (keys.length === 0) {return false;}
  const first = (value as Record<string, unknown>)[keys[0]!];
  return Array.isArray(first) || first instanceof Float64Array;
}

/**
 * Constant-memory streaming XLSX encoder yielding Uint8Array ZIP chunks.
 * Accepts row iterables, async iterables, or columnar `{ col: Float64Array | EncodeCell[] }` maps.
 */
export async function* bytes(
  rows:
    | Iterable<EncodeRow>
    | AsyncIterable<EncodeRow>
    | Record<string, Float64Array | ReadonlyArray<EncodeCell>>,
  options?: EncodeOptions,
): AsyncGenerator<Uint8Array, void, undefined> {
  const outChunks: Array<Uint8Array> = [];
  const writer = createWriterInternal((c) => outChunks.push(c), options);
  const sheetName = options?.sheetName ?? "Sheet1";
  await writer.beginSheet(sheetName, {
    header: options?.header,
    colWidths: options?.colWidths,
    freezePane: options?.freezePane,
    autoFilter: options?.autoFilter,
    merges: options?.merges,
  });

  if (isColumnarStreamInput(rows)) {
    await writer.writeColumns(rows);
    if (outChunks.length > 0) {
      for (const c of outChunks) {yield c;}
      outChunks.length = 0;
    }
  } else if (Symbol.iterator in rows && typeof rows[Symbol.iterator] === "function") {
    for (const row of rows) {
      if (options?.signal?.aborted) {break;}
      const needsDrain = writer.writeRowSync(row);
      if (outChunks.length > 0) {
        for (const c of outChunks) {yield c;}
        outChunks.length = 0;
      }
      if (needsDrain) {
        await writer.drain();
        if (outChunks.length > 0) {
          for (const c of outChunks) {yield c;}
          outChunks.length = 0;
        }
      }
    }
  } else {
    for await (const row of rows) {
      if (options?.signal?.aborted) {break;}
      await writer.writeRow(row);
      if (outChunks.length > 0) {
        for (const c of outChunks) {yield c;}
        outChunks.length = 0;
      }
    }
  }

  await writer.close();
  for (const c of outChunks) {yield c;}
}

export interface StreamingSheetOptions {
  header?: boolean | ReadonlyArray<string>;
  colWidths?: EncodeOptions["colWidths"];
  freezePane?: EncodeOptions["freezePane"];
  autoFilter?: EncodeOptions["autoFilter"];
  merges?: EncodeOptions["merges"];
}

export interface StreamingWorkbookWriter {
  beginSheet: (name: string, sheetOptions?: StreamingSheetOptions) => Promise<void>;
  writeRow: (row: EncodeRow) => Promise<void>;
  writeRows: (rows: Iterable<EncodeRow>) => Promise<void>;
  writeColumns: (cols: Record<string, Float64Array | ReadonlyArray<EncodeCell>>) => Promise<void>;
  close: () => Promise<void>;
}

interface InternalStreamingWorkbookWriter extends StreamingWorkbookWriter {
  writeRowSync: (row: EncodeRow) => boolean;
  drain: () => Promise<void>;
}

function createWriterInternal(
  onChunk: (chunk: Uint8Array) => void,
  options?: EncodeOptions,
): InternalStreamingWorkbookWriter {
  const date1904 = options?.date1904 ?? false;
  const compressionLevel = options?.compressionLevel ?? 1;
  const styles = new StylesBuilder();
  const zip = new ZipStreamWriter({
    compressionLevel,
    forceZip64: options?.forceZip64 ?? false,
    onChunk,
  });

  const activeCompressor: PigzBlockCompressor | null =
    pigzCompressor ??
    (compressionLevel > 0 && getNodeZlib()?.deflateRaw !== undefined && getNodeZlib()?.constants !== undefined
      ? deflateRawBlockAsync
      : null);
  const usePigz = activeCompressor !== null && compressionLevel > 0;
  const maxInFlight = pigzCompressor ? pigzMaxInFlight : 4;
  const pigzBufferPool: Array<Uint8Array> = [];
  let needsDrain = false;
  const sheetNames: Array<string> = [];
  let activeSheet: {
    xmlBuf: XMLChunkBuffer;
    rowIdx: number;
    maxCols: number;
    headerKeys: Array<string> | null;
    headerPending: boolean | ReadonlyArray<string>;
    autoFilter?: string | boolean;
    merges?: ReadonlyArray<string>;
    pigzPendingXml: Uint8Array | null;
    pigzInFlight: Array<Promise<PigzCompressedBlock>>;
  } | null = null;

  const recyclePigzBuf = (view: Uint8Array): void => {
    if (
      !pigzCompressor &&
      view.buffer.byteLength === PIGZ_BLOCK_BYTES &&
      pigzBufferPool.length < maxInFlight + 2
    ) {
      pigzBufferPool.push(new Uint8Array(view.buffer));
    }
  };

  const dispatchPigzBlock = (xmlView: Uint8Array, isFinal: boolean): void => {
    const s = activeSheet!;
    const comp = activeCompressor!;
    const p = comp(xmlView, compressionLevel, isFinal).then((block) => {
      recyclePigzBuf(xmlView);
      return block;
    });
    s.pigzInFlight.push(p);
    if (s.pigzInFlight.length >= maxInFlight) {
      needsDrain = true;
    }
  };

  const drainPigz = async (drainAll: boolean): Promise<void> => {
    const s = activeSheet;
    if (!s) {return;}
    const target = drainAll ? 0 : Math.max(0, maxInFlight - 1);
    while (s.pigzInFlight.length > target) {
      const nextPromise = s.pigzInFlight.shift()!;
      const block = await nextPromise;
      zip.writePrecompressedStreamChunk(block.compData, block.uncompSize, block.crc);
    }
    if (s.pigzInFlight.length < maxInFlight) {
      needsDrain = false;
    }
  };

  const flushActiveSheet = async (): Promise<void> => {
    if (!activeSheet) {return;}
    const s = activeSheet;
    const out = s.xmlBuf;
    out.writeAscii("</sheetData>");
    if (s.autoFilter) {
      const afRef =
        typeof s.autoFilter === "string"
          ? s.autoFilter
          : `A1:${colIndexToLetters(Math.max(0, s.maxCols - 1))}${Math.max(1, s.rowIdx)}`;
      out.writeUtf8(`<autoFilter ref="${escapeXMLText(afRef, false)}"/>`);
    }
    if (s.merges && s.merges.length > 0) {
      out.writeAscii(`<mergeCells count="${s.merges.length}">`);
      for (const m of s.merges) {
        out.writeUtf8(`<mergeCell ref="${escapeXMLText(m, false)}"/>`);
      }
      out.writeAscii("</mergeCells>");
    }
    out.writeAscii("</worksheet>");
    out.flush();

    if (usePigz) {
      const finalBlock = s.pigzPendingXml ?? new Uint8Array(0);
      s.pigzPendingXml = null;
      dispatchPigzBlock(finalBlock, true);
      await drainPigz(true);
    }
    await zip.endStreamEntry();
    needsDrain = false;
    activeSheet = null;
  };

  const writeArrayRow = (row: ReadonlyArray<EncodeCell>): void => {
    const s = activeSheet!;
    if (row.length > s.maxCols) {s.maxCols = row.length;}
    s.xmlBuf.writeAscii('<row r="');
    s.xmlBuf.writeUint(s.rowIdx + 1);
    s.xmlBuf.writeAscii('">');
    for (let c = 0; c < row.length; c++) {
      encodeCellXML(s.xmlBuf, s.rowIdx, c, row[c] ?? null, date1904, styles, null, 0);
    }
    s.xmlBuf.writeAscii("</row>");
    s.rowIdx++;
  };

  const beginSheetSync = async (name: string, sheetOptions?: StreamingSheetOptions): Promise<void> => {
    validateSheetName(name);
    const lowerName = name.toLowerCase();
    for (const existing of sheetNames) {
      if (existing.toLowerCase() === lowerName) {
        throw new XLSXFormatError(`Duplicate worksheet name: ${JSON.stringify(name)}`);
      }
    }
    await flushActiveSheet();
    const sheetIdx = sheetNames.length + 1;
    sheetNames.push(name);
    await zip.beginStreamEntry(`xl/worksheets/sheet${sheetIdx}.xml`, {
      precompressed: usePigz,
    });

    const xmlBuf = new XMLChunkBuffer(
      (chunk) => {
        if (usePigz) {
          const s = activeSheet!;
          if (s.pigzPendingXml !== null) {
            dispatchPigzBlock(s.pigzPendingXml, false);
          }
          s.pigzPendingXml = chunk;
        } else if (!zip.writeStreamChunk(chunk)) {
          needsDrain = true;
        }
      },
      usePigz ? PIGZ_BLOCK_BYTES : 128 * 1024,
      usePigz && !pigzCompressor ? { bufferPool: pigzBufferPool } : undefined,
    );

    const headerPending = sheetOptions?.header ?? options?.header ?? true;
    const headerKeys: Array<string> | null = Array.isArray(headerPending)
      ? Array.from(headerPending)
      : null;

    activeSheet = {
      xmlBuf,
      rowIdx: 0,
      maxCols: 0,
      headerKeys,
      headerPending,
      autoFilter: sheetOptions?.autoFilter,
      merges: sheetOptions?.merges,
      pigzPendingXml: null,
      pigzInFlight: [],
    };

    xmlBuf.writeAscii('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n');
    xmlBuf.writeAscii(
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    );
    if (sheetOptions?.freezePane && (sheetOptions.freezePane.row > 0 || sheetOptions.freezePane.col > 0)) {
      const fp = sheetOptions.freezePane;
      const tl = `${colIndexToLetters(fp.col)}${fp.row + 1}`;
      xmlBuf.writeAscii(
        `<sheetViews><sheetView workbookViewId="0"><pane${
          fp.col > 0 ? ` xSplit="${fp.col}"` : ""
        }${fp.row > 0 ? ` ySplit="${fp.row}"` : ""} topLeftCell="${tl}" state="frozen"/></sheetView></sheetViews>`,
      );
    }
    if (sheetOptions?.colWidths && sheetOptions.colWidths.length > 0) {
      xmlBuf.writeAscii("<cols>");
      for (let i = 0; i < sheetOptions.colWidths.length; i++) {
        const cw = sheetOptions.colWidths[i]!;
        if (typeof cw === "number") {
          xmlBuf.writeAscii(`<col min="${i + 1}" max="${i + 1}" width="${cw}" customWidth="1"/>`);
        } else {
          xmlBuf.writeAscii(`<col min="${cw.min}" max="${cw.max}" width="${cw.width}" customWidth="1"/>`);
        }
      }
      xmlBuf.writeAscii("</cols>");
    }
    xmlBuf.writeAscii("<sheetData>");

    if (headerKeys) {
      writeArrayRow(headerKeys);
    }
  };

  const writeRowSync = (row: EncodeRow): boolean => {
    const s = activeSheet!;
    if (Array.isArray(row)) {
      writeArrayRow(row);
      return needsDrain;
    }
    const obj = row as Record<string, EncodeCell>;
    if (!s.headerKeys) {
      const keys = Object.keys(obj);
      if (keys.length === 0) {
        return needsDrain;
      }
      s.headerKeys = keys;
      if (s.headerPending !== false) {
        writeArrayRow(s.headerKeys);
      }
    }
    const keys = s.headerKeys;
    if (keys.length > s.maxCols) {s.maxCols = keys.length;}
    s.xmlBuf.writeAscii('<row r="');
    s.xmlBuf.writeUint(s.rowIdx + 1);
    s.xmlBuf.writeAscii('">');
    for (let c = 0; c < keys.length; c++) {
      const k = keys[c]!;
      const cell = Object.hasOwn(obj, k) ? obj[k]! : null;
      encodeCellXML(s.xmlBuf, s.rowIdx, c, cell, date1904, styles, null, 0);
    }
    s.xmlBuf.writeAscii("</row>");
    s.rowIdx++;
    return needsDrain;
  };

  const drain = async (): Promise<void> => {
    if (!needsDrain) {return;}
    if (usePigz) {
      await drainPigz(false);
    } else {
      needsDrain = false;
      await zip.drainStream();
    }
  };

  return {
    beginSheet: beginSheetSync,
    writeRowSync,
    drain,
    async writeRow(row: EncodeRow): Promise<void> {
      if (!activeSheet) {
        await beginSheetSync(options?.sheetName ?? "Sheet1");
      }
      if (writeRowSync(row)) {
        await drain();
      }
    },
    async writeRows(rows: Iterable<EncodeRow>): Promise<void> {
      for (const row of rows) {
        if (!activeSheet) {
          await beginSheetSync(options?.sheetName ?? "Sheet1");
        }
        if (writeRowSync(row)) {
          await drain();
        }
      }
    },
    async writeColumns(
      cols: Record<string, Float64Array | ReadonlyArray<EncodeCell>>,
    ): Promise<void> {
      if (!activeSheet) {
        await beginSheetSync(options?.sheetName ?? "Sheet1");
      }
      const s = activeSheet!;
      const keys = Object.keys(cols);
      const numCols = keys.length;
      if (numCols === 0) {return;}

      if (!s.headerKeys) {
        s.headerKeys = keys;
        if (s.headerPending !== false) {
          writeArrayRow(keys);
          if (needsDrain) {await drain();}
        }
      }
      if (numCols > s.maxCols) {s.maxCols = numCols;}

      const vectors = new Array<Float64Array | ReadonlyArray<EncodeCell>>(numCols);
      let rowCount = 0;
      let allFloat64 = true;
      for (let c = 0; c < numCols; c++) {
        const v = cols[keys[c]!]!;
        vectors[c] = v;
        if (v.length > rowCount) {rowCount = v.length;}
        if (!(v instanceof Float64Array)) {allFloat64 = false;}
      }
      if (rowCount === 0) {return;}

      const wasmEnc = allFloat64 && numCols <= 16_384 ? getWasmEncoder() : null;
      if (wasmEnc && allFloat64) {
        const f64Cols = vectors as Array<Float64Array>;
        let uniformLen = true;
        for (let c = 0; c < numCols; c++) {
          if (f64Cols[c]!.length !== rowCount) {
            uniformLen = false;
            break;
          }
        }
        if (uniformLen) {
          const batchRows = Math.max(
            1,
            Math.min(8000, Math.floor(12_000 / numCols), Math.floor(WASM_ENCODE_MAX_F64S / numCols)),
          );
          for (let r = 0; r < rowCount; r += batchRows) {
            const count = Math.min(batchRows, rowCount - r);
            for (let c = 0; c < numCols; c++) {
              wasmEnc.valsF64.set(f64Cols[c]!.subarray(r, r + count), c * count);
            }
            const nBytes = wasmEnc.encodeNumericGrid(s.rowIdx, count, numCols, 1);
            s.xmlBuf.writeBytes(wasmEnc.outBytes.subarray(0, nBytes));
            s.rowIdx += count;
            if (needsDrain) {await drain();}
          }
          return;
        }
      }

      for (let r = 0; r < rowCount; r++) {
        s.xmlBuf.writeAscii('<row r="');
        s.xmlBuf.writeUint(s.rowIdx + 1);
        s.xmlBuf.writeAscii('">');
        for (let c = 0; c < numCols; c++) {
          const v = vectors[c]!;
          const cell = r < v.length ? (v[r] ?? null) : null;
          encodeCellXML(s.xmlBuf, s.rowIdx, c, cell, date1904, styles, null, 0);
        }
        s.xmlBuf.writeAscii("</row>");
        s.rowIdx++;
        if (needsDrain) {await drain();}
      }
    },
    async close(): Promise<void> {
      await flushActiveSheet();
      if (sheetNames.length === 0) {
        await beginSheetSync(options?.sheetName ?? "Sheet1");
        await flushActiveSheet();
      }
      const metaFiles = buildPackageMetaFiles(
        sheetNames.length,
        sheetNames,
        false,
        date1904,
        sheetNames.map(() => []),
      );
      for (const mf of metaFiles) {
        zip.writeEntry(mf.path, mf.data);
      }
      zip.writeEntry("xl/styles.xml", styles.buildXML());
      zip.finish();
    },
  };
}

/**
 * Constant-memory multi-sheet streaming XLSX writer emitting ZIP64-capable chunks.
 */
export function createWriter(
  onChunk: (chunk: Uint8Array) => void,
  options?: EncodeOptions,
): StreamingWorkbookWriter {
  return createWriterInternal(onChunk, options);
}

/** Async sheet-level columnar helper for async/worker paths. */
export async function parseColumnarAsync(
  input: XLSXInput,
  options?: ParseOptions,
): Promise<XLSXColumnarResult> {
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
  const zip = new ZipReader(toUint8Array(input), limits);
  const pkg = inspectWorkbook(zip);
  const sheetMeta = resolveSheetMeta(pkg.info, options?.sheet);
  const styles = parseStyles(zip, pkg.stylesPath);
  const sharedStrings = await parseSharedStringsAsync(
    zip,
    pkg.sharedStringsPath,
    limits.maxSharedStrings,
  );
  const headerOpt = options?.header ?? true;
  const collector = new ColumnarCollector(headerOpt !== false);
  const columnsOpt = options?.columns;
  const skip = Math.max(0, options?.skip ?? 0);
  const limit = options?.limit;
  let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
  let projection: ColumnProjection | null =
    headers && columnsOpt ? createColumnProjection(headers, columnsOpt) : null;
  if (headers && headerOpt !== false) {collector.initHeaders(headers, projection);}
  let needHeader = headerOpt === true;
  let skipped = 0;
  let emitted = 0;

  await readSheetAsync({
    zip,
    target: sheetMeta.target,
    sharedStrings,
    styles,
    date1904: pkg.info.date1904,
    datesMode: options?.dates ?? "date",
    includeFormulas: options?.formulas ?? false,
    includeMetadata: false,
    useWASM: options?.useWASM ?? "auto",
    onRow: (rowCells, rowLen) => {
      if (needHeader) {
        needHeader = false;
        headers = toHeaderNames(rowCells, rowLen);
        if (columnsOpt) {projection = createColumnProjection(headers, columnsOpt);}
        collector.initHeaders(headers, projection);
        if (limit === 0) {return false;}
        return;
      }
      if (skipped < skip) {
        skipped++;
        return;
      }
      if (limit !== undefined && emitted >= limit) {return false;}
      collector.pushRow(rowCells, rowLen);
      emitted++;
      if (limit !== undefined && emitted >= limit) {return false;}
    },
  });
  if (needHeader && headerOpt === true) {collector.initHeaders([], null);}
  return collector.finish() as XLSXColumnarResult;
}
