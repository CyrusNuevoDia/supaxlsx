from __future__ import annotations

import json
import os
import subprocess
import time
import zipfile
from io import BytesIO
from pathlib import Path

import openpyxl
import pytest
from openpyxl.utils.datetime import CALENDAR_MAC_1904
from openpyxl.workbook.defined_name import DefinedName
from python_calamine import CalamineWorkbook

import supaxlsx
from supaxlsx import ErrorValue, Formula, FormulaEngine, Sheet

REPO_ROOT = Path(__file__).resolve().parents[2]
CORPUS_PATH = REPO_ROOT / "datasets" / "formula-corpus.json"


def _norm_val(v: object) -> object:
    if isinstance(v, ErrorValue):
        return v.value
    if isinstance(v, Formula):
        return _norm_val(v.value)
    return v


def test_200_plus_corpus_parity_with_ts() -> None:
    raw_corpus = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))
    sheets_map = raw_corpus["sheets"]

    # 1. Evaluate in Rust/Python
    py_sheets = [
        Sheet(
            name=name,
            header=False,
            data=[
                [
                    Formula(cell[1:], None)
                    if isinstance(cell, str) and cell.startswith("=")
                    else cell
                    for cell in row
                ]
                for row in rows
            ],
        )
        for name, rows in sheets_map.items()
    ]
    py_wb = supaxlsx.workbook.evaluate(py_sheets)
    py_tests = next(s["rows"] for s in py_wb["sheets"] if s["name"] == "Tests")
    assert len(py_tests) >= 450  # header + 450+ formulas including Excel 365

    # 2. Evaluate identical corpus in TS engine via Bun and compare element-by-element
    ts_script = """
    import corpus from "../datasets/formula-corpus.json";
    import { workbook } from "./src/sync.ts";
    const supaSheets = Object.entries(corpus.sheets).map(([name, rows]) => ({
      name,
      header: false,
      data: rows.map((row) =>
        row.map((cell) =>
          typeof cell === "string" && cell.startsWith("=")
            ? { formula: cell.slice(1), value: null }
            : cell,
        ),
      ),
    }));
    const wb = workbook.evaluate(supaSheets);
    const tRows = wb.sheets.find((s) => s.name === "Tests").rows;
    const out = tRows.slice(1).map(([id, val]) => [
      id,
      val && typeof val === "object" && "value" in val ? val.value : val,
    ]);
    process.stdout.write(JSON.stringify(out));
    """
    proc = subprocess.run(
        ["bun", "-e", ts_script],
        cwd=REPO_ROOT / "ts",
        check=True,
        capture_output=True,
        text=True,
    )
    ts_pairs = json.loads(proc.stdout)
    assert len(ts_pairs) == len(py_tests) - 1

    for (tid, ts_val), py_row in zip(ts_pairs, py_tests[1:], strict=True):
        assert py_row[0] == tid
        py_val = _norm_val(py_row[1])
        if isinstance(py_val, bool) or isinstance(ts_val, bool):
            assert py_val is ts_val, (
                f"Bool mismatch on {tid}: py={py_val!r} ts={ts_val!r}"
            )
        elif isinstance(py_val, (int, float)) and isinstance(ts_val, (int, float)):
            tol = max(1e-12, abs(float(ts_val)) * 1e-10)
            assert abs(float(py_val) - float(ts_val)) <= tol, (
                f"Float mismatch on {tid}: py={py_val!r} ts={ts_val!r}"
            )
        else:
            assert py_val == ts_val, (
                f"Value mismatch on {tid}: py={py_val!r} ts={ts_val!r}"
            )


def test_cached_writeback_defined_names_and_incremental(tmp_path: Path) -> None:
    inputs = Sheet(
        name="Inputs",
        header=False,
        data=[["Price", "Qty"], [12.5, 4], [8.0, 10]],
    )
    summary = Sheet(
        name="Q1 Summary",
        header=False,
        data=[
            ["Metric", "Value"],
            ["Line1", Formula("Inputs!A2*Inputs!B2", None)],
            ["Line2", Formula("Inputs!A3*Inputs!B3", None)],
            ["Total", Formula("SUM(B2:B3)", None)],
            ["IndirectPrice", Formula('INDIRECT("Inputs!A2")', None)],
        ],
    )
    raw_bytes = supaxlsx.workbook.dumps([inputs, summary])
    eval_bytes = supaxlsx.workbook.dumps([inputs, summary], evaluate=True)
    eval_path = tmp_path / "evaluated.xlsx"
    supaxlsx.workbook.dump([inputs, summary], eval_path, evaluate=True)

    zt = subprocess.run(["zip", "-T", str(eval_path)], capture_output=True, text=True)
    assert zt.returncode == 0, zt.stdout + zt.stderr

    # OpenPyXL data_only=True reads evaluated cached <v> values
    ox = openpyxl.load_workbook(BytesIO(eval_bytes), data_only=True)
    ws = ox["Q1 Summary"]
    assert ws["B2"].value == 50
    assert ws["B3"].value == 80
    assert ws["B4"].value == 130
    assert ws["B5"].value == 12.5

    # python-calamine reads cached values
    cal = CalamineWorkbook.from_object(BytesIO(eval_bytes))
    assert cal.get_sheet_by_name("Q1 Summary").to_python()[1:] == [
        ["Line1", 50],
        ["Line2", 80],
        ["Total", 130],
        ["IndirectPrice", 12.5],
    ]

    # load / loads / load_workbook with evaluate=True on raw uncached workbook
    assert supaxlsx.loads(raw_bytes, sheet="Q1 Summary", evaluate=True) == [
        {"Metric": "Line1", "Value": 50},
        {"Metric": "Line2", "Value": 80},
        {"Metric": "Total", "Value": 130},
        {"Metric": "IndirectPrice", "Value": 12.5},
    ]
    loaded_wb = supaxlsx.workbook.loads(raw_bytes, evaluate=True)
    assert loaded_wb["sheets"][1]["rows"][2]["Value"] == 130

    # Incremental recalculation & to_bytes
    eng = FormulaEngine(raw_bytes)
    assert eng.get_cell("Q1 Summary", 3, 1) == 130
    eng.set_cell("Inputs", 1, 1, 10)  # Line1=125, Total=205
    assert eng.get_cell("Q1 Summary", 1, 1) == 125
    assert eng.get_cell("Q1 Summary", 3, 1) == 205
    rebuilt = eng.to_bytes()
    assert supaxlsx.loads(rebuilt, sheet="Q1 Summary")[2]["Value"] == 205

    # <definedNames> + 1904 epoch check via OpenPyXL fixture
    dn_wb = openpyxl.Workbook()
    dn_wb.epoch = CALENDAR_MAC_1904
    ws_dn = dn_wb.active
    assert ws_dn is not None
    ws_dn.title = "Calc"
    ws_dn["A1"] = 100
    ws_dn["A2"] = "=A1*TAX_RATE"
    dn_wb.defined_names.add(DefinedName("TAX_RATE", attr_text="0.15"))
    bio = BytesIO()
    dn_wb.save(bio)
    dn_bytes = bio.getvalue()
    assert "TAX_RATE" in [
        d["name"] for d in supaxlsx.workbook.inspect(dn_bytes)["defined_names"]
    ]
    dn_eng = FormulaEngine(dn_bytes)
    assert dn_eng.date1904 is True
    assert dn_eng.get_cell("Calc", 1, 0) == pytest.approx(15.0)
    assert zipfile.ZipFile(BytesIO(eval_bytes)).testzip() is None


def test_redteam_safety_and_sparse_full_sheet() -> None:
    cyc_wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="Safety",
                header=False,
                data=[
                    [
                        Formula("B1+1", None),
                        Formula("C1+1", None),
                        Formula("A1+1", None),
                    ],
                    [
                        Formula("A2", None),
                        Formula("1/0", None),
                        Formula("NO_SUCH_FN(1)", None),
                    ],
                    [
                        Formula("SUM(1:1)", None),
                        Formula("BAD_SYNTAX(((", None),
                        Formula("(" * 260 + "1" + ")" * 260, None),
                    ],
                ],
            )
        ]
    )
    rows = cyc_wb["sheets"][0]["rows"]
    assert _norm_val(rows[0][0]) == "#REF!"
    assert _norm_val(rows[0][1]) == "#REF!"
    assert _norm_val(rows[0][2]) == "#REF!"
    assert _norm_val(rows[1][0]) == "#REF!"
    assert _norm_val(rows[1][1]) == "#DIV/0!"
    assert _norm_val(rows[1][2]) == "#NAME?"
    assert _norm_val(rows[2][1]) == "#VALUE!"
    assert _norm_val(rows[2][2]) == "#VALUE!"

    t0 = time.perf_counter()
    sparse_wb = supaxlsx.workbook.evaluate(
        [
            Sheet(name="Sparse", header=False, data=[[5, 10], [15, 20]]),
            Sheet(
                name="Summary",
                header=False,
                data=[[Formula("SUM(Sparse!A:XFD)", None)]],
            ),
        ]
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert sparse_wb["sheets"][1]["rows"][0][0] == 50
    assert elapsed_ms < (100.0 if os.environ.get("CI") else 10.0)


def test_50k_multisheet_dag_performance() -> None:
    sku_rows: list[list[object]] = [["sku", "price", "tax_rate"]]
    for i in range(2000):
        sku_rows.append([f"SKU_{i}", 10.0 + (i % 97) * 0.5, 0.08 + (i % 5) * 0.01])

    order_rows: list[list[object]] = [
        ["sku", "qty", "unit_price", "subtotal", "tax", "discount", "total"]
    ]
    for i in range(10_000):
        r_num = i + 2
        order_rows.append(
            [
                f"SKU_{i % 2000}",
                (i % 20) + 1,
                Formula(f"VLOOKUP(A{r_num},Catalog!A2:C2001,2,FALSE)", None),
                Formula(f"B{r_num}*C{r_num}", None),
                Formula(f"D{r_num}*VLOOKUP(A{r_num},Catalog!A2:C2001,3,FALSE)", None),
                Formula(f"IF(D{r_num}>200,D{r_num}*0.1,0)", None),
                Formula(f"D{r_num}+E{r_num}-F{r_num}", None),
            ]
        )

    sheets = [
        Sheet(name="Catalog", header=False, data=sku_rows),
        Sheet(name="Orders", header=False, data=order_rows),
    ]
    t0 = time.perf_counter()
    eng = FormulaEngine(sheets)
    eval_ms = (time.perf_counter() - t0) * 1000.0

    t1 = time.perf_counter()
    eng.set_cell("Orders", 1, 1, 50)
    edit_ms = (time.perf_counter() - t1) * 1000.0

    eval_budget = 500.0 if os.environ.get("CI") else 75.0
    edit_budget = 10.0 if os.environ.get("CI") else 1.0
    assert eng.get_cell("Orders", 2, 6) == pytest.approx(22.89, abs=1e-6)
    assert eval_ms < eval_budget, (
        f"50k Rust DAG took {eval_ms:.2f} ms (budget < {eval_budget:.0f} ms)"
    )
    assert edit_ms < edit_budget, (
        f"Single-cell edit took {edit_ms:.3f} ms (budget < {edit_budget:.0f} ms)"
    )


def test_dynamic_array_spilling_and_dep_inspection() -> None:
    eng = FormulaEngine(
        [
            Sheet(
                name="Grid",
                header=False,
                data=[
                    ["Limit", "Spill", "SumSpill", "Downstream"],
                    [
                        20,
                        Formula("FILTER(Vals!A1:A4,Vals!A1:A4>=A2)", None),
                        Formula("SUM(B2#)", None),
                        Formula("B3*2", None),
                    ],
                    [None, None, None, None],
                    [None, None, None, None],
                    [None, Formula("SEQUENCE(3,2,1,1)", None), None, None],
                    [None, "BLOCKER", None, None],
                ],
            ),
            Sheet(name="Vals", header=False, data=[[10], [20], [30], [40]]),
        ]
    )

    assert eng.get_cell("Grid", 1, 1) == 20
    assert eng.get_cell("Grid", 2, 1) == 30
    assert eng.get_cell("Grid", 3, 1) == 40
    assert eng.get_cell("Grid", 1, 2) == 90
    assert eng.get_cell("Grid", 1, 3) == 60
    assert eng.get_spill_range("Grid", 1, 1) == {
        "sheet": 0,
        "r0": 1,
        "c0": 1,
        "r1": 3,
        "c1": 1,
    }

    assert _norm_val(eng.get_cell("Grid", 4, 1)) == "#SPILL!"
    eng.set_cell("Grid", 5, 1, None)
    assert eng.get_cell("Grid", 4, 1) == 1
    assert eng.get_cell("Grid", 4, 2) == 2
    assert eng.get_cell("Grid", 6, 2) == 6
    assert eng.get_spill_range("Grid", 4, 1) == {
        "sheet": 0,
        "r0": 4,
        "c0": 1,
        "r1": 6,
        "c1": 2,
    }

    precs = eng.get_precedents("Grid", 1, 1)
    assert {"sheet": 0, "sheet_name": "Grid", "row": 1, "col": 0} in precs
    deps = eng.get_dependents("Grid", 1, 0)
    assert deps == [{"sheet": 0, "sheet_name": "Grid", "row": 1, "col": 1}]


def test_sparse_1m_sheet_dos_limits_incremental_set_and_semantics() -> None:
    import zipfile
    from io import BytesIO

    # 1) Sparse 1M-row sheet from archive: A1, XFD1048576, and aggregates
    bio = BytesIO()
    with zipfile.ZipFile(bio, "w") as zf:
        ct = "application/vnd.openxmlformats-"
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            f'<Default Extension="rels" ContentType="{ct}'
            'package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.sheet.main+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.worksheet+xml"/>'
            "</Types>",
        )
        rt = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
        rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
        zf.writestr(
            "_rels/.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/officeDocument" '
            'Target="xl/workbook.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/worksheet" '
            'Target="worksheets/sheet1.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/'
            'spreadsheetml/2006/main" '
            f'xmlns:r="{rt}">'
            '<sheets><sheet name="Sparse" sheetId="1" r:id="rId1"/></sheets>'
            '<definedNames><definedName name="CycA">CycB+1</definedName>'
            '<definedName name="CycB">CycA+1</definedName></definedNames>'
            "</workbook>",
        )
        zf.writestr(
            "xl/worksheets/sheet1.xml",
            '<?xml version="1.0"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            "<sheetData>"
            '<row r="1">'
            '<c r="B1"><f>SUM(A2:XFD1048576)</f></c>'
            '<c r="C1"><f>COUNTA(A2:XFD1048576)</f></c>'
            '<c r="D1"><f>CycA</f></c></row>'
            '<row r="2"><c r="A2"><v>10</v></c></row>'
            '<row r="1048576"><c r="XFD1048576"><v>32</v></c></row>'
            "</sheetData></worksheet>",
        )

    t0 = time.perf_counter()
    sparse_eng = FormulaEngine(bio.getvalue())
    dt_ms = (time.perf_counter() - t0) * 1000.0
    assert dt_ms < 200.0
    assert sparse_eng.get_cell("Sparse", 0, 1) == 42
    assert sparse_eng.get_cell("Sparse", 0, 2) == 2
    assert _norm_val(sparse_eng.get_cell("Sparse", 0, 3)) == "#REF!"

    # 2) Formula DoS caps & parity edge cases
    eng = FormulaEngine(
        [
            Sheet(
                name="Hi!There",
                header=False,
                data=[
                    [
                        123,
                        Formula("SEQUENCE(2000000)", None),
                        Formula('REPT("a",40000)', None),
                        Formula("ROUND(0.4999999999999,0)", None),
                        Formula('AND("abc")', None),
                        Formula("DATE(10000,1,1)", None),
                        Formula("REDUCE({1,2,3},LAMBDA(a,b,a+b))", None),
                        Formula("INDIRECT(\"'Hi!There'!A1\")", None),
                        Formula('DATEDIF(DATE(2020,1,31),DATE(2020,3,5),"MD")', None),
                        Formula("RADIANS(180)", None),
                        Formula("FACT(5)", None),
                        Formula("AVERAGEA({1,TRUE,2})", None),
                        Formula("XLOOKUP(1,{1,2},{10,20,30})", None),
                        Formula(
                            "LET(f,LAMBDA(self,n,IF(n<=0,1,self(self,n-1)+self(self,n-1))),f(f,30))",
                            None,
                        ),
                    ]
                ],
            )
        ]
    )
    assert _norm_val(eng.get_cell("Hi!There", 0, 1)) == "#NUM!"
    assert _norm_val(eng.get_cell("Hi!There", 0, 2)) == "#VALUE!"
    assert eng.get_cell("Hi!There", 0, 3) == 0
    assert _norm_val(eng.get_cell("Hi!There", 0, 4)) == "#VALUE!"
    assert _norm_val(eng.get_cell("Hi!There", 0, 5)) == "#NUM!"
    assert eng.get_cell("Hi!There", 0, 6) == 6
    assert eng.get_cell("Hi!There", 0, 7) == 123
    assert eng.get_cell("Hi!There", 0, 8) == 3
    assert eng.get_cell("Hi!There", 0, 9) == pytest.approx(3.141592653589793, abs=1e-9)
    assert eng.get_cell("Hi!There", 0, 10) == 120
    assert eng.get_cell("Hi!There", 0, 11) == pytest.approx(4.0 / 3.0)
    assert _norm_val(eng.get_cell("Hi!There", 0, 12)) == "#VALUE!"
    assert _norm_val(eng.get_cell("Hi!There", 0, 13)) == "#CALC!"

    # 3) Incremental set_cell: scalar overwrite, cycle break, open range, spill edit
    inc = FormulaEngine(
        [
            Sheet(
                name="S",
                header=False,
                data=[
                    [
                        10,
                        Formula("A1*2", None),
                        Formula("SUM(A:A)", None),
                        Formula("B2+1", None),
                    ],
                    [20, Formula("D1", None), Formula("SEQUENCE(3,1,1,1)", None), None],
                ],
            )
        ]
    )
    assert inc.get_cell("S", 0, 2) == 30
    assert _norm_val(inc.get_cell("S", 0, 3)) == "#REF!"
    # Overwrite formula B1 with scalar
    inc.set_cell("S", 0, 1, 99)
    assert inc.get_cell("S", 0, 1) == 99
    # Edit scalar inside spill range C3 -> anchor becomes #SPILL!, edit preserved
    inc.set_cell("S", 2, 2, "KEEP")
    assert inc.get_cell("S", 2, 2) == "KEEP"
    assert _norm_val(inc.get_cell("S", 1, 2)) == "#SPILL!"
    # Break cycle B2 -> scalar
    inc.set_cell("S", 1, 1, 5)
    assert inc.get_cell("S", 0, 3) == 6


def test_volatile_functions() -> None:
    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="Volatile",
                header=False,
                data=[
                    [
                        Formula("TODAY()", None),
                        Formula("NOW()", None),
                        Formula("TODAY()=INT(NOW())", None),
                        Formula("RAND()", None),
                        Formula("RANDBETWEEN(10, 20)", None),
                    ]
                ],
            )
        ]
    )
    row = wb["sheets"][0]["rows"][0]
    today = row[0]
    now = row[1]
    eq_int = row[2]
    rand = row[3]
    rand_between = row[4]

    assert isinstance(today, (int, float))
    assert float(today).is_integer()
    assert today > 45_000
    assert isinstance(now, (int, float))
    assert today <= now < today + 1
    assert eq_int is True
    assert isinstance(rand, (int, float))
    assert 0.0 <= rand < 1.0
    assert isinstance(rand_between, (int, float))
    assert float(rand_between).is_integer()
    assert 10 <= rand_between <= 20


def test_implicit_intersection_operator() -> None:
    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="Intersect",
                header=False,
                data=[
                    [10, None, 100, 200, 300],
                    [20, Formula("@A1:A5", None), None, Formula("@C1:E1", None), None],
                    [30, None, None, None, None],
                    [40, Formula("@A1:A5*2", None), None, None, None],
                    [50, None, None, None, None],
                    [None, None, None, None, None],
                    [None, None, None, None, None],
                    [None, Formula("@A1:A5", None), None, None, None],
                ],
            )
        ]
    )
    rows = wb["sheets"][0]["rows"]
    assert rows[1][1] == 20
    assert rows[1][3] == 200
    assert rows[3][1] == 80
    assert _norm_val(rows[7][1]) == "#VALUE!"


def test_excel_table_structured_references() -> None:
    bio = BytesIO()
    ct = "application/vnd.openxmlformats-"
    rt = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    ss_ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"

    with zipfile.ZipFile(bio, "w") as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            f'<Default Extension="rels" ContentType="{ct}'
            'package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.sheet.main+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.worksheet+xml"/>'
            f'<Override PartName="/xl/tables/table1.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.table+xml"/>'
            "</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/officeDocument" '
            'Target="xl/workbook.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/worksheet" '
            'Target="worksheets/sheet1.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/workbook.xml",
            f'<?xml version="1.0"?><workbook xmlns="{ss_ns}" xmlns:r="{rt}">'
            '<sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets>'
            "</workbook>",
        )
        zf.writestr(
            "xl/worksheets/_rels/sheet1.xml.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/table" '
            'Target="../tables/table1.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/tables/table1.xml",
            f'<?xml version="1.0"?><table xmlns="{ss_ns}" id="1" name="Table1" '
            'displayName="Table1" ref="A1:D5" headerRowCount="1" totalsRowCount="1">'
            '<tableColumns count="4">'
            '<tableColumn id="1" name="Item"/>'
            '<tableColumn id="2" name="Qty"/>'
            '<tableColumn id="3" name="Price"/>'
            '<tableColumn id="4" name="Total"/>'
            "</tableColumns></table>",
        )
        zf.writestr(
            "xl/worksheets/sheet1.xml",
            f'<?xml version="1.0"?><worksheet xmlns="{ss_ns}" xmlns:r="{rt}">'
            "<sheetData>"
            '<row r="1">'
            '<c r="A1" t="inlineStr"><is><t>Item</t></is></c>'
            '<c r="B1" t="inlineStr"><is><t>Qty</t></is></c>'
            '<c r="C1" t="inlineStr"><is><t>Price</t></is></c>'
            '<c r="D1" t="inlineStr"><is><t>Total</t></is></c>'
            '<c r="F1"><f>SUM(Table1[[#Data],[Total]])</f></c>'
            "</row>"
            '<row r="2">'
            '<c r="A2" t="inlineStr"><is><t>Apple</t></is></c>'
            '<c r="B2"><v>3</v></c>'
            '<c r="C2"><v>1.5</v></c>'
            '<c r="D2"><f>[@Qty]*[@Price]</f></c>'
            '<c r="F2"><f>Table1[[#Totals],[Total]]</f></c>'
            "</row>"
            '<row r="3">'
            '<c r="A3" t="inlineStr"><is><t>Banana</t></is></c>'
            '<c r="B3"><v>4</v></c>'
            '<c r="C3"><v>2</v></c>'
            '<c r="D3"><f>[@Qty]*[@Price]</f></c>'
            '<c r="E3"><f>Table1[[#This Row],[Qty]]</f></c>'
            '<c r="F3"><f>Table1[[#Headers],[Item]]</f></c>'
            "</row>"
            '<row r="4">'
            '<c r="A4" t="inlineStr"><is><t>Cherry</t></is></c>'
            '<c r="B4"><v>2</v></c>'
            '<c r="C4"><v>5</v></c>'
            '<c r="D4"><f>[@Qty]*[@Price]</f></c>'
            '<c r="F4"><f>SUM(Table1[[Qty]:[Price]])</f></c>'
            "</row>"
            '<row r="5">'
            '<c r="A5" t="inlineStr"><is><t>Total</t></is></c>'
            '<c r="D5"><f>SUM(Table1[Total])</f></c>'
            '<c r="F5"><f>INDEX(Table1[Item], 2)</f></c>'
            "</row>"
            "</sheetData>"
            '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
            "</worksheet>",
        )

    xlsx_bytes = bio.getvalue()
    eng = FormulaEngine(xlsx_bytes)
    assert eng.get_cell("Sales", 1, 3) == pytest.approx(4.5)
    assert eng.get_cell("Sales", 2, 3) == pytest.approx(8.0)
    assert eng.get_cell("Sales", 3, 3) == pytest.approx(10.0)
    assert eng.get_cell("Sales", 4, 3) == pytest.approx(22.5)
    assert eng.get_cell("Sales", 0, 5) == pytest.approx(22.5)
    assert eng.get_cell("Sales", 1, 5) == pytest.approx(22.5)
    assert eng.get_cell("Sales", 2, 5) == "Item"
    assert eng.get_cell("Sales", 3, 5) == pytest.approx(17.5)
    assert eng.get_cell("Sales", 4, 5) == "Banana"
    assert eng.get_cell("Sales", 2, 4) == 4

    parsed = supaxlsx.loads(xlsx_bytes, sheet="Sales", evaluate=True, header=False)
    assert parsed[1][3] == pytest.approx(4.5)
    assert parsed[4][3] == pytest.approx(22.5)
    assert parsed[4][5] == "Banana"
