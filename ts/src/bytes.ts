import { createFormulaEngine } from "./formula/engine";
import { encodeSingleSheetSync } from "./ooxml/sheet-writer";
import type { EncodeOptions, EncodeSheetData } from "./types";

export function bytes(input: EncodeSheetData, options?: EncodeOptions): Uint8Array {
  if (options?.evaluate) {
    return createFormulaEngine(
      [{ name: options.sheetName ?? "Sheet1", data: input, header: options.header }],
      { date1904: options.date1904 },
    ).toBytes({
      compressionLevel: options.compressionLevel,
      strings: options.strings === "inline" ? "inline" : "shared",
    });
  }
  return encodeSingleSheetSync(input, options);
}
