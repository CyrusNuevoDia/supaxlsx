import { constants as zlibConstants, deflateRawSync } from "node:zlib";
import type { TransferListItem } from "node:worker_threads";
import { parentPort } from "node:worker_threads";
import { bytes } from "../bytes";
import { XLSXFormatError } from "../errors";
import { SheetXMLReader } from "../ooxml/sheet-reader";
import { ColumnarCollector } from "../parse/analytics";
import { inspect, parse, parseWorkbook } from "../parse/index";
import { CellTapeBuilder } from "../parse/tape";
import type {
  CellValue,
  EncodeInput,
  EncodeOptions,
  ParseOptions,
  SecurityLimits,
  WorkbookParseOptions,
} from "../types";
import { WASM_ENCODE_MAX_F64S, getWasmEncoder } from "../xml/wasm-simd";
import { crc32, crc32Update } from "../zip/crc32";
import { inflateRawStreamChunks } from "../zip/deflate";

interface ParseXmlSlicePayload {
  sab: SharedArrayBuffer;
  start: number;
  end: number;
  xfIsDate: Uint8Array;
  sharedStrings: ReadonlyArray<string>;
  date1904: boolean;
  datesMode: "date" | "iso" | "serial";
  useWASM: boolean | "auto";
  layout: "rows" | "columns";
  hasHeaders: boolean;
  headers: Array<string> | null;
  names: Array<string> | null;
  sourceIndices: Int32Array | null;
  keepMask: Uint8Array | null;
  maxSourceIndex: number;
}

interface EncodeXmlDeflateSlicePayload {
  prefixBytes: Uint8Array | null;
  suffixBytes: Uint8Array | null;
  startXmlRow: number;
  numRows: number;
  colSlices: Array<Float64Array>;
  level: number;
  isFinal: boolean;
}

interface DeflateRawBlockPayload {
  xmlBytes: Uint8Array;
  level: number;
  isFinal: boolean;
}

interface ParseCompressedSheetToTapePayload {
  compressed: Uint8Array;
  method: number;
  expectedCrc: number;
  expectedSize: number;
  entryName: string;
  limits: Required<SecurityLimits>;
  xfIsDate: Uint8Array;
  sharedStrings: ReadonlyArray<string>;
  date1904: boolean;
  datesMode: "date" | "iso" | "serial";
  useWASM: boolean | "auto";
}

interface WorkerRequest {
  id: number;
  op:
    | "inspect"
    | "parse"
    | "parseWorkbook"
    | "bytes"
    | "parseXmlSlice"
    | "encodeXmlDeflateSlice"
    | "deflateRawBlock"
    | "parseCompressedSheetToTape";
  payload:
    | Uint8Array
    | EncodeInput
    | ParseXmlSlicePayload
    | EncodeXmlDeflateSlicePayload
    | DeflateRawBlockPayload
    | ParseCompressedSheetToTapePayload;
  options?: ParseOptions | WorkbookParseOptions | EncodeOptions;
}

interface WorkerTaskOutput {
  result: unknown;
  transfers: Array<TransferListItem>;
}

function handleParseXmlSlice(req: ParseXmlSlicePayload): WorkerTaskOutput {
  const slice = new Uint8Array(req.sab, req.start, req.end - req.start);
  const collector =
    req.layout === "columns" ? new ColumnarCollector(req.hasHeaders) : null;
  const rows: Array<Array<CellValue>> = [];
  const projection =
    req.names && req.sourceIndices
      ? {
          names: req.names,
          sourceIndices: req.sourceIndices,
          keepMask: req.keepMask ?? new Uint8Array(0),
          maxSourceIndex: req.maxSourceIndex,
        }
      : null;
  if (collector) {
    if (req.headers) {
      collector.initHeaders(req.headers, projection);
    } else if (projection) {
      collector.initHeaders(projection.names, projection);
    }
  }

  const reader = new SheetXMLReader({
    target: "",
    sharedStrings: req.sharedStrings,
    styles: { xfIsDate: req.xfIsDate, xfNumFmtIds: new Uint16Array(0) },
    date1904: req.date1904,
    datesMode: req.datesMode,
    includeFormulas: false,
    includeMetadata: false,
    useWASM: req.useWASM,
    keepMask: req.keepMask,
    awaitingHeader: false,
    onWasmBatch: collector
      ? (wasm, numRows) => {
          collector.pushWasmBatch(
            wasm,
            numRows,
            req.sharedStrings,
            req.date1904,
            req.datesMode,
            0,
            Infinity,
          );
        }
      : undefined,
    onRow: (rowCells, rowLen) => {
      if (collector) {
        collector.pushRow(rowCells, rowLen);
      } else if (projection) {
        const src = projection.sourceIndices;
        const projected = new Array<CellValue>(src.length);
        for (let i = 0; i < src.length; i++) {
          const idx = src[i]!;
          projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
        }
        rows.push(projected);
      } else {
        const copy = new Array<CellValue>(rowLen);
        for (let i = 0; i < rowLen; i++) {copy[i] = rowCells[i] ?? null;}
        rows.push(copy);
      }
    },
  });
  reader.enterSheetData();
  reader.push(slice);
  reader.finish();

  if (collector) {
    const out = collector.exportRawPartitions();
    const transfers: Array<TransferListItem> = [];
    for (const v of out.vectors) {
      if (v instanceof Float64Array) {
        transfers.push(v.buffer as ArrayBuffer);
      }
    }
    return { result: out, transfers };
  }
  return { result: rows, transfers: [] };
}

function handleEncodeXmlDeflateSlice(req: EncodeXmlDeflateSlicePayload): WorkerTaskOutput {
  const chunks: Array<Uint8Array> = [];
  if (req.prefixBytes && req.prefixBytes.length > 0) {
    chunks.push(req.prefixBytes);
  }

  const numCols = req.colSlices.length;
  const numRows = req.numRows;
  if (numRows > 0 && numCols > 0) {
    const wasmEnc = getWasmEncoder();
    if (!wasmEnc) {
      throw new Error("WASM encoder unavailable in worker");
    }
    const batchRows = Math.max(
      1,
      Math.min(8000, Math.floor(12_000 / numCols), Math.floor(WASM_ENCODE_MAX_F64S / numCols)),
    );
    let xmlRow = req.startXmlRow;
    for (let r = 0; r < numRows; r += batchRows) {
      const count = Math.min(batchRows, numRows - r);
      for (let c = 0; c < numCols; c++) {
        wasmEnc.valsF64.set(req.colSlices[c]!.subarray(r, r + count), c * count);
      }
      const nBytes = wasmEnc.encodeNumericGrid(xmlRow, count, numCols, 1);
      chunks.push(wasmEnc.outBytes.slice(0, nBytes));
      xmlRow += count;
    }
  }

  if (req.suffixBytes && req.suffixBytes.length > 0) {
    chunks.push(req.suffixBytes);
  }

  let total = 0;
  for (const c of chunks) {total += c.length;}
  const xmlBuf = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    xmlBuf.set(c, pos);
    pos += c.length;
  }

  const crc = crc32(xmlBuf);
  const compData = new Uint8Array(
    deflateRawSync(xmlBuf, {
      level: req.level,
      finishFlush: req.isFinal ? zlibConstants.Z_FINISH : zlibConstants.Z_SYNC_FLUSH,
    }),
  );
  return {
    result: { compData, uncompSize: total, crc },
    transfers: [compData.buffer],
  };
}

function handleDeflateRawBlock(req: DeflateRawBlockPayload): WorkerTaskOutput {
  const xmlBytes = req.xmlBytes;
  const crc = crc32(xmlBytes);
  const compData =
    req.level === 0
      ? xmlBytes
      : new Uint8Array(
          deflateRawSync(xmlBytes, {
            level: req.level,
            finishFlush: req.isFinal ? zlibConstants.Z_FINISH : zlibConstants.Z_SYNC_FLUSH,
          }),
        );
  return {
    result: { compData, uncompSize: xmlBytes.length, crc },
    transfers: [compData.buffer as ArrayBuffer],
  };
}

async function handleParseCompressedSheetToTape(
  req: ParseCompressedSheetToTapePayload,
): Promise<WorkerTaskOutput> {
  const datesAreSerial = req.datesMode === "serial";
  const builder = new CellTapeBuilder(4096, 32_768);
  const sstCount = req.sharedStrings.length;
  const reader = new SheetXMLReader({
    target: req.entryName,
    sharedStrings: req.sharedStrings,
    styles: { xfIsDate: req.xfIsDate, xfNumFmtIds: new Uint16Array(0) },
    date1904: req.date1904,
    datesMode: req.datesMode,
    includeFormulas: false,
    includeMetadata: false,
    useWASM: req.useWASM,
    onWasmBatch: (wasm, numRows) => {
      builder.pushWasmBatch(wasm, numRows, datesAreSerial);
    },
    onRow: (rowCells, rowLen) => {
      builder.pushRow(rowCells, rowLen, sstCount);
    },
  });

  let crc = 0;
  let outLen = 0;
  const onChunk = (chunk: Uint8Array): boolean => {
    outLen += chunk.length;
    crc = crc32Update(crc, chunk);
    return reader.push(chunk);
  };

  if (req.method === 0) {
    const SLICE = 256 * 1024;
    for (let off = 0; off < req.compressed.length; off += SLICE) {
      if (!onChunk(req.compressed.subarray(off, Math.min(off + SLICE, req.compressed.length)))) {
        break;
      }
    }
  } else if (req.method === 8) {
    await inflateRawStreamChunks(
      req.compressed,
      req.limits.maxEntryUncompressedBytes,
      req.limits.maxCompressionRatio,
      req.limits.ratioGraceBytes,
      onChunk,
      req.expectedSize,
    );
  } else {
    throw new XLSXFormatError(`Unsupported ZIP compression method ${req.method} for ${req.entryName}`);
  }

  reader.finish();
  if (crc !== req.expectedCrc) {
    throw new XLSXFormatError(`CRC32 mismatch for ${req.entryName}`);
  }
  if (outLen !== req.expectedSize) {
    throw new XLSXFormatError(`Uncompressed size mismatch for ${req.entryName}`);
  }

  const { tape, transfers } = builder.exportTransferable();
  return { result: tape, transfers };
}

if (parentPort) {
  parentPort.on("message", (req: WorkerRequest) => {
    const replyError = (error: unknown): void => {
      parentPort!.postMessage({
        id: req.id,
        ok: false,
        error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
      });
    };
    try {
      if (req.op === "inspect") {
        const res = inspect(req.payload as Uint8Array, req.options as ParseOptions);
        parentPort!.postMessage({ id: req.id, ok: true, result: res });
      } else if (req.op === "parse") {
        const res = parse(req.payload as Uint8Array, req.options as ParseOptions);
        parentPort!.postMessage({ id: req.id, ok: true, result: res });
      } else if (req.op === "parseWorkbook") {
        const res = parseWorkbook(req.payload as Uint8Array, req.options as WorkbookParseOptions);
        parentPort!.postMessage({ id: req.id, ok: true, result: res });
      } else if (req.op === "parseXmlSlice") {
        const { result, transfers } = handleParseXmlSlice(req.payload as ParseXmlSlicePayload);
        parentPort!.postMessage({ id: req.id, ok: true, result }, transfers);
      } else if (req.op === "encodeXmlDeflateSlice") {
        const { result, transfers } = handleEncodeXmlDeflateSlice(
          req.payload as EncodeXmlDeflateSlicePayload,
        );
        parentPort!.postMessage({ id: req.id, ok: true, result }, transfers);
      } else if (req.op === "deflateRawBlock") {
        const { result, transfers } = handleDeflateRawBlock(req.payload as DeflateRawBlockPayload);
        parentPort!.postMessage({ id: req.id, ok: true, result }, transfers);
      } else if (req.op === "parseCompressedSheetToTape") {
        void handleParseCompressedSheetToTape(req.payload as ParseCompressedSheetToTapePayload)
          .then(({ result, transfers }) => {
            parentPort!.postMessage({ id: req.id, ok: true, result }, transfers);
          })
          .catch(replyError);
      } else {
        const out = bytes(req.payload as EncodeInput, req.options);
        parentPort!.postMessage({ id: req.id, ok: true, result: out }, [out.buffer as ArrayBuffer]);
      }
    } catch (error) {
      replyError(error);
    }
  });
}
