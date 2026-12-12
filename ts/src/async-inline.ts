import { bytes as bytesSync } from "./bytes";
import type { EngineSource, FormulaEngineOptions } from "./formula/index";
import { inspect as inspectSync, parse as parseSync, parseWorkbook as parseWorkbookSync } from "./parse/index";
import type {
  CellValue,
  EncodeInput,
  EncodeOptions,
  ParseOptions,
  Workbook,
  WorkbookEncodeInput,
  WorkbookInfo,
  WorkbookParseOptions,
  XLSXColumnarResult,
  XLSXInput,
  XLSXObjectRow,
  XLSXRow,
} from "./types";
import { bytes as bytesWorkbookSync, evaluate as evaluateWorkbookSync } from "./workbook";

export { createFormulaEngine, parseFormulaAST, tokenizeFormula } from "./formula/index";
export type {
  CellCoord,
  EngineSource,
  FormulaEngine,
  FormulaEngineOptions,
  FormulaErrorCode,
  SpillRange,
} from "./formula/index";
export * as stream from "./stream";
export * from "./errors";
export * from "./types";

async function resolveInput(input: XLSXInput | Blob): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {return input;}
  if (input instanceof ArrayBuffer) {return new Uint8Array(input);}
  return new Uint8Array(await input.arrayBuffer());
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
  return parseSync(await resolveInput(input), options as ParseOptions & { header: false });
}

export async function bytes(input: EncodeInput, options?: EncodeOptions): Promise<Uint8Array> {
  return bytesSync(input, options);
}

async function inspectWorkbook(
  input: XLSXInput | Blob,
  options?: { limits?: ParseOptions["limits"] },
): Promise<WorkbookInfo> {
  return inspectSync(await resolveInput(input), options);
}

async function parseWorkbook<T = XLSXObjectRow>(
  input: XLSXInput | Blob,
  options?: WorkbookParseOptions,
): Promise<Workbook<T>> {
  return parseWorkbookSync<T>(await resolveInput(input), options);
}

async function bytesWorkbook(
  input: WorkbookEncodeInput,
  options?: EncodeOptions,
): Promise<Uint8Array> {
  return bytesWorkbookSync(input, options);
}

async function evaluateWorkbook(
  input: EngineSource | Blob,
  options?: FormulaEngineOptions,
): Promise<Workbook<Array<CellValue>>> {
  const resolved: EngineSource =
    typeof Blob !== "undefined" && input instanceof Blob
      ? await resolveInput(input)
      : (input as EngineSource);
  return evaluateWorkbookSync(resolved, options);
}

export const workbook = {
  parse: parseWorkbook,
  bytes: bytesWorkbook,
  inspect: inspectWorkbook,
  evaluate: evaluateWorkbook,
};

export async function terminatePool(): Promise<void> {}
