# supaxlsx

**`supaxlsx` is the fastest XLSX library for JavaScript — 11.1×–19.2× faster single-sheet parsing, 49.6× faster multi-sheet workbooks, and 6.1×–9.8× faster encoding on Bun and Node, plus 4.6×–7.7× faster in Chrome with 60fps Web Worker encoding and zero dependencies.**

Zero dependencies, ECMA-376 + ZIP64 parsing and encoding, sync and async constant-memory streaming, inline WebAssembly SIMD128 XML scanning, a 504-function Excel and Excel 365 formula engine with Excel Table structured references, SheetJS and ExcelJS drop-in shims, and a CLI. Tree-shakeable functional exports (`"sideEffects": false`) across Bun, Node, browsers, and Cloudflare `workerd`.

## Benchmarks

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` |
| --- | ---: | ---: | ---: |
| `parse` | **11.1×–19.2×** faster (37.5–103.2 MB/s · 10.9–59.8 MB RSS Δ) | **8.6×–17.9×** faster (24.8–92.5 MB/s · 6.4–69.0 MB RSS Δ) | **4.6×–4.8×** faster (10.6–22.5 MB/s) |
| `workbook.parse` (`10×50k`) | **49.6×** faster (214.0 MB/s · 334.9 MB RSS Δ) | **40.4×** faster (123.5 MB/s · 367.3 MB RSS Δ) | **5.3×** faster (19.6 MB/s) |
| `stream.parse` (`1M×12`) | **91.2 MB/s** (53.6 MB Peak RSS Δ) | **76.8 MB/s** (32.4 MB Peak RSS Δ) | — |
| `bytes` | **6.1×–9.8×** faster (40.4–51.2 MB/s · 3.0–60.3 MB RSS Δ) | **4.6×–9.4×** faster (24.5–32.5 MB/s · 0.4–32.3 MB RSS Δ) | **5.8×–7.7×** faster (25.4–28.3 MB/s · 60fps) |
| `stream.bytes` (`1M×12`) | **56.1 MB/s** (38.2 MB Peak RSS Δ) | **44.9 MB/s** (28.9 MB Peak RSS Δ) | — |

See [benchmarks/README.md](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/ts/benchmarks/README.md) for Bun, Node, and Chrome charts, methodology, and raw results ([bun.csv](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/ts/benchmarks/bun.csv), [node.csv](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/ts/benchmarks/node.csv), [chrome.csv](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/ts/benchmarks/chrome.csv)).

## Installation

```bash
npm install supaxlsx
# or
bun add supaxlsx
```

## Quickstart

`supaxlsx` is **async by default** across every runtime: small inputs run inline with zero worker overhead, while large workbooks automatically scale across `worker_threads` on Node and Bun or Web Workers in the browser (and inline static WASM on Cloudflare `workerd`).

```ts
import * as XLSX from "supaxlsx";
// Or tree-shakeable named imports:
// import { parse, bytes, stream, workbook, createFormulaEngine, terminatePool } from "supaxlsx";

// Encode and parse a single sheet (defaults: header: true)
const buf = await XLSX.bytes([
  { id: 1, name: "Ada", score: 98.5 },
  { id: 2, name: "Grace", score: 99.1 },
]);
const rows = await XLSX.parse(buf);
// -> [{ id: 1, name: "Ada", score: 98.5 }, { id: 2, name: "Grace", score: 99.1 }]

// Project specific columns or parse into packed Float64Array / StringColumn / BooleanColumn columns
const subset = await XLSX.parse(buf, { columns: ["id", "score"] });
const cols = await XLSX.parse(buf, { layout: "columns" });
// -> { id: Float64Array, name: StringColumn, score: Float64Array }

// Constant-memory 1M-row streaming (async iterator or zero-Promise callback mode)
await XLSX.stream.parse("massive.xlsx", { layout: "columns" }, (batch) => {
  // process columnar batches in O(1) memory
});

for await (const chunk of XLSX.stream.bytes(rows)) {
  // stream pigz-compressed .xlsx chunks
}

// Multi-sheet workbooks
const wbBytes = await XLSX.workbook.bytes([
  { name: "Inputs", data: [{ item: "pen", qty: 3 }] },
  { name: "Summary", data: [{ total: 3 }] },
]);
const wb = await XLSX.workbook.parse(wbBytes);
const meta = await XLSX.workbook.inspect(wbBytes);
```

### Synchronous core (`supaxlsx/sync`)

When you want zero-Promise, single-threaded execution:

```ts
import { bytes, parse, stream, workbook } from "supaxlsx/sync";

const buf = bytes([{ item: "pen", qty: 3, price: 2.5 }]);
const rows = parse(buf);

for (const row of stream.parseSync(buf)) {
  if ((row.qty as number) > 2) break;
}

const wb = workbook.parse(buf);
```

### Browser 60fps file uploads and downloads

In browser bundlers, `"supaxlsx"` automatically resolves to the browser build. Files `>= 256 KB` and writes `>= 2,000` rows offload to a Web Worker, holding `16.6–16.8 ms` max `requestAnimationFrame` delta across encoding workloads where SheetJS and ExcelJS freeze the main thread for `383–2,315 ms`:

```ts
import * as XLSX from "supaxlsx";

const rows = await XLSX.parse(file); // offloads large File inputs to a Web Worker

const chunks: Array<Uint8Array> = [];
for await (const chunk of XLSX.stream.bytes(rows)) {
  chunks.push(chunk);
}
const blob = new Blob(chunks, {
  type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
});
const url = URL.createObjectURL(blob); // ready for <a download="export.xlsx">
```

### Native Excel and Excel 365 formula engine

`supaxlsx/formula` implements **504 Excel and Excel 365 functions** in exact 1-to-1 parity with the Rust engine — covering 100% of real MS Excel functions in HyperFormula 3.1 plus 148 more (`XLOOKUP`, statistical distributions and tests `GAMMA*`/`BETA*`/`CHISQ*`/`T.*`/`F.*`/`BINOM*`/`LINEST`/`FORECAST.ETS*`, engineering `CONVERT`/`IM*`/`BESSEL*`/`ERF*`, bonds and coupons `PRICE`/`YIELD`/`DURATION`/`ODDF*`/`ODDL*`/`COUP*`/`TBILL*`/`XNPV`/`XIRR`, all 12 `D*` database functions, `FILTERXML`, `BAHTTEXT`, `LET`/`LAMBDA`/`MAP`/`REDUCE`/`SCAN`/`BYROW`/`BYCOL`, `FILTER`/`SORT`/`SEQUENCE`/`GROUPBY`/`PIVOTBY`/`TRIMRANGE`, ReDoS-safe `REGEX*`, space range intersection `#NULL!`, eta-reduced lambdas, Excel 365 trim-refs `A1:.B100`, Excel Table structured references `Table1[Col]`/`[@Col]`, `@` implicit intersection, dynamic array spilling `A1#`, and `#SPILL!` conflict detection). On a 50,000-formula multi-sheet DAG, `supaxlsx` evaluates in `27.3 ms` warm (`9.8 ms` full recalc · `5.5 µs` `setCell`) on Bun — **396× faster** than HyperFormula 3.1:

```ts
import { bytes, createFormulaEngine } from "supaxlsx/sync";

// Evaluate formulas and write cached <v> values into the .xlsx
const evaluated = bytes(
  [{ item: "pen", qty: 3, price: 2.5, total: { formula: "B2*C2", value: null } }],
  { evaluate: true },
);

// Incremental recalculation, Excel 365 dynamic arrays, and dependency inspection
const engine = createFormulaEngine([
  {
    name: "Calc",
    header: false,
    data: [
      [
        { formula: "LET(s,SEQUENCE(3,1,10,5),FILTER(s,s>=15))", value: null },
        { formula: "SUM(A1#)", value: null },
      ],
    ],
  },
]);
const spill = engine.getSpillRange("Calc", 0, 0); // { sheet: 0, r0: 0, c0: 0, r1: 1, c1: 0 }
const sumOfSpill = engine.getCell("Calc", 0, 1); // 35
engine.setCell("Calc", 0, 0, 100);
```

### Drop-in compat layers and CLI

```ts
// SheetJS drop-in
import XLSX from "supaxlsx/compat/xlsx";
const wb = XLSX.read(buf);
const json = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]!]);

// ExcelJS drop-in
import { Workbook } from "supaxlsx/compat/exceljs";
const ewb = new Workbook();
await ewb.xlsx.load(buf);
```

```bash
supaxlsx inspect file.xlsx --json
supaxlsx convert file.xlsx out.csv --eval
supaxlsx eval raw.xlsx -o cached.xlsx
supaxlsx validate file.xlsx --json
```

## API and subpath exports

| Import | Environment | Purpose |
| --- | --- | --- |
| `supaxlsx` | Bun / Node / Browser / Workerd | Async `parse`, `bytes`, `stream`, `workbook`, `createFormulaEngine`, `terminatePool` |
| `supaxlsx/sync` | All runtimes | Synchronous `parse`, `bytes`, `stream`, `workbook`, `createFormulaEngine` |
| `supaxlsx/formula` | All runtimes | Dedicated synchronous Excel and Excel 365 formula engine (`createFormulaEngine`, `evaluateWorkbook`, `parseFormulaAST`, `tokenizeFormula`) |
| `supaxlsx/parse` / `supaxlsx/bytes` / `supaxlsx/stream` / `supaxlsx/workbook` | Tree-shakeable | Scoped minimal bundles |
| `supaxlsx/compat/xlsx` | All runtimes | SheetJS drop-in (`read`, `write`, `utils.sheet_to_json`, `aoa_to_sheet`, `json_to_sheet`, `book_new`, `book_append_sheet`) |
| `supaxlsx/compat/exceljs` | All runtimes | ExcelJS drop-in (`Workbook`, `Worksheet`, `Row`, `Cell`, `xlsx.load`, `xlsx.writeBuffer`) |

### Options

- **`sheet`** (`number | string`, default `0`): Select a worksheet by 0-based index or sheet name.
- **`header`** (`boolean | string[]`, default `true`): Use the first row as object keys; pass `false` for arrays or `string[]` for explicit column names.
- **`columns`** (`readonly string[]`): Project only the requested columns, skipping decoding for unselected cells.
- **`layout`** (`"rows" | "columns"`, default `"rows"`): Return `{ [column]: Float64Array | StringColumn | BooleanColumn | unknown[] }` with unboxed `Float64Array` storage for numeric columns and zero per-row objects.
- **`skip`** / **`limit`** (`number`): Skip the first `N` rows or stop after `N` data rows.
- **`evaluate`** (`boolean`, default `false`): Evaluate workbook formulas during parse or write cached `<v>` results during encode.
- **`strings`** (`"shared" | "inline"`, default `"shared"`): Choose shared string table (`xl/sharedStrings.xml`) or inline strings when encoding.
- **`date1904`** (`boolean`), **`compressionLevel`** (`0–9`), **`limits`** (`SecurityLimits`), **`useWASM`** (`boolean`).

## Development

Run from the repository root with [`just`](https://github.com/casey/just):

```bash
just ts check                   # oxlint, tsc --noEmit, tsdown, and bun test
just ts build                   # build ESM, CJS, browser, workerd, CLI, and .d.ts
just ts test                    # run Bun test suite
just ts benchmark bun --lib all # run Bun mitata + isolated peak RSS benchmarks
just ts benchmark node --lib all
just ts benchmark chrome --lib all
```
