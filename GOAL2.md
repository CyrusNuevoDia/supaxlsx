# GOAL 2 VERIFIER — supaxlsx Native Formula Evaluation Engine (TS + Rust/Python)

Repo: `/Volumes/Code/CyrusNuevoDia/supaxlsx`
Scope: Zero-runtime-dependency Excel formula tokenizer, Pratt parser, dependency DAG + Tarjan SCC cycle detector, 100+ Excel function evaluator, incremental recalculation engine, and cached `<v>` write-back in both TypeScript (`ts/`) and Rust/Python (`py/`).

## REQUIRED CONDITIONS

1. **Build, lint, typecheck, and zero runtime deps:**
   - `just check` exits 0 (`ts`: `oxlint`, `tsc --noEmit`, `tsdown` build, `bun test`; `py`: `cargo test`, `cargo clippy -- -D warnings`, `ruff check`, `ruff format --check`, `ty check`, `pyright`, `pytest`).
   - `ts/package.json` has NO `dependencies` field (`hyperformula` allowed strictly in `devDependencies`); `py/pyproject.toml` has `dependencies = []`.
   - `ts/tests/dist.test.ts` passes across ESM, CJS, browser, and `workerd` bundles.

2. **Excel formula language, DAG & error semantics:**
   - Single-pass Excel formula tokenizer + Pratt parser matching Excel operator precedence (`:`, range intersect, union, unary `+/-`, `%`, `^`, `*`/`/`, `+`/`-`, `&`, comparisons `=`, `<>`, `<`, `<=`, `>`, `>=` with case-insensitive string equality and Excel type order), string `""` escapes, booleans, all 7 Excel error literals (`#NULL!`, `#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`, `#NUM!`, `#N/A`), cell/range refs (`A1`, `$A$1`, `A1:C10`), full-col/full-row refs (`A:A`, `1:1`) clamped to populated sheet extents, 3D/quoted cross-sheet refs (`Sheet2!A1`, `'Q1 Sales'!A1:C10`, `Sheet1:Sheet3!B2`), workbook/sheet `<definedNames>`, and shifted shared formulas.
   - Iterative Tarjan SCC cycle detection + topological evaluation order: circular reference chains evaluate cleanly to `#REF!` (never stack-overflow or hang).
   - Short-circuit evaluation for `IF`, `IFS`, `SWITCH`, `IFERROR`, `IFNA`, `CHOOSE`; Excel blank/text/bool coercion; wildcard matching (`*`, `?`, `~`); 1900 (Lotus serial 60) & 1904 date serial arithmetic.

3. **85+ Excel function suite & multi-oracle parity:**
   - Identical core suite implemented natively in BOTH `ts/src/formula/` and `py/rust/core/formula/` across:
     - **Math/Trig & Stats**: `SUM`, `SUMIF`, `SUMIFS`, `SUMPRODUCT`, `PRODUCT`, `AVERAGE`, `AVERAGEIF`, `AVERAGEIFS`, `COUNT`, `COUNTA`, `COUNTBLANK`, `COUNTIF`, `COUNTIFS`, `MIN`, `MINIFS`, `MAX`, `MAXIFS`, `MEDIAN`, `ROUND`, `ROUNDUP`, `ROUNDDOWN`, `MROUND`, `INT`, `TRUNC`, `ABS`, `MOD`, `POWER`, `SQRT`, `SIGN`, `LN`, `LOG`, `LOG10`, `EXP`, `PI`, `SIN`, `COS`, `TAN`, `CEILING`, `FLOOR`, `SUBTOTAL`.
     - **Logical**: `IF`, `IFS`, `SWITCH`, `AND`, `OR`, `NOT`, `XOR`, `IFERROR`, `IFNA`, `TRUE`, `FALSE`.
     - **Lookup/Ref**: `VLOOKUP`, `HLOOKUP`, `XLOOKUP`, `INDEX`, `MATCH`, `XMATCH`, `CHOOSE`, `OFFSET`, `INDIRECT`, `ROW`, `ROWS`, `COLUMN`, `COLUMNS`, `TRANSPOSE`.
     - **Text**: `CONCAT`, `CONCATENATE`, `TEXTJOIN`, `LEFT`, `RIGHT`, `MID`, `LEN`, `TRIM`, `UPPER`, `LOWER`, `PROPER`, `FIND`, `SEARCH`, `SUBSTITUTE`, `REPLACE`, `VALUE`, `TEXT`, `EXACT`, `REPT`, `CHAR`, `CODE`, `CLEAN`, `T`, `N`.
     - **Date/Time**: `DATE`, `DATEVALUE`, `TIME`, `YEAR`, `MONTH`, `DAY`, `HOUR`, `MINUTE`, `SECOND`, `WEEKDAY`, `EOMONTH`, `EDATE`, `DATEDIF`, `DAYS`, `NETWORKDAYS`, `WORKDAY`.
     - **Info**: `ISBLANK`, `ISERR`, `ISERROR`, `ISLOGICAL`, `ISNA`, `ISNONTEXT`, `ISNUMBER`, `ISTEXT`, `TYPE`, `ERROR.TYPE`, `NA`.
     - **Financial**: `PMT`, `PV`, `FV`, `NPV`, `IRR`, `RATE`, `NPER`.
   - Differential conformance corpus (200+ formulas covering all categories, nested expressions, wildcards, coercion, errors, 3D refs, definedNames) shows 0 mismatches comparing `supaxlsx (TS)` vs `hyperformula` (devDependency) AND `supaxlsx (TS)` vs `supaxlsx (Rust/Python)` (float rel tol `1e-10`).

4. **Workbook engine API & cached `<v>` write-back:**
   - TS exposes `evaluateWorkbook`, `createFormulaEngine` (`getCell`, `setCell`, `recalculate`, `getSheetValues`, `toBytes`), and `evaluate?: boolean` on `parse`, `parseWorkbook`, `bytes`.
   - Python exposes `evaluate_workbook`, `FormulaEngine` (`get_cell`, `set_cell`, `recalculate`, `get_sheet_values`, `to_bytes`), and `evaluate: bool = False` on `load`, `loads`, `load_workbook`, `dump`, `dumps`.
   - Evaluated workbooks written back with recalculated cached `<v>` values pass `zip -T`, strict OOXML validation, and read identically in `openpyxl(data_only=True)`, `python-calamine`, `SheetJS`, and `ExcelJS`.

5. **Performance & formula safety:**
   - 50,000-formula multi-sheet DAG (`SUMIFS`, `VLOOKUP`/`XLOOKUP`, `IF`, `NPV`/`PMT`, cross-sheet rollups) evaluates in `< 200 ms` (TS Bun, `>= 3×` faster than `hyperformula`) and `< 40 ms` (Rust/Python); single-cell incremental edit recalc takes `< 5 ms` (TS) and `< 1 ms` (Rust/Python).
   - Red-team safety tests verify circular chains (`A1->B1->C1->A1`), >256 deep nesting, full-sheet range `=SUM(A:XFD)` on sparse sheet (`< 10 ms`), and syntax garbage never panic, crash, or hang.

## VERDICT
PASS only if every Required condition (1–5) holds on an actual cold run.
