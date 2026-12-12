# GOAL 1 VERIFIER — supaxlsx (Reading & Writing, No Formula Evaluation)
Repo: `/Volumes/Code/CyrusNuevoDia/supaxlsx`
Scope: Idiomatic `supaxlsx` API only across `ts/` and `py/` (no incumbent drop-in compat shims in Goal 1; formula evaluation deferred to Goal 2).

## REQUIRED CONDITIONS

1. **Build, lint, typecheck, and zero runtime deps:**
   - `just check` exits 0 (`ts`: `oxlint`, `tsc --noEmit`, `tsdown` build, `bun test`; `py`: `cargo test`, `cargo clippy -- -D warnings`, `ruff check`, `ruff format --check`, `ty check`, `pyright`, `pytest`).
   - `ts/package.json` has no `dependencies` field; `py/pyproject.toml` has `dependencies = []`.
   - `ts/tests/dist.test.ts` passes across ESM (`import`), CJS (`require`), browser, and `workerd` bundles.

2. **ECMA-376 & real-world spreadsheet correctness (multi-oracle verified):**
   - Differential suite compares `supaxlsx` (TS sync, TS WASM, TS stream/parallel; Python Rust `load`/`loads`/`stream`/`columnar`) cell-by-cell against `xlsx` (SheetJS) & `exceljs` in TS and `python-calamine`, `fastexcel`, `openpyxl`, and `xlsxwriter` in Python with 0 mismatches across:
     - Multi-sheet workbooks, `inspect()`, hidden/veryHidden sheets, custom sheet/rel paths (relative & absolute `/xl/...`, case-insensitive rel targets), sparse rows/cells, omitted `r=` attributes, namespace-prefixed XML tags (`x:c`, `ns0:row`).
     - Types: IEEE 754 numbers, booleans, Excel errors (`#DIV/0!`, `#N/A`, `#VALUE!`, `#REF!`, `#NAME?`, `#NUM!`, `#NULL!`), shared strings (plain + rich-text `<r><t>`, skipping `<rPh>` phonetic runs, `xml:space="preserve"`, `_xHHHH_` escapes), inline strings (`inlineStr`), formula string results (`str`), ISO dates (`d`), formulas (`<f>` preserved on demand including shared formulas, cached `<v>` returned by default).
     - Dates & times: 1900 date system (including Lotus serial 60 quirk), 1904 date system (`date1904="1"`), all built-in date/time `numFmtId`s, and custom `styles.xml` `<numFmts>` (ignoring quoted text, escapes, `[Color]`/`[$-locale]` brackets while preserving `[h]`/`[m]`/`[s]`).
     - Metadata & structure: merged cells, hyperlinks, column widths, freeze panes, autofilter, basic write styles (numFmt, font, fill, border, alignment).
     - ZIP64: read and write archives with ZIP64 headers/data descriptors and >65,535 rows / >1M rows.

3. **Writer interop & real Excel validation:**
   - Every `.xlsx` written by `supaxlsx` (in-memory, streaming, styled, multi-sheet, ZIP64) passes `zip -T` with exit 0 and reads back cell-for-cell identically in `calamine`, `openpyxl`, `SheetJS`, and `ExcelJS`.
   - Smoke test opens representative `supaxlsx`-generated workbooks (typed, styled, multi-sheet, dates, UTF-8/emoji, formulas) in `Microsoft Excel.app` (or verifies zero OOXML structural/relationship/content-type errors if macOS blocks GUI scripting — test Excel first and report honestly) without corruption/repair warnings.

4. **Cross-engine parity:**
   - Seeded fuzz parity test confirms identical outputs across all TS paths (sync, WASM, JS fallback, stream, worker_threads) and Python paths (`load`, `loads`, `stream`, `columnar`).

5. **Red-team security & malformed-input hardening:**
   - Red-team suites (`ts/tests/redteam.test.ts`, `py/tests/test_redteam.py`) pass:
     - Rejects ZIP bombs (exceeding configurable max uncompressed size / compression ratio) before OOM.
     - Rejects ZIP path traversal (`../`), XXE/DOCTYPE/entity expansion, corrupt CRC32 / truncated DEFLATE / malformed XML with typed errors (never crashes/panics/hangs).
     - Preserves `__proto__` / `constructor` / `prototype` column headers & sheet names without polluting `Object.prototype`.

6. **Massive-file performance & memory (measured by `just benchmark --lib all`):**
   - All benchmarks run sequentially and emit raw CSVs + `#2563EB` diamond `assets/*-vs-ram-*.svg` charts (visually inspected via `qlmanage -t -s 1600`).
   - Streaming 1,000,000 rows × 12 cols completes cleanly with Peak RSS Δ < 100 MB (TS) and < 80 MB (Python) on both read and write.
   - Throughput targets (or any honest miss documented with profiling evidence and root cause):
     - TS (Bun & Node): ≥ 3× faster geomean than `xlsx` (SheetJS) and ≥ 5× faster than `exceljs` on read & write.
     - Python (CPython): ≥ 1.0× `calamine`/`fastexcel` and ≥ 15× `openpyxl` on read; ≥ 5× `xlsxwriter (constant_memory)` and ≥ 15× `openpyxl (write_only)` on write.

## NICE-TO-HAVE (non-blocking for Goal 1)
- Pyodide WASM wheel build & test (`just py test-pyodide`).
- Chrome Web Worker `<= 16.7 ms` max rAF benchmark.
- Formula evaluation engine (explicitly deferred to Goal 2).

## VERDICT
PASS only if every Required condition (1–6) holds on an actual cold run.
