import { bytes as bytesSync } from "../bytes";
import { XLSXFormatError, XLSXLimitError, XLSXSecurityError } from "../errors";
import type { EngineSource, FormulaEngineOptions } from "../formula/index";
import {
  inspect as inspectSync,
  parse as parseSync,
  parseWorkbook as parseWorkbookSync,
} from "../parse/index";
import type {
  CellValue,
  EncodeInput,
  EncodeOptions,
  EncodeSheetData,
  ParseOptions,
  Workbook,
  WorkbookEncodeInput,
  WorkbookInfo,
  WorkbookParseOptions,
  XLSXColumnarResult,
  XLSXInput,
  XLSXObjectRow,
  XLSXRow,
} from "../types";
import { bytes as bytesWorkbookSync, evaluate as evaluateWorkbookSync } from "../workbook";

export { createFormulaEngine, parseFormulaAST, tokenizeFormula } from "../formula/index";
export type {
  CellCoord,
  EngineSource,
  FormulaEngine,
  FormulaEngineOptions,
  FormulaErrorCode,
  SpillRange,
} from "../formula/index";
export * as stream from "./stream";
export * from "../errors";
export * from "../types";

const WORKER_THRESHOLD_BYTES = 256 * 1024; // 256 KB auto-offload threshold to preserve 60fps
const WORKER_ENCODE_MIN_ROWS = 2000;

function estimateSheetRows(data: EncodeSheetData): number {
  if (Array.isArray(data)) {return data.length;}
  const first: unknown = Object.values(data)[0];
  return first instanceof Float64Array || Array.isArray(first) ? first.length : 0;
}

function estimateWorkbookRows(input: WorkbookEncodeInput): number {
  const sheets = "sheets" in input ? input.sheets : input;
  let total = 0;
  for (const s of sheets) {
    total += estimateSheetRows("data" in s ? s.data : s.rows);
  }
  return total;
}

export interface BrowserClientOptions {
  worker?: "auto" | boolean;
}

let singletonWorker: Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (v: unknown) => void; reject: (err: Error) => void }
>();

function rehydrateError(err: { name: string; message: string } | string | undefined): Error {
  if (!err) {return new Error("Browser worker failed");}
  if (typeof err === "string") {return new Error(err);}
  if (err.name === "XLSXSecurityError") {return new XLSXSecurityError(err.message);}
  if (err.name === "XLSXLimitError") {return new XLSXLimitError(err.message);}
  if (err.name === "XLSXFormatError" || err.name === "SyntaxError") {
    return new XLSXFormatError(err.message);
  }
  return new Error(err.message);
}

function scheduleTeardown(): void {
  if (idleTimer) {clearTimeout(idleTimer);}
  if (pending.size === 0 && singletonWorker) {
    idleTimer = setTimeout(() => {
      if (pending.size === 0) {void terminatePool();}
    }, 10_000);
  }
}

function getWorker(): Worker | null {
  if (typeof Worker === "undefined") {return null;}
  if (singletonWorker) {return singletonWorker;}
  try {
    const w = new Worker(new URL("./client-worker.mjs", import.meta.url), { type: "module" });
    w.onmessage = (
      event: MessageEvent<{
        id: number;
        ok: boolean;
        result?: unknown;
        error?: { name: string; message: string } | string;
      }>,
    ) => {
      const msg = event.data;
      const job = pending.get(msg.id);
      if (!job) {return;}
      pending.delete(msg.id);
      scheduleTeardown();
      if (msg.ok) {job.resolve(msg.result);}
      else {job.reject(rehydrateError(msg.error));}
    };
    w.onerror = (ev) => {
      for (const [id, job] of pending) {
        pending.delete(id);
        job.reject(new Error(ev.message || "Browser worker error"));
      }
    };
    singletonWorker = w;
    return w;
  } catch {
    return null;
  }
}

function runInWorker<R>(
  op: "inspect" | "parse" | "parseWorkbook" | "bytes" | "bytesWorkbook",
  payload: Uint8Array | EncodeInput | WorkbookEncodeInput,
  options?: unknown,
  signal?: AbortSignal,
  transfer?: Array<Transferable>,
): Promise<R> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const w = getWorker();
  if (!w) {
    throw new Error("Web Worker unavailable");
  }
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const id = nextId++;
  return new Promise<R>((resolve, reject) => {
    const onAbort = () => {
      pending.delete(id);
      void terminatePool();
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal) {signal.addEventListener("abort", onAbort, { once: true });}
    pending.set(id, {
      resolve: (v) => {
        if (signal) {signal.removeEventListener("abort", onAbort);}
        resolve(v as R);
      },
      reject: (e) => {
        if (signal) {signal.removeEventListener("abort", onAbort);}
        reject(e);
      },
    });
    if (transfer && transfer.length > 0) {
      w.postMessage({ id, op, payload, options }, transfer);
    } else {
      w.postMessage({ id, op, payload, options });
    }
  });
}

async function resolveInput(input: XLSXInput | Blob): Promise<{ bytes: Uint8Array; owned: boolean }> {
  if (input instanceof Uint8Array) {return { bytes: input, owned: false };}
  if (input instanceof ArrayBuffer) {return { bytes: new Uint8Array(input), owned: false };}
  return { bytes: new Uint8Array(await input.arrayBuffer()), owned: true };
}

export async function parse(
  input: XLSXInput | Blob,
  options: ParseOptions & { layout: "columns" } & BrowserClientOptions,
): Promise<XLSXColumnarResult>;
export async function parse(
  input: XLSXInput | Blob,
  options: ParseOptions & { header: false } & BrowserClientOptions,
): Promise<Array<XLSXRow>>;
export async function parse<T = XLSXObjectRow>(
  input: XLSXInput | Blob,
  options?: ParseOptions & BrowserClientOptions,
): Promise<Array<T>>;
export async function parse(
  input: XLSXInput | Blob,
  options?: ParseOptions & BrowserClientOptions,
): Promise<Array<XLSXObjectRow | XLSXRow> | XLSXColumnarResult> {
  const { bytes: data, owned } = await resolveInput(input);
  const useWorker =
    options?.worker === true ||
    (options?.worker !== false && data.byteLength >= WORKER_THRESHOLD_BYTES);
  if (useWorker && typeof Worker !== "undefined") {
    try {
      const transfer = owned ? [data.buffer] : undefined;
      return await runInWorker("parse", data, options, options?.signal, transfer);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {throw error;}
    }
  }
  return parseSync(data, options as ParseOptions & { header: false });
}

export async function bytes(
  input: EncodeInput,
  options?: EncodeOptions & BrowserClientOptions,
): Promise<Uint8Array> {
  const useWorker =
    options?.worker === true ||
    (options?.worker !== false && estimateSheetRows(input) >= WORKER_ENCODE_MIN_ROWS);
  if (useWorker && typeof Worker !== "undefined") {
    try {
      return await runInWorker<Uint8Array>("bytes", input, options, options?.signal);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {throw error;}
    }
  }
  return bytesSync(input, options);
}

async function inspectWorkbook(
  input: XLSXInput | Blob,
  options?: { limits?: ParseOptions["limits"] },
): Promise<WorkbookInfo> {
  const { bytes: data } = await resolveInput(input);
  return inspectSync(data, options);
}

async function parseWorkbook<T = XLSXObjectRow>(
  input: XLSXInput | Blob,
  options?: WorkbookParseOptions & BrowserClientOptions,
): Promise<Workbook<T>> {
  const { bytes: data, owned } = await resolveInput(input);
  const useWorker =
    options?.worker === true ||
    (options?.worker !== false && data.byteLength >= WORKER_THRESHOLD_BYTES);
  if (useWorker && typeof Worker !== "undefined") {
    try {
      const transfer = owned ? [data.buffer] : undefined;
      return await runInWorker("parseWorkbook", data, options, options?.signal, transfer);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {throw error;}
    }
  }
  return parseWorkbookSync<T>(data, options);
}

async function bytesWorkbook(
  input: WorkbookEncodeInput,
  options?: EncodeOptions & BrowserClientOptions,
): Promise<Uint8Array> {
  const useWorker =
    options?.worker === true ||
    (options?.worker !== false && estimateWorkbookRows(input) >= WORKER_ENCODE_MIN_ROWS);
  if (useWorker && typeof Worker !== "undefined") {
    try {
      return await runInWorker<Uint8Array>("bytesWorkbook", input, options, options?.signal);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {throw error;}
    }
  }
  return bytesWorkbookSync(input, options);
}

async function evaluateWorkbook(
  input: EngineSource | Blob,
  options?: FormulaEngineOptions,
): Promise<Workbook<Array<CellValue>>> {
  const resolved: EngineSource =
    typeof Blob !== "undefined" && input instanceof Blob
      ? (await resolveInput(input)).bytes
      : (input as EngineSource);
  return evaluateWorkbookSync(resolved, options);
}

export const workbook = {
  parse: parseWorkbook,
  bytes: bytesWorkbook,
  inspect: inspectWorkbook,
  evaluate: evaluateWorkbook,
};

export async function terminatePool(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (singletonWorker) {
    singletonWorker.terminate();
    singletonWorker = null;
  }
}
