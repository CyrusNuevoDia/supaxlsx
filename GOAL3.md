# GOAL 3 VERIFIER — supaxlsx Drop-in Migration Compat, Torture/Fuzz Hardening, Zero-Dep CLI & Documentation

Repo: `/Volumes/Code/CyrusNuevoDia/supaxlsx`
Scope: Production polish making `supaxlsx` an effortless drop-in upgrade from `xlsx` (SheetJS), `exceljs`, `openpyxl`, and `python-calamine`, hardened against real-world malformed spreadsheets via 25+ quirk fixes + 1,000-case deterministic mutation fuzzing in both runtimes, shipped with a zero-dependency `supaxlsx` CLI in both TS & Python, updated docs/charts, and verified via cold `just check`.

## REQUIRED CONDITIONS

1. **Zero runtime deps & full cold verification:**
   - Cold `just check` from `/Volumes/Code/CyrusNuevoDia/supaxlsx` exits 0 (`ts`: `oxlint`, `tsc --noEmit`, `tsdown`, `bun test`; `py`: `uv sync --reinstall-package supaxlsx`, `ruff check`, `ruff format --check`, `ty check`, `pyright`, `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test`, `pytest -n auto`).
   - `ts/package.json` has NO `dependencies` field; `py/pyproject.toml` has `dependencies = []`.

2. **Drop-in migration compatibility layers (`compat/*`):**
   - TS exposes `supaxlsx/compat/xlsx` (`read`, `write`, `utils.sheet_to_json`, `utils.aoa_to_sheet`, `utils.json_to_sheet`, `utils.book_new`, `utils.book_append_sheet`, `utils.decode_range`, `utils.encode_range`, `utils.decode_cell`, `utils.encode_cell`) and `supaxlsx/compat/exceljs` (`Workbook`, `addWorksheet`, `getWorksheet`, `eachRow`, `getCell`, `xlsx.load`, `xlsx.writeBuffer`), exported across ESM, CJS, and `workerd` bundles in `ts/package.json` & `ts/tsdown.config.ts`.
   - Python exposes `supaxlsx.compat.openpyxl` (`Workbook`, `Worksheet`, `load_workbook` supporting `read_only` & `data_only`, `iter_rows`, `cell`, `save`, `active`, `sheetnames`) and `supaxlsx.compat.calamine` (`CalamineWorkbook.from_path`, `from_object`, `sheet_names`, `get_sheet_by_name`, `get_sheet_by_index`, `to_python`).
   - Differential migration tests in `ts/tests/compat.test.ts`, `ts/tests/dist.test.ts`, and `py/tests/test_compat.py` prove realistic migration snippets produce equivalent results to upstream libraries.

3. **25+ Real-World Quirk Fixes & 1,000-case deterministic mutation fuzzer:**
   - Hardened parsing in TS & Rust handles Windows `\` ZIP entry separators, UTF-8 BOM on XML parts, self-closing `<t/>`/`<v/>`/`<f/>`/`<row/>`/`<c/>`, namespaced OOXML tags (`<x:c>`, `<x:v>`), missing/out-of-order `r` attributes on `<row>`/`<c>`, missing `styles.xml`/`sharedStrings.xml`, out-of-bounds `s`/`sst` indices, rich inline strings `<is><r><t>`, `"true"`/`"false"` boolean cells, `_x000D_` escapes, huge `<dimension ref="A1:XFD1048576"/>` without OOM, trailing garbage after EOCD, and truncated/corrupt DEFLATE streams throwing typed errors cleanly.
   - `ts/tests/torture.test.ts` and `py/tests/test_torture.py` pass 25+ explicit quirk tests and 1,000 deterministic mutated archives with 0 unhandled exceptions, Rust panics, or OOMs.

4. **Zero-dependency `supaxlsx` CLI (`ts/` + `py/`):**
   - Both TS (`ts/src/cli.ts`, `"bin": { "supaxlsx": "./dist/cli.mjs" }`) and Python (`py/src/supaxlsx/cli.py`, `[project.scripts] supaxlsx = "supaxlsx.cli:main"`) ship zero-dep CLIs supporting:
     - `supaxlsx inspect <file> [--json]`
     - `supaxlsx convert <input> <output.csv|output.jsonl|output.xlsx> [--sheet ...] [--eval]`
     - `supaxlsx eval <input.xlsx> [-o <out.xlsx>]`
     - `supaxlsx validate <file> [--json]`
   - Verified end-to-end via `ts/tests/cli.test.ts` and `py/tests/test_cli.py`.

5. **Documentation, ADRs & Visual Charts:**
   - `README.md`, `ts/benchmarks/README.md`, `py/benchmarks/README.md`, `AGENTS.md`, and `ADR.md` updated with exact observed benchmark & formula metrics (`MB` and `MB/s`), Goal 2 formula architecture & ADR decisions, Goal 3 compat/CLI guides, and clean regenerated SVGs visually verified.

## VERDICT
PASS only if every Required condition (1–5) holds on an actual cold run.
