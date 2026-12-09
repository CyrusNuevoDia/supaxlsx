import { createFormulaEngine, evaluateWorkbook } from "./formula/engine";
import { encodeWorkbookSync } from "./ooxml/sheet-writer";
import { inspect, parseWorkbook } from "./parse/index";
import type { EncodeOptions, WorkbookEncodeInput } from "./types";

export { inspect, parseWorkbook as parse, evaluateWorkbook as evaluate };

export function bytes(input: WorkbookEncodeInput, options?: EncodeOptions): Uint8Array {
  if (options?.evaluate) {
    const isObj = !Array.isArray(input) && "sheets" in input;
    const date1904 = options.date1904 ?? (isObj ? (input.date1904 ?? false) : false);
    return createFormulaEngine(input, { date1904 }).toBytes({
      compressionLevel: options.compressionLevel,
      strings: options.strings === "inline" ? "inline" : "shared",
    });
  }
  return encodeWorkbookSync(input, options);
}
