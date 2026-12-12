# supaxlsx

**`supaxlsx` is the fastest Python XLSX library — 1.6×–15.2× faster single-sheet reading with lower peak RSS than `fastexcel`/`polars`/`calamine`, 4.1×–7.3× faster multi-sheet workbooks, 13.7×–20.8× faster encoding in 0.4–4.2 MB peak RSS Δ, and 16.2× faster 1M-row streaming writes with 0.21 MB streaming read RSS Δ on CPython 3.15, plus 28.0×–53.9× faster on Pyodide WebAssembly SIMD128 with zero dependencies.**

Built in native Rust (`pyo3` + `zlib-rs` + `memchr` + `fast-float2`) for CPython `3.10–3.15` — including PEP 814 native `builtins.frozendict` and free-threaded `3.14t`/`3.15t` (`gil_used = false`) — and Pyodide WebAssembly SIMD128. Ships a 3-namespace API (`load`/`dump`, `stream.*`, `workbook.*`), a 504-function Excel and Excel 365 formula engine with Excel Table structured references, `openpyxl` and `python-calamine` drop-in shims, and a CLI with zero runtime Python dependencies (`dependencies = []`).

## Benchmarks

| Operation | CPython `3.15.2` | Pyodide `WASM` |
| --- | ---: | ---: |
| `load` | **1.6×–15.2×** faster (35.7–55.5 MB/s · 1.4–92.0 MB RSS Δ) | **28.0×** faster (25.2–46.2 MB/s) |
| `workbook.load` (`10×50k`) | **4.1×–7.3×** faster (112.3 MB/s · 266.4 MB RSS Δ) | **35.9 MB/s** (`983 ms`) |
| `stream.load` (`1M×12`) | **60.8 MB/s** (0.21 MB Peak RSS Δ) | **43.1 MB/s** (0.59 MB Peak RSS Δ) |
| `dump` | **13.7×–20.8×** faster (29.8–43.8 MB/s · 0.4–4.2 MB RSS Δ) | **36.4×–53.9×** faster (24.6–36.8 MB/s) |
| `stream.dump` (`1M×12`) | **16.2×** faster than `xlsxwriter` (53.3 MB/s · 3.5 MB Peak RSS Δ) | **32.1 MB/s** (0.84 MB Peak RSS Δ) |

See [benchmarks/README.md](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/py/benchmarks/README.md) for CPython and Pyodide charts, `pyperf` methodology, and raw results ([cpython.csv](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/py/benchmarks/cpython.csv), [pyodide.csv](https://github.com/CyrusNuevoDia/supaxlsx/blob/main/py/benchmarks/pyodide.csv)).

## Installation

```bash
pip install supaxlsx
# or
uv add supaxlsx

# Optional: immutable frozendict rows on Python <3.15 (native on 3.15+)
pip install "supaxlsx[compat]"
```

## Quickstart

### Top-level, streaming, and workbook API

```python
import supaxlsx
from supaxlsx import Formula, Sheet

# Single-sheet encode and decode (path, bytes, or file-like object)
raw = supaxlsx.dumps([{"id": 1, "name": "Ada", "score": 98.5}])
rows = supaxlsx.loads(raw)
# -> [frozendict({'id': 1, 'name': 'Ada', 'score': 98.5})]  (dict on <3.15 without [compat])

# Columnar layout: packed array.array('q' | 'd') for numeric columns, tuples for strings
cols = supaxlsx.load("data.xlsx", layout="columns", columns=["id", "score"])
# -> {'id': array('q', [1, ...]), 'score': array('d', [98.5, ...])}

# Constant-memory streaming parse and encode (0.21 MB read RSS Δ on 1M rows)
for row in supaxlsx.stream.load("large.xlsx"):
    ...

supaxlsx.stream.dump(rows, "large_out.xlsx")
for chunk in supaxlsx.stream.dumps(rows):
    ...

# Multi-sheet workbooks and metadata inspection
wb_raw = supaxlsx.workbook.dumps(
    [Sheet(name="Calc", data=[["a", "b", "sum"], [10, 20, Formula("A2+B2", None)]])],
    evaluate=True,
)
wb = supaxlsx.workbook.loads(wb_raw)
meta = supaxlsx.workbook.inspect(wb_raw)
```

### Native Rust Excel and Excel 365 formula engine

`FormulaEngine` runs natively in Rust with **504 Excel and Excel 365 functions** in exact 1-to-1 parity with the TypeScript engine — covering 100% of real MS Excel functions in HyperFormula 3.1 plus 148 more (`XLOOKUP`, statistical distributions and tests `GAMMA*`/`BETA*`/`CHISQ*`/`T.*`/`F.*`/`BINOM*`/`LINEST`/`FORECAST.ETS*`, engineering `CONVERT`/`IM*`/`BESSEL*`/`ERF*`, bonds and coupons `PRICE`/`YIELD`/`DURATION`/`ODDF*`/`ODDL*`/`COUP*`/`TBILL*`/`XNPV`/`XIRR`, all 12 `D*` database functions, `FILTERXML`, `BAHTTEXT`, `LET`/`LAMBDA`/`MAP`/`REDUCE`/`SCAN`/`BYROW`/`BYCOL`, `FILTER`/`SORT`/`SEQUENCE`/`GROUPBY`/`PIVOTBY`/`TRIMRANGE`, linear-time PikeVM `REGEX*`, space range intersection `#NULL!`, eta-reduced lambdas, Excel 365 trim-refs `A1:.B100`, Excel Table structured references `Table1[Col]`/`[@Col]`, `@` implicit intersection, spill range `A1#`, and `#SPILL!` conflict detection). On a 50,000-formula multi-sheet DAG, `FormulaEngine` evaluates in `34.7 ms` warm (`4.2 ms` full recalc · `1.0 µs` `set_cell`):

```python
from supaxlsx import Formula, FormulaEngine, Sheet

eng = FormulaEngine(
    [
        Sheet(
            name="Calc",
            header=False,
            data=[
                [
                    Formula("LET(s,SEQUENCE(3,1,10,5),FILTER(s,s>=15))", None),
                    Formula("SUM(A1#)", None),
                ]
            ],
        )
    ]
)
assert eng.get_cell("Calc", 0, 1) == 35
assert eng.get_spill_range("Calc", 0, 0) == {"sheet": 0, "r0": 0, "c0": 0, "r1": 1, "c1": 0}
precs = eng.get_precedents("Calc", 0, 1)
deps = eng.get_dependents("Calc", 0, 0)
eng.set_cell("Calc", 0, 0, 100)
```

### Drop-in compat layers and CLI

```python
from supaxlsx.compat import calamine, openpyxl

wb = openpyxl.load_workbook("report.xlsx", data_only=True)
ws = wb.active

cal = calamine.CalamineWorkbook.from_path("report.xlsx")
grid = cal.get_sheet_by_index(0).to_python()
```

```bash
supaxlsx inspect file.xlsx --json
supaxlsx convert file.xlsx out.csv --eval
supaxlsx eval raw.xlsx -o cached.xlsx
supaxlsx validate file.xlsx --json
```

## API

- **Single-sheet:** `load(fp_or_path, ...)`, `loads(data, ...)`, `dump(data, fp_or_path, ...)`, `dumps(data, ...)`
- **Streaming:** `stream.load(fp_or_path, ...)`, `stream.loads(data, ...)`, `stream.dump(rows, fp_or_path, ...)`, `stream.dumps(rows, ...)`, `stream.writer(fp_or_path, ...)`
- **Workbook:** `workbook.load(fp_or_path, ...)`, `workbook.loads(data, ...)`, `workbook.dump(sheets, fp_or_path, ...)`, `workbook.dumps(sheets, ...)`, `workbook.inspect(source)`, `workbook.evaluate(source)`
- **Formula:** `FormulaEngine(source)` with `get_cell`, `set_cell`, `recalculate`, `get_spill_range`, `get_precedents`, `get_dependents`
- **Compat:** `supaxlsx.compat.openpyxl` (`Workbook`, `load_workbook`) and `supaxlsx.compat.calamine` (`CalamineWorkbook`)
- **Options:** `sheet` (default `0`), `header` (default `True`), `layout` (`"rows"` | `"columns"`), `columns`, `skip`, `limit`, `evaluate`, `strings` (`"shared"` | `"inline"`), `date1904`, `compression_level`, `limits` (`SecurityLimits`)
- **Return shapes:**
  - `header=True`: `frozendict` (native PEP 814 on Python 3.15+, `frozendict` package via `supaxlsx[compat]` on `<3.15`, or `dict` fallback)
  - `header=False`: `tuple` per row
  - `layout="columns"`: mapping of column names to packed `array.array('q')` / `array.array('d')` for numeric columns and tuples for strings

## Development

Run from the repository root with [`just`](https://github.com/casey/just):

```bash
just py check                       # rebuild extension, cargo fmt/clippy/test, ruff, ty, pyright, pytest
just py build                       # build wheel and sdist via uv/maturin
just py test                        # run Rust unit tests and pytest -n auto
just py lint                        # run ruff, ty, pyright, and clippy
just py test-pyodide                # build wasm32 SIMD128 wheel and test in Pyodide
just py benchmark cpython --lib all # run sequential pyperf + isolated RSS benchmarks
```
