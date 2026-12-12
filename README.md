# supaxlsx

**Fast, zero-dependency, constant-memory ECMA-376 XLSX parser, native Excel formula engine, and encoder for JavaScript/TypeScript and Python.**

- **JavaScript and TypeScript ([`ts/`](ts/README.md)):** 11.1×–19.2× faster single-sheet parsing, 49.6× faster 10-sheet workbooks (214.0 MB/s on Bun), 6.1×–9.8× faster encoding, and 1M-row streaming in 28.9–53.6 MB peak RSS Δ on Bun and Node, plus 4.6×–7.7× faster in Chrome with 60fps Web Worker encoding and zero dependencies.
- **Python ([`py/`](py/README.md)):** Native Rust engine (`pyo3` + `zlib-rs` + `memchr` + `fast-float2`) with 1.6×–15.2× faster single-sheet reading at lower peak RSS than `fastexcel`, `polars`, and `python-calamine`, 4.1×–7.3× faster multi-sheet workbooks (112.3 MB/s), 13.7×–20.8× faster encoding in 0.4–4.2 MB peak RSS Δ, and 16.2× faster 1M-row streaming writes with 0.21 MB streaming read RSS Δ on CPython `3.10–3.15` (`3.14t`/`3.15t`), plus 28.0×–53.9× faster on Pyodide WebAssembly SIMD128.

## Packages

| Package | Directory | Install | Engine | Docs and benchmarks |
| --- | --- | --- | --- | --- |
| **JavaScript / TypeScript** | [`ts/`](ts/) | `npm install supaxlsx` / `bun add supaxlsx` | JS + inline WASM SIMD128 + worker threads / Web Workers | [README](ts/README.md) · [Benchmarks](ts/benchmarks/README.md) |
| **Python** | [`py/`](py/) | `pip install supaxlsx` / `uv add supaxlsx` | Native Rust SIMD (`pyo3`) · Python `3.10–3.15` (`3.14t`/`3.15t`) + Pyodide | [README](py/README.md) · [Benchmarks](py/benchmarks/README.md) |

## Benchmarks

Geometric-mean speedup ranges of `supaxlsx` over every benchmarked library across all 6 datasets (from `117 KB` to `113 MB` / `1,000,000` rows on Apple M3 Max):

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` | CPython `3.15.2` | Pyodide `WASM` |
| --- | ---: | ---: | ---: | ---: | ---: |
| `parse` / `load` | **11.1×–19.2×** faster (37.5–103.2 MB/s) | **8.6×–17.9×** faster (24.8–92.5 MB/s) | **4.6×–4.8×** faster (10.6–22.5 MB/s) | **1.6×–15.2×** faster (35.7–55.5 MB/s) | **28.0×** faster (25.2–46.2 MB/s) |
| `workbook.parse` / `workbook.load` (`10×50k`) | **49.6×** faster (214.0 MB/s · 334.9 MB RSS Δ) | **40.4×** faster (123.5 MB/s · 367.3 MB RSS Δ) | **5.3×** faster (19.6 MB/s) | **4.1×–7.3×** faster (112.3 MB/s · 266.4 MB RSS Δ) | **35.9 MB/s** (`983 ms`) |
| `stream.parse` / `stream.load` (`1M×12`) | **91.2 MB/s** (53.6 MB RSS Δ) | **76.8 MB/s** (32.4 MB RSS Δ) | — | **60.8 MB/s** (0.21 MB RSS Δ) | **43.1 MB/s** (0.59 MB RSS Δ) |
| `bytes` / `dump` | **6.1×–9.8×** faster (40.4–51.2 MB/s) | **4.6×–9.4×** faster (24.5–32.5 MB/s) | **5.8×–7.7×** faster (60fps) | **13.7×–20.8×** faster (0.4–4.2 MB RSS Δ) | **36.4×–53.9×** faster (24.6–36.8 MB/s) |
| `stream.bytes` / `stream.dump` (`1M×12`) | **56.1 MB/s** (38.2 MB RSS Δ) | **44.9 MB/s** (28.9 MB RSS Δ) | — | **16.2×** faster (53.3 MB/s · 3.5 MB RSS Δ) | **32.1 MB/s** (0.84 MB RSS Δ) |

See [ts/benchmarks/README.md](ts/benchmarks/README.md) for Bun, Node, and Chrome charts and raw CSVs, and [py/benchmarks/README.md](py/benchmarks/README.md) for CPython and Pyodide charts and raw CSVs.

## Quickstart

**TypeScript / JavaScript**

```ts
import * as XLSX from "supaxlsx";

// Async by default — auto-routes across worker_threads (Node/Bun) or Web Workers (browser)
const buf = await XLSX.bytes([{ id: 1, name: "Ada", score: 98.5 }]);
const rows = await XLSX.parse(buf);
// -> [{ id: 1, name: "Ada", score: 98.5 }]

// Constant-memory 1M-row streaming into packed Float64Array columns
await XLSX.stream.parse("massive.xlsx", { layout: "columns" }, (batch) => {
  // process columnar batches in O(1) memory
});

// Multi-sheet workbooks
const wbBytes = await XLSX.workbook.bytes([
  { name: "Inputs", data: [{ item: "pen", qty: 3 }] },
  { name: "Summary", data: [{ total: 3 }] },
]);
const wb = await XLSX.workbook.parse(wbBytes);

// Or synchronous single-threaded core:
import { bytes, parse } from "supaxlsx/sync";
const syncRows = parse(bytes([{ id: 1, name: "Ada" }]));
```

**Python**

```python
import supaxlsx
from supaxlsx import Sheet

raw = supaxlsx.dumps([{"id": 1, "name": "Ada", "score": 98.5}])
rows = supaxlsx.loads(raw)
# -> [frozendict({'id': 1, 'name': 'Ada', 'score': 98.5})]  (dict on <3.15 without [compat])

# Packed array.array columns with projection pushdown
cols = supaxlsx.load("data.xlsx", layout="columns", columns=["id", "score"])

# Constant-memory streaming
for row in supaxlsx.stream.load("massive.xlsx"):
    ...
supaxlsx.stream.dump(rows, "large_out.xlsx")

# Multi-sheet workbooks
wb_raw = supaxlsx.workbook.dumps(
    [Sheet(name="Inputs", data=[{"item": "pen", "qty": 3}])]
)
wb = supaxlsx.workbook.loads(wb_raw)

# Or drop-in compat shims for openpyxl and python-calamine:
from supaxlsx.compat import calamine, openpyxl

owb = openpyxl.load_workbook("report.xlsx", data_only=True)
cal = calamine.CalamineWorkbook.from_path("report.xlsx")
```

## Formula engine, compat layers, and CLI

- **Native Excel and Excel 365 formula engine:** Both TypeScript (`supaxlsx/formula`, `createFormulaEngine`) and Rust (`FormulaEngine`) implement **504 Excel and Excel 365 functions** in exact 1-to-1 parity (covering 100% of real MS Excel functions in HyperFormula 3.1 plus 148 more) — including `XLOOKUP`, `XMATCH`, statistical distributions and hypothesis tests (`GAMMA*`, `BETA*`, `CHISQ*`, `T.*`, `F.*`, `BINOM*`, `POISSON*`, `WEIBULL*`, `LOGNORM*`, `LINEST`/`LOGEST`/`TREND`/`GROWTH`, `FORECAST.ETS*`), engineering (`CONVERT` across all 13 unit categories + SI/binary prefixes, 26 `IM*`/`COMPLEX` functions, `BESSEL*`, `ERF*`, cross-base two's-complement conversions), fixed-income and securities (`PRICE`, `YIELD`, `DURATION`, `MDURATION`, `ODDF*`/`ODDL*`, `COUP*`, `TBILL*`, `ACCRINT*`, `VDB`, `AMOR*`, `XNPV`/`XIRR`/`MIRR`), all 12 `D*` database functions, `FILTERXML`, `BAHTTEXT`/`ASC`/`DBCS`/`JIS`, `AGGREGATE`, `MMULT`/`MDETERM`/`MINVERSE`/`MUNIT`, `LET`, `LAMBDA`, `MAP`, `REDUCE`, `SCAN`, `BYROW`, `BYCOL`, `FILTER`, `SORT`, `SEQUENCE`, `GROUPBY`, `PIVOTBY`, `TRIMRANGE`, ReDoS-safe `REGEX*`, space range intersection (`#NULL!`), eta-reduced lambdas (`BYROW(r, SUM)`), Excel 365 trim-refs (`A1:.B100`), Excel Table structured references (`Table1[Col]`, `[@Col]`), `@` implicit intersection, spill range `#` (`A1#`), `#SPILL!` conflict detection, Tarjan SCC cycle detection, `<definedNames>`, 3D ranges, and cached `<v>` write-back. On a 50,000-formula multi-sheet DAG, `supaxlsx` evaluates in `27.3 ms` warm (`9.8 ms` full recalc · `5.5 µs` `setCell`) on Bun — **396× faster** than HyperFormula 3.1 — and `34.7 ms` warm (`4.2 ms` full recalc · `1.0 µs` `set_cell`) on CPython 3.15 + Rust.
- **Drop-in compat layers:** Migrate existing codebases without rewriting call sites using `supaxlsx/compat/xlsx` (SheetJS), `supaxlsx/compat/exceljs` (ExcelJS), `supaxlsx.compat.openpyxl`, and `supaxlsx.compat.calamine`.
- **Zero-dependency CLI (`supaxlsx`):** Inspect workbook metadata, convert between `.xlsx` and `.csv`/`.json`/`.jsonl`, evaluate formulas with cached value write-back, and validate ECMA-376/ZIP64 archives:
  ```bash
  supaxlsx inspect workbook.xlsx --json
  supaxlsx convert input.xlsx out.csv --sheet 0 --eval
  supaxlsx eval raw.xlsx -o evaluated.xlsx
  supaxlsx validate workbook.xlsx --json
  ```

## Development

Use [`just`](https://github.com/casey/just) from the repository root — every command works across both packages or scoped to `ts` or `py`:

```bash
just check                  # run all lint, typecheck, build, and test checks across ts/ and py/
just build                  # build ts/ bundles and py/ wheel
just test                   # run all tests across ts/ and py/
just ts check               # oxlint, tsc --noEmit, tsdown, and bun test (ESM/CJS/browser/workerd)
just py check               # cargo fmt/clippy/test, ruff, ty, pyright, and pytest -n auto
just ts benchmark bun --lib all
just py benchmark cpython --lib all
```

## License

MIT — see [LICENSE](LICENSE).
