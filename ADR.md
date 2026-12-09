# Architectural Decision Records (ADR)

Key design, security, and performance decisions for `supaxlsx`.

---

## ADR-001: Streamed DEFLATE + rolling 256 KB byte XML scanner (no full-sheet string/DOM materialization)

- **Status:** Accepted
- **Context:** Inflating an entire 1M-row `xl/worksheets/sheet1.xml` into a single `Uint8Array`, UTF-16 `string`, or DOM tree triggers multi-hundred-megabyte to multi-gigabyte RSS spikes and fails `< 100 MB` / `< 80 MB` streaming memory budgets.
- **Decision:** Keep ZIP central-directory random access (`inspect` and sheet selection never inflate unselected entries), inflate selected sheet entries in rolling chunks directly into a 256 KB byte-level XML scanner, apply `columns` projection and `skip`/`limit` pushdown before allocating cell objects, and flush buffered 64–256 KB XML chunks directly into a streaming ZIP64 writer.

---

## ADR-002: Pure-Rust SIMD zlib (`flate2` + `zlib-rs`) in `py/`

- **Status:** Accepted
- **Context:** Python `supaxlsx` targets CPython 3.10–3.15 (including free-threaded `3.14t`/`3.15t`) and optional Pyodide WASM without C compiler dependency issues.
- **Decision:** Use `flate2` with `zlib-rs` (pure Rust SIMD zlib) + `crc32fast` + `memchr` + `fast-float2` + `ryu` + `itoa`, releasing the GIL (`py.detach`) across all ZIP, DEFLATE, XML, and multi-sheet operations.

---

## ADR-003: Cap default parallelism at `OS cores - 1` across all runtimes

- **Status:** Accepted
- **Context:** Following `supacsv` ADR-007, reserving at least 1 core for the main thread / OS event loop avoids scheduler contention on high-core machines.
- **Decision:** Cap automatic worker/thread counts at `max(1, cpus - 1)` across Node/Bun `worker_threads`, browser Web Workers, and Rust `std::thread::scope`.

---

## ADR-004: Zero-cost security hardening by default

- **Status:** Accepted
- **Context:** Untrusted `.xlsx` uploads are frequent attack vectors for ZIP bombs, ZIP slip (`../`), XXE/billion-laughs DTDs, and prototype pollution via header names.
- **Decision:** Enforce streaming uncompressed-byte & compression-ratio caps (with a 10 MB small-entry grace floor), path traversal & duplicate-entry checks, `<!DOCTYPE` / `<!ENTITY` rejection at the XML scanner layer, fatal UTF-8 validation, safe own-property definition (`Object.defineProperty`) for `__proto__`/`constructor`/`prototype` keys, and Excel max column bounds guards (`< 16,384`) against malformed cell coordinate OOMs.

---

## ADR-005: Dual-runtime native Excel formula engine (TS + Rust) with Tarjan SCC & MRU lookup indexing

- **Status:** Accepted
- **Context:** Recomputing large financial/relational workbooks (e.g. 50,000+ formulas with `VLOOKUP`/`XLOOKUP`/`IF`/cross-sheet rollups) must remain zero-dependency, cycle-safe, and fast enough for interactive incremental edits (`setCell`).
- **Decision:** Implement an identical single-pass lexer, Pratt parser, iterative Tarjan SCC evaluator (`#REF!` on cycles/self-loops, never recursive stack overflow), 110+ Excel function evaluator, and incremental dirty-BFS engine natively in both `ts/src/formula/` and `py/rust/core/formula/`. Clamp full-row/full-column `A:XFD` dependencies to populated sheet bounds, reuse evaluation/dependency context objects in TS and `Arc<Ast>` + parallel `std::thread::scope` AST parsing in Rust, and pair per-range `Map`/`HashMap` lookup caches with a 1-entry MRU slot (`O(1)` lookup on repeated table scans).

---

## ADR-006: Zero-dependency migration compatibility layers and CLIs

- **Status:** Accepted
- **Context:** Adopting `supaxlsx` from SheetJS (`xlsx`), ExcelJS, `openpyxl`, or `python-calamine` should require changing only the import path while keeping zero runtime dependencies.
- **Decision:** Provide thin adapters under `supaxlsx/compat/{xlsx,exceljs}` and `supaxlsx.compat.{openpyxl,calamine}` delegated directly to the core engine, alongside zero-dependency Node/Python CLIs (`supaxlsx inspect`, `convert`, `eval`, `validate`) backed strictly by built-in APIs.

---

## ADR-007: Lock-free `pread` / `read_at` archive reader for parallel multi-sheet Rust parsing

- **Status:** Accepted
- **Context:** Using `File::try_clone()` across threads in `std::thread::scope` shares the OS open file description offset, causing concurrent ZIP central-directory/local-header reads to corrupt each other.
- **Decision:** Wrap file handles in a stateless `PositionedFileReader` backed by Unix `FileExt::read_at` / Windows `seek_read`, giving every worker thread isolated cursor state with zero mutex contention during parallel `load_workbook` decompression.

---

## ADR-008: TS Streaming Pratt Parser, Byte-Verified Row Templates, Excel 365 Spilling, & Python 3.15 PEP 814 `frozendict`

- **Status:** Accepted
- **Context:** Allocating `Token[]` and full ASTs across 50,000 row-dragged formulas dominated JS formula build latency (`> 100 ms`), flat `rangeSubs` scans slowed `buildDAG`/`setCell`, and Python 3.15 introduces `builtins.frozendict` (PEP 814) which is a `Mapping` rather than a `dict` subclass.
- **Decision:**
  - Replace the TS `Token[]` allocation pass in `parseFormulaAST` with a 2-slot zero-allocation `StreamingParser`, add byte-verified row-shifted structural template sharing, deduplicate range subscriptions per sheet with an MRU fast path, scope lookup cache invalidation to the edited sheet, evaluate unboxed scalar arithmetic via `evalNumFast`, and eliminate per-node `scc` allocations in Tarjan SCC.
  - Implement dynamic array spilling (`#SPILL!`/`#CALC!`, `A1#` spill references, automatic blocker tracking), lexical scopes (`LET`, `LAMBDA`, higher-order array functions), 24 Excel 365 functions + multi-column `XLOOKUP`, and dependency graph inspection (`getPrecedents`/`getDependents`/`getSpillRange`) across both TS (`supaxlsx/formula`) and Rust.
  - Accept both `PyDict` and general `Mapping` objects (`builtins.frozendict`) in Rust encoders (`py_encode.rs`, `py_stream.rs`) on CPython 3.15.
