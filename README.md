# supaxlsx

**Zero-dependency, streaming `.xlsx` (ECMA-376 + ZIP64) parser, native Excel formula evaluator, and encoder for JavaScript/TypeScript and Python.**

- **TypeScript (`ts/`):** Zero runtime dependencies; streaming DEFLATE + WASM SIMD128 XML scanner, central-directory random access, column projection pushdown, packed columnar mode (`Float64Array`), multi-worker parallelism (`OS cores - 1`), native Excel + Excel 365 formula engine (`supaxlsx/formula`), SheetJS (`supaxlsx/compat/xlsx`) & ExcelJS (`supaxlsx/compat/exceljs`) drop-in shims, and zero-dep CLI across Bun, Node, Browsers, and Cloudflare Workerd.
- **Python (`py/`):** Zero runtime Python dependencies (`dependencies = []`); native Rust (`pyo3` + `zlib-rs` + `memchr` + `fast-float2`) engine running on CPython 3.15 (targeting `3.10–3.15`, including PEP 814 `builtins.frozendict` and free-threaded `3.14t`/`3.15t`), GIL-free parallel sheet parsing, native Rust Excel + Excel 365 formula evaluator, `openpyxl` & `python-calamine` drop-in shims, and zero-dep CLI.

---

## Performance Highlights (Apple M3 Max)

### TypeScript (`bun 1.4.5` & `node v26.14.0` — `ts/benchmarks/`)

| Workload | Runtime | `supaxlsx` | `xlsx` (SheetJS) | `exceljs` | Peak RSS Δ |
| --- | --- | --- | --- | --- | --- |
| `parse` (`messy-i18n-styles.xlsx`, 2.6 MB) | Bun | **26.81 ms** (98.47 MB/s) | 645.30 ms (24.1×) | 511.76 ms (19.1×) | **21.56 MB** |
| `parse` (`wide-120cols.xlsx`) | Bun | **99.51 ms** (97.55 MB/s) | 3012.75 ms (30.3×) | — | **59.82 MB** |
| `parse` (`numeric-dense-100k.xlsx`) | Bun | **102.94 ms** (103.19 MB/s) | 2854.56 ms (27.7×) | — | **36.41 MB** |
| `workbook.parse` (`multisheet-10x50k.xlsx`) | Bun | **164.68 ms** (213.98 MB/s) | 8176.26 ms (49.6×) | — | **334.91 MB** |
| `bytes` (`wide-120cols.xlsx`) | Bun | **229.02 ms** (42.38 MB/s) | 1864.93 ms (8.1×) | — | **60.28 MB** |
| `stream.parse` / `stream.bytes` (`massive-1m.xlsx`) | Bun | **91.15 MB/s** / **56.07 MB/s** | — | — | **53.58 MB** / **38.16 MB** |
| `parse` (`wide-120cols.xlsx`) | Node | **104.89 ms** (92.54 MB/s) | 3199.52 ms (30.5×) | — | **68.98 MB** |
| `workbook.parse` (`multisheet-10x50k.xlsx`) | Node | **285.44 ms** (123.46 MB/s) | 11519.99 ms (40.4×) | — | **367.30 MB** |
| `bytes` (`messy-i18n-styles.xlsx`) | Node | **107.88 ms** (24.47 MB/s) | 517.90 ms (4.8×) | 945.00 ms (8.8×) | **12.12 MB** |
| `stream.parse` / `stream.bytes` (`massive-1m.xlsx`) | Node | **76.75 MB/s** / **44.88 MB/s** | — | — | **32.42 MB** / **28.87 MB** |

### Python (`CPython 3.15.2` + Rust — `py/benchmarks/cpython.csv`)

| Workload | `supaxlsx` | `fastexcel` | `calamine` | `polars` | `openpyxl` / `xlsxwriter` | Peak RSS Δ |
| --- | --- | --- | --- | --- | --- | --- |
| `load` (`messy-i18n-styles.xlsx`) | **47.56 ms** (55.51 MB/s) | 92.24 ms (1.9×) | 157.31 ms (3.3×) | 91.90 ms (1.9×) | 874.55 ms (18.4×) | **26.87 MB** |
| `load` (`wide-120cols.xlsx`) | **189.17 ms** (51.31 MB/s) | 328.90 ms (1.7×) | 581.79 ms (3.1×) | 337.52 ms (1.8×) | — | **91.96 MB** |
| `load` (`numeric-dense-100k.xlsx`) | **193.44 ms** (54.91 MB/s) | 329.02 ms (1.7×) | 585.04 ms (3.0×) | 336.61 ms (1.7×) | — | **85.02 MB** |
| `workbook.load` (`multisheet-10x50k.xlsx`) | **313.85 ms** (112.28 MB/s) | 1285.20 ms (4.1×) | 2290.38 ms (7.3×) | — | — | **266.42 MB** |
| `dump` (`messy-i18n-styles.xlsx`) | **60.49 ms** (43.41 MB/s) | — | — | 1379.06 ms (22.8×) | 1151.08 ms (19.0×) | **0.82 MB** |
| `dump` (`numeric-dense-100k.xlsx`) | **242.61 ms** (43.82 MB/s) | — | — | 4565.73 ms (18.8×) | 3021.88 ms (12.5×) | **4.23 MB** |
| `stream.load` (`massive-1m.xlsx`, 1M rows) | **1862.61 ms** (60.84 MB/s) | — | — | — | — | **0.21 MB** |
| `stream.dump` (`massive-1m.xlsx`, 1M rows) | **2128.88 ms** (53.33 MB/s) | — | — | — | 34535.61 ms (16.2×) | **3.47 MB** |

### Speed vs Peak RAM & Formula Engine Charts

![Bun Read Benchmarks](assets/speed-vs-ram-bun.svg)
![Node Read Benchmarks](assets/speed-vs-ram-node.svg)
![CPython 3.15 Read Benchmarks](assets/speed-vs-ram-cpython.svg)
![CPython 3.15 Write Benchmarks](assets/encode-speed-vs-ram-cpython.svg)
![Formula Engine Benchmarks](assets/formula-benchmark.svg)

---

## Native Formula Engine (`supaxlsx/formula`, `evaluate: true`, `FormulaEngine`)

- **155+ Excel & Excel 365 functions** implemented in 1-to-1 parity across `ts/src/formula/` and `py/rust/core/formula/`: classic Math/Trig/Stats, Logical, Lookup/Ref (`VLOOKUP`, `HLOOKUP`, multi-column `XLOOKUP`, `INDEX`/`MATCH`/`XMATCH`, `OFFSET`, `INDIRECT`, `TRANSPOSE`), Text (`TEXTSPLIT`, `TEXTBEFORE`, `TEXTAFTER`), Date/Time (1900 Lotus quirk & 1904 epoch), Info, Financial, plus Excel 365 dynamic arrays and lexical functions (`LET`, `LAMBDA`, `ISOMITTED`, `MAP`, `REDUCE`, `SCAN`, `BYROW`, `BYCOL`, `MAKEARRAY`, `FILTER`, `SORT`, `SORTBY`, `UNIQUE`, `SEQUENCE`, `TAKE`, `DROP`, `HSTACK`, `VSTACK`, `CHOOSECOLS`, `CHOOSEROWS`, `TOCOL`, `TOROW`).
- **Dynamic Array Spilling & Dependency Inspection:** Spill range `#` operator (`A1#`), `#SPILL!` conflict detection + automatic unblocking on `setCell`, `#CALC!`, and `getPrecedents` / `getDependents` / `getSpillRange`.
- **DAG & Compiler Depth:** TS zero-allocation streaming Pratt parser + exact byte-verified row-shifted template sharing + unboxed numeric fast-path; iterative Tarjan SCC cycle detection (`#REF!`), `<definedNames>`, 3D cross-sheet ranges, per-sheet lookup cache invalidation, and cached `<v>` write-back verified in `openpyxl`, `calamine`, `SheetJS`, and `ExcelJS`.
- **50,000-Formula Multi-Sheet DAG (`ts/benchmarks/formula.csv`):**
  - **Bun (`bun 1.4.5`):** `27.56 ms` warm (`59.99 ms` cold) — **392× faster** than `HyperFormula 3.1` (`10,812.56 ms`); full `recalculate() = 9.27 ms` (**1,197× faster**); single-cell `setCell() = 0.0046 ms` (**50× faster**).
  - **Node (`node v26.14.0`):** `45.88 ms` warm (`77.54 ms` cold) — **263× faster** than `HyperFormula 3.1` (`12,085.06 ms`); full `recalculate() = 12.16 ms`; single-cell `setCell() = 0.0045 ms` (**80× faster**).
  - **CPython 3.15.2 + Rust:** `38.65 ms` warm (`32.99 ms` cold); full `recalculate() = 6.02 ms`; single-cell `set_cell() = 0.0395 ms`.

---

## Drop-in Compat Layers & CLI

- **TS:** `import XLSX from "supaxlsx/compat/xlsx"` (SheetJS) and `import { Workbook } from "supaxlsx/compat/exceljs"` (ExcelJS), plus ESM/CJS/browser/Workerd bundles (`supaxlsx/formula`, `supaxlsx/sync`, `supaxlsx/parse`, `supaxlsx/bytes`, `supaxlsx/stream`, `supaxlsx/workbook`).
- **Python:** `from supaxlsx.compat import openpyxl, calamine` (`Workbook`, `load_workbook`, `CalamineWorkbook`).
- **Zero-dep CLI (`supaxlsx`):**
  ```bash
  supaxlsx inspect workbook.xlsx --json
  supaxlsx convert input.xlsx out.csv --sheet 0 --eval
  supaxlsx eval raw.xlsx -o evaluated.xlsx
  supaxlsx validate workbook.xlsx --json
  ```

---

## Development

```bash
just check                  # run all lint, typecheck, build, and tests across ts/ and py/
just ts check               # oxlint, tsc --noEmit, tsdown, bun test (ESM/CJS/browser/workerd)
just py check               # uv sync (CPython 3.15), cargo fmt/clippy/test, ruff, ty, pyright, pytest -n auto
just benchmark --lib all    # sequential Bun -> Node -> CPython speed + RAM benchmarks & charts
```

See [AGENTS.md](AGENTS.md), [ADR.md](ADR.md), [ts/README.md](ts/README.md), [py/README.md](py/README.md), [GOAL.md](GOAL.md), [GOAL2.md](GOAL2.md), and [GOAL3.md](GOAL3.md).

## License

MIT — see [LICENSE](LICENSE).
