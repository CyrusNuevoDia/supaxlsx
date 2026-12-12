from __future__ import annotations

import io
import os
import struct
import subprocess
import sys
import tempfile
import time
import zipfile
import zlib
from pathlib import Path
from typing import Any, cast

import openpyxl as real_openpyxl
import pytest
from python_calamine import CalamineWorkbook as RealCalamineWorkbook

import supaxlsx
from supaxlsx import (
    Alignment,
    Border,
    BorderEdge,
    Cell,
    ErrorValue,
    Formula,
    FormulaEngine,
    SecurityLimits,
    Sheet,
    Style,
    XLSXError,
    XLSXLimitError,
)
from supaxlsx.compat import calamine as compat_calamine
from supaxlsx.compat import openpyxl as compat_openpyxl

WB_XML = (
    b'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    b'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    b'<sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'
)
RELS_XML = (
    b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
    b'relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/'
    b'officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    b"</Relationships>"
)


def _minimal_xlsx(overrides: dict[str, bytes] | None = None) -> bytes:
    entries: dict[str, bytes] = {
        "_rels/.rels": (
            b'<?xml version="1.0"?><Relationships xmlns="http://schemas.'
            b'openxmlformats.org/package/2006/relationships"><Relationship '
            b'Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/'
            b'2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            b"</Relationships>"
        ),
        "xl/workbook.xml": WB_XML,
        "xl/_rels/workbook.xml.rels": RELS_XML,
        "xl/worksheets/sheet1.xml": (
            b'<?xml version="1.0"?><worksheet><sheetData>'
            b'<row r="1"><c r="A1" t="inlineStr"><is><t>k</t></is></c></row>'
            b'<row r="2"><c r="A2"><v>42</v></c></row>'
            b"</sheetData></worksheet>"
        ),
    }
    if overrides:
        entries.update(overrides)
    bio = io.BytesIO()
    with zipfile.ZipFile(bio, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for k, v in entries.items():
            zf.writestr(k, v)
    return bio.getvalue()


def test_zip64_u64_overflow_multi_entry_limit_liar_bombs_and_chunk_boundary() -> None:
    # 1a. Missing ZIP64 extra field when sentinel 0xFFFFFFFF is present -> XLSXError
    base = supaxlsx.dumps([{"a": 1}])
    buf = bytearray(base)
    cd_pos = buf.rfind(b"PK\x01\x02")
    assert cd_pos >= 0
    struct.pack_into("<I", buf, cd_pos + 24, 0xFFFF_FFFF)
    with pytest.raises(XLSXError):
        supaxlsx.workbook.inspect(bytes(buf))

    # 1b. Crafted ZIP64 local_header_offset near u64::MAX must reject (no panic)
    payload = b"hello"
    name_b = b"a.txt"
    extra = struct.pack("<HHQ", 0x0001, 8, 0xFFFF_FFFF_FFFF_FFF5)
    crc = zlib.crc32(payload) & 0xFFFF_FFFF
    lh = (
        struct.pack(
            "<IHHHHHIIIHH",
            0x0403_4B50,
            20,
            0,
            0,
            0,
            0,
            crc,
            len(payload),
            len(payload),
            len(name_b),
            0,
        )
        + name_b
        + payload
    )
    cd = (
        struct.pack(
            "<IHHHHHHIIIHHHHHII",
            0x0201_4B50,
            45,
            45,
            0,
            0,
            0,
            0,
            crc,
            len(payload),
            len(payload),
            len(name_b),
            len(extra),
            0,
            0,
            0,
            0,
            0xFFFF_FFFF,
        )
        + name_b
        + extra
    )
    eocd = struct.pack("<IHHHHIIH", 0x0605_4B50, 0, 0, 1, 1, len(cd), len(lh), 0)
    with pytest.raises(XLSXError):
        supaxlsx.workbook.inspect(lh + cd + eocd)

    # 2. OwnedZipArchive enforces max_uncompressed_bytes across multiple entries
    multi = _minimal_xlsx(
        {
            "xl/media/p1.bin": b"A" * 600_000,
            "xl/sharedStrings.xml": (
                b"<sst><si><t>" + (b"B" * 600_000) + b"</t></si></sst>"
            ),
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>'
                + (b"C" * 600_000)
                + b"</t></is></c></row></sheetData></worksheet>"
            ),
        }
    )
    limits = SecurityLimits(
        max_entry_uncompressed_bytes=800_000,
        max_uncompressed_bytes=1_000_000,
    )
    with pytest.raises(XLSXLimitError):
        supaxlsx.loads(multi, header=False, limits=limits)
    with pytest.raises(XLSXLimitError):
        for _ in supaxlsx.stream.loads(multi, header=False, limits=limits):
            pass

    # 3. Liar-header ZIP bomb aborted mid-stream across batch & stream
    sheet_60k = (
        b'<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>'
        + (b"Z" * 65_536)
        + b"</t></is></c></row></sheetData></worksheet>"
    )
    liar = bytearray(_minimal_xlsx({"xl/worksheets/sheet1.xml": sheet_60k}))
    sheet_cd = liar.find(b"PK\x01\x02", 0)
    while sheet_cd != -1:
        nlen = struct.unpack_from("<H", liar, sheet_cd + 28)[0]
        if b"sheet1.xml" in liar[sheet_cd + 46 : sheet_cd + 46 + nlen]:
            struct.pack_into("<I", liar, sheet_cd + 24, 32)
            break
        sheet_cd = liar.find(b"PK\x01\x02", sheet_cd + 4)
    with pytest.raises(XLSXError):
        supaxlsx.loads(bytes(liar), header=False)

    # 4. 256KB chunk-boundary keep_cols consistency (must NOT drift between chunks)
    rows_big = [{"a": r, "b": None} for r in range(6000)]
    rows_big.append({"a": 6000, "b": 9999})
    big_sparse = supaxlsx.dumps(rows_big)
    batch_rows = supaxlsx.loads(big_sparse, columns=["b"])
    stream_rows = list(supaxlsx.stream.loads(big_sparse, columns=["b"]))
    assert len(batch_rows) == len(stream_rows) == 6001
    assert batch_rows[-1]["b"] == 9999

    # 5. stream.loads with Formula{SstIdx} header must not panic
    sst_hdr = _minimal_xlsx(
        {
            "xl/sharedStrings.xml": b"<sst><si><t>HdrFromSst</t></si></sst>",
            "xl/worksheets/sheet1.xml": (
                b"<worksheet><sheetData>"
                b'<row r="1"><c r="A1" t="s"><f>UPPER("hdr")</f><v>0</v></c></row>'
                b'<row r="2"><c r="A2"><v>123</v></c></row>'
                b"</sheetData></worksheet>"
            ),
        }
    )
    assert list(supaxlsx.stream.loads(sst_hdr, formulas=True)) == [{"HdrFromSst": 123}]


def test_xml_ooxml_columnar_nulls_opc_writer_injection_and_dates() -> None:
    # 1. Columnar Ints/Floats ragged null promotion (must keep None, never 0 or NaN)
    ragged = supaxlsx.dumps([{"a": 1}, {"a": 2, "b": 10}, {"a": 3}])
    cols = supaxlsx.loads(ragged, layout="columns", header=False)
    assert list(cols[1]) == ["b", None, 10, None]
    assert list(supaxlsx.loads(ragged, layout="columns")["b"]) == [None, 10, None]
    ragged_f = supaxlsx.dumps([{"a": 1.5}, {"a": 2.5, "b": 1.25}, {"a": 3.5}])
    cols_f = supaxlsx.loads(ragged_f, layout="columns", header=False)
    assert list(cols_f[1]) == ["b", None, 1.25, None]

    # Empty sheet layout="columns" returns empty frozendict (not tuple)
    empty_cols = supaxlsx.loads(
        _minimal_xlsx(
            {"xl/worksheets/sheet1.xml": b"<worksheet><sheetData/></worksheet>"}
        ),
        layout="columns",
    )
    assert len(empty_cols) == 0
    assert isinstance(empty_cols, dict) or type(empty_cols).__name__ == "frozendict"

    # 2. Numeric char refs: long zeros valid, uppercase &#X and surrogate rejected
    charrefs = _minimal_xlsx(
        {
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="1">'
                b'<c r="A1" t="inlineStr"><is>'
                b"<t>&#00000000000000000065;</t></is></c>"
                b'<c r="B1" t="str"><v><![CDATA[&amp;]]></v></c>'
                b'<c r="C1" t="e"><v/></c></row>'
                b"</sheetData></worksheet>"
            )
        }
    )
    row = supaxlsx.loads(charrefs, header=False)[0]
    assert row[0] == "A"
    assert row[1] == "&amp;"
    assert row[2] == ErrorValue("#VALUE!")

    for bad_ref_xml in [b"&#X41;", b"&#xD800;"]:
        bad_charref = _minimal_xlsx(
            {
                "xl/worksheets/sheet1.xml": (
                    b'<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr">'
                    b"<is><t>"
                    + bad_ref_xml
                    + b"</t></is></c></row></sheetData></worksheet>"
                )
            }
        )
        with pytest.raises(XLSXError):
            supaxlsx.loads(bad_charref, header=False)

    # 3. styles.xml attribute injection escaped cleanly
    inj = supaxlsx.dumps(
        [
            [
                Cell(
                    value=1,
                    style=Style(
                        border=Border(
                            left=BorderEdge(style=cast(Any, 'thin"><injected attr="'))
                        ),
                        alignment=Alignment(horizontal=cast(Any, 'center"/><evil a="')),
                    ),
                )
            ]
        ],
        header=False,
    )
    with zipfile.ZipFile(io.BytesIO(inj)) as zf:
        sxml = zf.read("xl/styles.xml").decode("utf-8")
        assert "<injected" not in sxml
        assert "<evil" not in sxml

    # 4. OPC External rel ignored, %20 decoded, CDATA in styles.xml, extreme serials
    ext_pct = _minimal_xlsx(
        {
            "xl/_rels/workbook.xml.rels": (
                b'<Relationships xmlns="http://schemas.openxmlformats.org/package/'
                b'2006/relationships"><Relationship Id="rExt" '
                b'Target="https://evil.example/styles.xml" TargetMode="External" '
                b'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                b'relationships/styles"/><Relationship Id="rId1" Type="http://'
                b"schemas.openxmlformats.org/officeDocument/2006/relationships/"
                b'worksheet" Target="worksheets/Sheet%201.xml"/></Relationships>'
            ),
            "xl/worksheets/Sheet 1.xml": (
                b"<worksheet><sheetData>"
                b'<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row>'
                b'<row r="2"><c r="A2" s="1"><v>1e12</v></c></row>'
                b"</sheetData></worksheet>"
            ),
            "xl/styles.xml": (
                b"<styleSheet><!-- c --><![CDATA[ignored]]>"
                b'<numFmts count="1"><numFmt numFmtId="164" '
                b'formatCode="yyyy-mm-dd"/></numFmts>'
                b'<cellXfs count="2"><xf numFmtId="0"/>'
                b'<xf numFmtId="164" applyNumberFormat="1"/></cellXfs>'
                b"</styleSheet>"
            ),
        }
    )
    assert supaxlsx.loads(ext_pct, dates="iso") == [{"d": 1e12}]


def test_formula_dos_sparse_xfd1m_and_semantics_oracle() -> None:
    rec_bomb = (
        "LAMBDA(f,n,IF(n<=0,1,f(f,n-1)+f(f,n-1)))"
        "(LAMBDA(f,n,IF(n<=0,1,f(f,n-1)+f(f,n-1))),25)"
    )
    dos = supaxlsx.dumps(
        [
            [Formula("MAKEARRAY(2000,2000,LAMBDA(r,c,1))", None)],
            [Formula("ROWS(VSTACK(SEQUENCE(500000,1),SEQUENCE(1,16384)))", None)],
            [Formula(rec_bomb, None)],
            [Formula('REPT("x", 32768)', None)],
            [Formula('CONCAT(REPT("x", 20000), REPT("y", 20000))', None)],
        ],
        header=False,
    )
    rows = supaxlsx.loads(dos, header=False, evaluate=True)
    assert rows[0][0] == ErrorValue("#NUM!")
    assert rows[1][0] == ErrorValue("#NUM!")
    assert rows[2][0] == ErrorValue("#CALC!")
    assert rows[3][0] == ErrorValue("#VALUE!")
    assert rows[4][0] == ErrorValue("#VALUE!")

    # Cyclic defined name -> #REF!
    cyc = _minimal_xlsx(
        {
            "xl/workbook.xml": (
                b'<workbook xmlns="http://schemas.openxmlformats.org/'
                b'spreadsheetml/2006/main" '
                b'xmlns:r="http://schemas.openxmlformats.org/'
                b'officeDocument/2006/relationships">'
                b'<sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>'
                b'<definedNames><definedName name="A">B</definedName>'
                b'<definedName name="B">A</definedName></definedNames></workbook>'
            ),
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="1"><c r="A1"><f>A</f><v/></c>'
                b"</row></sheetData></worksheet>"
            ),
        }
    )
    assert supaxlsx.loads(cyc, header=False, evaluate=True) == [(ErrorValue("#REF!"),)]

    # Incremental spill/cycle/overwrite parity & Excel 365 semantics
    eng = FormulaEngine(
        [
            Sheet(
                name="Hi!There",
                header=False,
                data=[
                    ["a", 1, 10],
                    ["b", 2, 20],
                    [None, Formula("1/0", None), 30],
                ],
            ),
            Sheet(
                name="Sem",
                header=False,
                data=[
                    [Formula("1e308*10", None)],
                    [Formula("REDUCE({2,3,4},LAMBDA(a,b,a*b))", None)],
                    [Formula("MAP(1/0,LAMBDA(x,ISERROR(x)))", None)],
                    [
                        Formula(
                            "XLOOKUP(\"a\",'Hi!There'!A1:A3,'Hi!There'!B1:B2)",
                            None,
                        )
                    ],
                    [Formula("INDIRECT(\"'Hi!There'!C2\")", None)],
                    [Formula("RADIANS(180)", None)],
                    [Formula("FACT(5)", None)],
                    [Formula('DATEDIF(DATE(2020,1,20),DATE(2020,2,5),"MD")', None)],
                ],
            ),
        ]
    )
    assert eng.get_cell(1, 0, 0) == ErrorValue("#NUM!")
    assert eng.get_cell(1, 1, 0) == 24
    assert eng.get_cell(1, 2, 0) is True
    assert eng.get_cell(1, 3, 0) == ErrorValue("#VALUE!")
    assert eng.get_cell(1, 4, 0) == 20
    assert eng.get_cell(1, 5, 0) == pytest.approx(3.141592653589793)
    assert eng.get_cell(1, 6, 0) == 120
    assert eng.get_cell(1, 7, 0) == 16

    assert eng.get_precedents(0, 0, 16_384) == []
    assert eng.get_precedents(1, 0, 16_384) == []


def test_compat_openpyxl_calamine_and_cli_hardening() -> None:
    # openpyxl compat: blank rows, cell(None), A1:B2 range, cached data_only, 1904
    raw = _minimal_xlsx(
        {
            "xl/workbook.xml": (
                b'<workbook xmlns="http://schemas.openxmlformats.org/'
                b'spreadsheetml/2006/main" '
                b'xmlns:r="http://schemas.openxmlformats.org/'
                b'officeDocument/2006/relationships">'
                b'<workbookPr date1904="1"/>'
                b'<sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>'
                b"</workbook>"
            ),
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c>'
                b'<c r="B1"><f>1+1</f><v>999</v></c></row>'
                b'<row r="3"><c r="A3"><v>5</v></c></row>'
                b"</sheetData></worksheet>"
            ),
        }
    )
    owb_cached = compat_openpyxl.load_workbook(io.BytesIO(raw), data_only=True)
    assert owb_cached["S1"]["B1"].value == 999
    assert owb_cached["S1"]["A2"].value is None
    assert owb_cached["S1"]["A3"].value == 5
    rng = owb_cached["S1"]["A1:B3"]
    assert len(rng) == 3 and len(rng[0]) == 2
    owb_cached["S1"].cell(1, 1, value=None)
    assert owb_cached["S1"]["A1"].value is None
    out_io = io.BytesIO()
    owb_cached.save(out_io)
    assert supaxlsx.workbook.inspect(out_io.getvalue())["date1904"] is True

    # calamine compat oracle against python_calamine (ragged padding & empty area trim)
    cal_raw = _minimal_xlsx(
        {
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="2">'
                b'<c r="B2" t="inlineStr"><is><t>a</t></is></c>'
                b'<c r="C2"><v>42</v></c></row>'
                b'<row r="3"><c r="B3"><v>7</v></c></row>'
                b"</sheetData></worksheet>"
            )
        }
    )
    real_c = (
        RealCalamineWorkbook.from_object(io.BytesIO(cal_raw))
        .get_sheet_by_index(0)
        .to_python()
    )
    comp_c = (
        compat_calamine.CalamineWorkbook.from_object(io.BytesIO(cal_raw))
        .get_sheet_by_index(0)
        .to_python()
    )
    assert comp_c == real_c

    err_cal = _minimal_xlsx(
        {
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="1">'
                b'<c r="A1" t="e"><v>#DIV/0!</v></c></row></sheetData></worksheet>'
            )
        }
    )
    assert compat_calamine.CalamineWorkbook.from_object(
        io.BytesIO(err_cal)
    ).get_sheet_by_index(0).to_python() == [["#DIV/0!"]]

    # CLI --sheet -1 & malformed XML validate
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "two.xlsx"
        supaxlsx.workbook.dump(
            [
                Sheet(name="A", data=[{"x": 1}]),
                Sheet(name="B", data=[{"y": 99}]),
            ],
            p,
        )
        csv_p = Path(td) / "out.csv"
        res = subprocess.run(
            [
                sys.executable,
                "-m",
                "supaxlsx.cli",
                "convert",
                str(p),
                str(csv_p),
                "--sheet",
                "-1",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert res.returncode == 0
        assert "99" in csv_p.read_text(encoding="utf-8")

        bad_p = Path(td) / "bad.xlsx"
        bad_p.write_bytes(_minimal_xlsx({"docProps/app.xml": b"<Properties><Broken>"}))
        res_bad = subprocess.run(
            [sys.executable, "-m", "supaxlsx.cli", "validate", str(bad_p)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert res_bad.returncode == 1
        assert not Path(os.fspath(td) + "/none").exists()


def test_1m_cell_single_sheet_sparse_xfd1m() -> None:
    sparse = _minimal_xlsx(
        {
            "xl/worksheets/sheet1.xml": (
                b'<worksheet><sheetData><row r="1">'
                b'<c r="A1"><v>10</v></c>'
                b'<c r="B1"><f>SUM(A2:XFD1048576)</f></c>'
                b'<c r="C1"><f>COUNTA(A2:XFD1048576)</f></c>'
                b'<c r="XFD1"><v>20</v></c></row>'
                b'<row r="1048576"><c r="A1048576"><v>30</v></c>'
                b'<c r="XFD1048576"><v>40</v></c></row>'
                b"</sheetData></worksheet>"
            )
        }
    )
    t0 = time.perf_counter()
    eng = FormulaEngine(sparse)
    assert eng.get_cell(0, 0, 1) == 70
    assert eng.get_cell(0, 0, 2) == 2
    assert (time.perf_counter() - t0) < (0.5 if os.environ.get("CI") else 0.1)

    rows = supaxlsx.loads(sparse, header=False, evaluate=True)
    assert len(rows) == 2
    assert rows[0][1] == 70
    assert rows[1][16_383] == 40


def test_1m_cell_single_sheet_dense_ultrawide_and_formulas(tmp_path: Path) -> None:
    # 1. 100k x 10 (1M cells) streaming write, columnar & stream read, calamine oracle
    out_p = tmp_path / "dense_1m.xlsx"
    with supaxlsx.stream.writer(out_p) as sw:
        sw.begin_sheet(
            "Dense1M",
            header=["id", "k", "v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7"],
        )
        for r in range(100_000):
            sw.write_row(
                [
                    r,
                    f"k_{r & 63}",
                    r * 0.5,
                    r % 97,
                    r + 1,
                    r + 2,
                    r + 3,
                    r + 4,
                    r + 5,
                    r + 6,
                ]
            )
    raw = out_p.read_bytes()

    cols = supaxlsx.loads(raw, layout="columns")
    assert len(cols["id"]) == 100_000
    assert cols["v7"][99_999] == 100_005

    stream_count = sum(1 for _ in supaxlsx.stream.loads(raw))
    assert stream_count == 100_000

    # Cross-check head & total row count against python_calamine oracle
    cal = (
        RealCalamineWorkbook.from_object(io.BytesIO(raw))
        .get_sheet_by_index(0)
        .to_python()
    )
    assert len(cal) == 100_001
    assert cal[100_000][9] == 100_005

    # 2. 64 x 16,384 (1,048,576 data cells) streaming write + columnar read
    wide_p = tmp_path / "wide_1m.xlsx"
    headers = [f"c{c}" for c in range(16_384)]
    with supaxlsx.stream.writer(wide_p) as sw:
        sw.begin_sheet("Wide1M", header=headers)
        for r in range(64):
            sw.write_row([r + c for c in range(16_384)])
    wide_buf = wide_p.read_bytes()
    rows = supaxlsx.loads(wide_buf, header=False)
    assert len(rows) == 65
    assert rows[64][16_383] == 63 + 16_383

    col_proj = supaxlsx.loads(wide_buf, layout="columns", columns=["c0", "c16383"])
    assert col_proj["c16383"][63] == 63 + 16_383

    # 3. 100k x 10 (1M cells incl. 500k formulas): FormulaEngine + set_cell
    calc_p = tmp_path / "calc_1m.xlsx"
    with supaxlsx.stream.writer(calc_p) as sw:
        sw.begin_sheet(
            "Calc1M", header=["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]
        )
        for r in range(100_000):
            xr = r + 2
            sw.write_row(
                [
                    r,
                    r % 50,
                    r % 7,
                    1,
                    2,
                    Formula(f"A{xr}+B{xr}", None),
                    Formula(f"F{xr}*2", None),
                    Formula(f"IF(C{xr}=0,D{xr},E{xr})", None),
                    Formula(f"SUM(A{xr},D{xr},H{xr})", None),
                    Formula(f"G{xr}+I{xr}", None),
                ]
            )
    fbuf = calc_p.read_bytes()
    eng = FormulaEngine(fbuf)
    assert eng.get_cell(0, 10, 9) == 48
    t0 = time.perf_counter()
    eng.set_cell(0, 10, 0, 100)
    assert (time.perf_counter() - t0) < (0.05 if os.environ.get("CI") else 0.01)
    assert eng.get_cell(0, 10, 9) == 321

    rt_wb = real_openpyxl.load_workbook(
        io.BytesIO(supaxlsx.dumps([{"a": 1}])), data_only=False
    )
    assert rt_wb.active is not None and rt_wb.active["A2"].value == 1


def test_differential_parallel_loads_vs_stream_and_pigz_dumps() -> None:
    from datetime import datetime

    n_rows = 30_000
    rows: list[list[Any]] = []
    for i in range(n_rows):
        rows.append(
            [
                i if i % 2 == 0 else -i,
                round(((i * 37) % 10_000) / 100.0, 2),
                f"lbl_{i & 63} & <tag>" if i % 7 != 0 else None,
                i % 3 == 0,
                datetime(2024, (i % 12) + 1, (i % 28) + 1),
                f"note_{i & 15}",
            ]
        )
    headers = ["id", "amt", "lbl", "flag", "dt", "note"]

    for strings in ("shared", "inline"):
        for level in (0, 1, 6):
            raw = supaxlsx.dumps(
                rows,
                header=headers,
                strings=strings,
                compression_level=level,
            )
            with zipfile.ZipFile(io.BytesIO(raw)) as zf:
                assert zf.testzip() is None
                assert (
                    zf.getinfo("xl/worksheets/sheet1.xml").file_size >= 2 * 1024 * 1024
                )

            par_rows = supaxlsx.loads(raw, layout="rows")
            stream_rows = list(supaxlsx.stream.loads(raw))
            assert par_rows == stream_rows
            assert len(par_rows) == n_rows

            par_cols = supaxlsx.loads(raw, layout="columns")
            assert len(par_cols["id"]) == n_rows
            assert list(par_cols["id"]) == [r[0] for r in rows]
            assert list(par_cols["amt"]) == [r[1] for r in rows]
            assert list(par_cols["lbl"]) == [r[2] for r in rows]
            assert list(par_cols["flag"]) == [r[3] for r in rows]
            assert list(par_cols["dt"]) == [r[4] for r in rows]

            proj_cols = supaxlsx.loads(raw, layout="columns", columns=["lbl", 0, "dt"])
            assert list(proj_cols["lbl"]) == [r[2] for r in rows]
            assert list(proj_cols["id"]) == [r[0] for r in rows]
            assert list(proj_cols["dt"]) == [r[4] for r in rows]

    # Verify numeric array dumps at level 1 & 6 against python_calamine oracle
    import array

    col_data = {
        "x": array.array("d", [i * 0.25 for i in range(30_000)]),
        "y": array.array("q", [i - 15_000 for i in range(30_000)]),
    }
    for level in (0, 1, 6):
        raw_cols = supaxlsx.dumps(col_data, compression_level=level)
        with zipfile.ZipFile(io.BytesIO(raw_cols)) as zf:
            assert zf.testzip() is None
        cal = (
            RealCalamineWorkbook.from_object(io.BytesIO(raw_cols))
            .get_sheet_by_index(0)
            .to_python()
        )
        assert len(cal) == 30_001
        assert cal[30_000] == [29_999 * 0.25, 29_999 - 15_000]
