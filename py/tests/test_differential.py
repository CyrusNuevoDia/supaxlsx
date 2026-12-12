from __future__ import annotations

import importlib.util
import posixpath
import subprocess
import xml.etree.ElementTree as ET
import zipfile
from datetime import date, datetime
from pathlib import Path
from typing import Literal

import fastexcel
import openpyxl
import python_calamine
import xlsxwriter

import supaxlsx


def test_differential_against_openpyxl_calamine_fastexcel_and_xlsxwriter(
    tmp_path: Path,
) -> None:
    # 1. Generate workbook with openpyxl & verify against calamine/fastexcel/openpyxl
    op_path = tmp_path / "oracle_openpyxl.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Orders"
    ws.append(["id", "customer", "amount", "paid", "created", "calc"])
    ws.append([1, "Ada & <Co>", 123.45, True, datetime(2025, 3, 10, 0, 0, 0), 246.9])
    ws.append([2, "  padded  ", -0.5, False, datetime(2024, 12, 25, 0, 0, 0), -1.0])
    ws.append([3, "Emoji 🚀 日本語", 0, True, datetime(2025, 3, 10, 0, 0, 0), 0])

    ws2 = wb.create_sheet("Second")
    ws2.append(["k", "v"])
    ws2.append(["alpha", 10])
    ws2.append(["beta", 20])
    wb.save(op_path)

    cal_wb = python_calamine.CalamineWorkbook.from_path(str(op_path))
    cal_rows = cal_wb.get_sheet_by_name("Orders").to_python(skip_empty_area=False)
    fe_sheet = fastexcel.read_excel(op_path).load_sheet("Orders")
    supa_rows = supaxlsx.load(op_path, sheet="Orders", header=False)

    assert len(supa_rows) == len(cal_rows)
    for r_idx, (s_row, c_row) in enumerate(zip(supa_rows, cal_rows)):
        for c_idx, (sv, cv) in enumerate(zip(s_row, c_row)):
            if isinstance(sv, datetime) and type(cv) is date:
                assert sv.date() == cv, f"date mismatch at ({r_idx}, {c_idx})"
            else:
                assert sv == cv, f"mismatch at ({r_idx}, {c_idx})"
    if importlib.util.find_spec("polars") is not None:
        assert supaxlsx.load(op_path, sheet="Orders") == fe_sheet.to_polars().to_dicts()

    # 2. Generate workbook with xlsxwriter & verify supaxlsx reads identically
    xw_path = tmp_path / "oracle_xlsxwriter.xlsx"
    xw = xlsxwriter.Workbook(str(xw_path))
    xws = xw.add_worksheet("Metrics")
    date_fmt = xw.add_format({"num_format": "yyyy-mm-dd"})
    xws.write_row(0, 0, ["k", "val", "flag", "dt"])
    xws.write_row(1, 0, ["one", 10.25, True])
    xws.write_datetime(1, 3, datetime(2025, 6, 15, 0, 0, 0), date_fmt)
    xws.write_row(2, 0, ["two", -99, False])
    xws.write_datetime(2, 3, datetime(2024, 1, 2, 0, 0, 0), date_fmt)
    xw.close()

    cal_xw = python_calamine.CalamineWorkbook.from_path(str(xw_path))
    cal_xw_rows = cal_xw.get_sheet_by_name("Metrics").to_python(skip_empty_area=False)
    supa_xw_rows = supaxlsx.load(xw_path, sheet="Metrics", header=False)
    for s_row, c_row in zip(supa_xw_rows, cal_xw_rows):
        for sv, cv in zip(s_row, c_row):
            if isinstance(sv, datetime) and type(cv) is date:
                assert sv.date() == cv
            else:
                assert sv == cv

    # 3. supaxlsx files pass zip -T and read identically in calamine/fastexcel/openpyxl
    dt = datetime(2025, 7, 20, 0, 0, 0)
    data = [
        {"name": "Alpha & <One>", "count": 42, "ratio": 12.345, "ok": True, "when": dt},
        {
            "name": "Beta 🚀",
            "count": -7,
            "ratio": 0.001,
            "ok": False,
            "when": datetime(2020, 2, 29),
        },
    ]

    modes: tuple[tuple[Literal["shared", "inline"], str], ...] = (
        ("shared", "out_shared.xlsx"),
        ("inline", "out_inline.xlsx"),
    )
    for mode, fname in modes:
        out_p = tmp_path / fname
        supaxlsx.dump(data, out_p, strings=mode)
        zip_chk = subprocess.run(
            ["zip", "-T", str(out_p)], capture_output=True, text=True
        )
        assert zip_chk.returncode == 0, zip_chk.stdout + zip_chk.stderr

        op_back = openpyxl.load_workbook(out_p, data_only=True)
        op_ws = op_back.active
        assert op_ws is not None
        assert [c.value for c in op_ws[1]] == ["name", "count", "ratio", "ok", "when"]
        assert [c.value for c in op_ws[2]] == ["Alpha & <One>", 42, 12.345, True, dt]

        cal_back = (
            python_calamine.CalamineWorkbook.from_path(str(out_p))
            .get_sheet_by_index(0)
            .to_python()
        )
        assert cal_back[1][:4] == ["Alpha & <One>", 42, 12.345, True]
        assert cal_back[1][4] == dt.date()
        assert cal_back[2][:4] == ["Beta 🚀", -7, 0.001, False]
        assert cal_back[2][4] == date(2020, 2, 29)

        fe_sheet_back = fastexcel.read_excel(out_p).load_sheet(0)
        if importlib.util.find_spec("polars") is not None:
            fe_back = fe_sheet_back.to_polars().to_dicts()
            assert fe_back[0]["name"] == "Alpha & <One>"
            assert fe_back[0]["count"] == 42
            assert fe_back[1]["name"] == "Beta 🚀"

        _assert_strict_ooxml_package(out_p)


def _assert_strict_ooxml_package(path: Path) -> None:
    with zipfile.ZipFile(path, "r") as zf:
        assert zf.testzip() is None
        names = set(zf.namelist())
        required = {
            "[Content_Types].xml",
            "_rels/.rels",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            "xl/styles.xml",
        }
        assert required.issubset(names), f"Missing parts: {required - names}"
        for member in names:
            if member.endswith(".xml") or member.endswith(".rels"):
                ET.fromstring(zf.read(member))
        wb_rels = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
        for rel in wb_rels:
            tgt = rel.attrib.get("Target", "")
            resolved = (
                tgt.lstrip("/")
                if tgt.startswith("/")
                else posixpath.normpath(posixpath.join("xl", tgt))
            )
            assert resolved in names, f"Broken relationship target {tgt} -> {resolved}"


def test_ooxml_package_validation_for_formulas_styles_and_zip64(
    tmp_path: Path,
) -> None:
    out_p = tmp_path / "strict_smoke.xlsx"
    supaxlsx.dump(
        [
            {
                "name": "Orders",
                "data": [{"id": 1, "label": "Rocket 🚀", "when": date(2025, 3, 10)}],
            },
            {
                "name": "Summary",
                "data": [
                    ["Item", "Calc"],
                    ["Total", {"formula": "SUM(Orders!A2:A2)", "value": 1}],
                ],
            },
        ],
        out_p,
    )
    _assert_strict_ooxml_package(out_p)
