# supaxlsx (TypeScript / JavaScript)

Zero-dependency, streaming `.xlsx` parser, encoder, native Excel & Excel 365 formula engine, migration compat layer, and CLI for Bun, Node, Browsers, and Cloudflare Workerd.

## Entrypoints

| Import | Environment | Purpose |
| --- | --- | --- |
| `supaxlsx` | Bun / Node / Browser / Workerd | Async `parse`, `bytes`, `stream`, `workbook`, `createFormulaEngine`, worker pools |
| `supaxlsx/sync` | All runtimes | Synchronous `parse`, `bytes`, `stream`, `workbook`, `createFormulaEngine` |
| `supaxlsx/formula` | All runtimes | Dedicated synchronous Excel + Excel 365 formula engine bundle (`createFormulaEngine`, `evaluateWorkbook`, `parseFormulaAST`, `tokenizeFormula`) |
| `supaxlsx/parse` / `supaxlsx/bytes` / `supaxlsx/stream` / `supaxlsx/workbook` | Tree-shakable | Scoped minimal bundles |
| `supaxlsx/compat/xlsx` | All runtimes | SheetJS drop-in (`read`, `write`, `utils.sheet_to_json`, `aoa_to_sheet`, `json_to_sheet`, `book_new`, `book_append_sheet`) |
| `supaxlsx/compat/exceljs` | All runtimes | ExcelJS drop-in (`Workbook`, `Worksheet`, `Row`, `Cell`, `xlsx.load`, `xlsx.writeBuffer`) |

## Quick Examples

```ts
import { bytes, createFormulaEngine, parse, stream, workbook } from "supaxlsx/sync";

const buf = bytes(
  [{ item: "pen", qty: 3, price: 2.5, total: { formula: "B2*C2", value: null } }],
  { evaluate: true },
);
const rows = parse(buf);

// Multi-sheet workbook round-trip & metadata inspection
const wbBytes = workbook.bytes([
  { name: "Inputs", data: [{ item: "pen", qty: 3 }] },
  { name: "Summary", data: [{ total: 3 }] },
]);
const wb = workbook.parse(wbBytes);
const roundtripped = workbook.bytes(wb);

// Incremental recalculation, Excel 365 dynamic arrays, and graph inspection
const engine = createFormulaEngine([
  {
    name: "Calc",
    header: false,
    data: [
      [{ formula: "LET(s,SEQUENCE(3,1,10,5),FILTER(s,s>=15))", value: null }, { formula: "SUM(A1#)", value: null }],
    ],
  },
]);
const spill = engine.getSpillRange("Calc", 0, 0); // { sheet: 0, r0: 0, c0: 0, r1: 1, c1: 0 }
const sumOfSpill = engine.getCell("Calc", 0, 1); // 35

// Constant-memory 1M-row streaming read & write
await stream.parse("massive.xlsx", { layout: "columns" }, (batch) => {
  // process columnar Float64Array batches in O(1) memory
});

for await (const chunk of stream.bytes(sourceRows)) {
  // stream compressed .xlsx chunks
}
```

## CLI

```bash
supaxlsx inspect file.xlsx --json
supaxlsx convert file.xlsx out.csv --eval
supaxlsx eval raw.xlsx -o cached.xlsx
supaxlsx validate file.xlsx
```
