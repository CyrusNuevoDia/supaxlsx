# supaxlsx (Python + Rust)

Zero-dependency (`dependencies = []`), native Rust (`pyo3` + `zlib-rs` + `memchr` + `fast-float2`) `.xlsx` reader, streaming engine, encoder, Excel + Excel 365 formula evaluator, migration compat shims, and CLI running on CPython 3.15 (targeting `3.10–3.15`, including PEP 814 native `builtins.frozendict` and free-threaded `3.14t`/`3.15t`).

## Quick Examples

```python
import supaxlsx
from supaxlsx import Formula, FormulaEngine, Sheet

raw = supaxlsx.workbook.dumps(
    [Sheet(name="Calc", data=[["a", "b", "sum"], [10, 20, Formula("A2+B2", None)]])],
    evaluate=True,
)
rows = supaxlsx.loads(raw)  # list[frozendict] on Python 3.15
wb = supaxlsx.workbook.loads(raw)
roundtripped = supaxlsx.workbook.dumps(wb)

eng = FormulaEngine(
    [
        Sheet(
            name="Calc",
            header=False,
            data=[
                [Formula("LET(s,SEQUENCE(3,1,10,5),FILTER(s,s>=15))", None), Formula("SUM(A1#)", None)]
            ],
        )
    ]
)
assert eng.get_cell("Calc", 0, 1) == 35
assert eng.get_spill_range("Calc", 0, 0) == {"sheet": 0, "r0": 0, "c0": 0, "r1": 1, "c1": 0}
precs = eng.get_precedents("Calc", 0, 1)
deps = eng.get_dependents("Calc", 0, 0)

# Constant-memory streaming parse & encode (mirrors supacsv.stream)
for row in supaxlsx.stream.load("large.xlsx"):
    ...

supaxlsx.stream.dump(rows, "large_out.xlsx")
for chunk in supaxlsx.stream.dumps(rows):
    ...
```

## Drop-in Compat Layers

```python
from supaxlsx.compat import openpyxl, calamine

wb = openpyxl.load_workbook("report.xlsx", data_only=True)
ws = wb.active

cal = calamine.CalamineWorkbook.from_path("report.xlsx")
grid = cal.get_sheet_by_index(0).to_python()
```

## CLI

```bash
supaxlsx inspect file.xlsx --json
supaxlsx convert file.xlsx out.csv --eval
supaxlsx eval raw.xlsx -o cached.xlsx
supaxlsx validate file.xlsx
```
