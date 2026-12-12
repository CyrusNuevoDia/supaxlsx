from __future__ import annotations

from io import BytesIO
from pathlib import Path

import openpyxl as real_openpyxl
from python_calamine import CalamineWorkbook as RealCalamineWorkbook

from supaxlsx.compat import calamine as compat_calamine
from supaxlsx.compat import openpyxl as compat_openpyxl


def test_openpyxl_compat_parity(tmp_path: Path) -> None:
    wb = compat_openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Sales"
    ws.append(["Item", "Qty", "Price", "Total"])
    ws.append(["Widget", 4, 12.5, "=B2*C2"])
    ws.append(["Gadget", 2, 30.0, "=B3*C3"])
    ws["D4"] = "=SUM(D2:D3)"

    ws2 = wb.create_sheet("Notes")
    ws2.cell(1, 1, "Status")
    ws2.cell(1, 2, "OK")

    out_path = tmp_path / "compat_openpyxl.xlsx"
    wb.save(out_path)

    # Read back with upstream openpyxl (both formula mode and cached data_only mode)
    real_f = real_openpyxl.load_workbook(out_path, data_only=False)
    real_v = real_openpyxl.load_workbook(out_path, data_only=True)
    compat_f = compat_openpyxl.load_workbook(out_path, data_only=False)
    compat_v = compat_openpyxl.load_workbook(out_path, data_only=True)

    assert compat_f.sheetnames == real_f.sheetnames
    assert compat_f["Sales"]["D2"].value == real_f["Sales"]["D2"].value
    assert compat_v["Sales"]["D2"].value == real_v["Sales"]["D2"].value == 50
    assert compat_v["Sales"]["D4"].value == real_v["Sales"]["D4"].value == 110
    assert list(compat_v["Sales"].iter_rows(min_row=2, values_only=True)) == [
        ("Widget", 4, 12.5, 50),
        ("Gadget", 2, 30.0, 60),
        (None, None, None, 110),
    ]

    # Save via BytesIO + reload read_only
    bio = BytesIO()
    real_f.save(bio)
    bio.seek(0)
    ro = compat_openpyxl.load_workbook(bio, read_only=True, data_only=False)
    assert ro["Notes"]["B1"].value == "OK"


def test_calamine_compat_parity(tmp_path: Path) -> None:
    wb = real_openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Inventory"
    ws.append(["sku", "qty", "price"])
    ws.append(["SKU1", 10, 2.5])
    ws.append(["SKU2", 5, 9.0])
    ws2 = wb.create_sheet("Extra")
    ws2.append(["ok"])

    p = tmp_path / "cal.xlsx"
    wb.save(p)
    raw = p.read_bytes()

    real_cal = RealCalamineWorkbook.from_path(str(p))
    compat_cal = compat_calamine.CalamineWorkbook.from_path(p)
    assert compat_cal.sheet_names == real_cal.sheet_names
    assert (
        compat_cal.get_sheet_by_name("Inventory").to_python()
        == real_cal.get_sheet_by_name("Inventory").to_python()
    )
    assert (
        compat_cal.get_sheet_by_index(1).to_python()
        == real_cal.get_sheet_by_index(1).to_python()
    )

    from_obj = compat_calamine.CalamineWorkbook.from_object(BytesIO(raw))
    assert (
        from_obj.get_sheet_by_name("Inventory").to_python()
        == real_cal.get_sheet_by_name("Inventory").to_python()
    )


def test_compat_edge_cases(tmp_path: Path) -> None:
    # openpyxl: value=None clears, slice A1:B2, blank rows preserved, date1904
    wb = real_openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws["B2"] = 10
    ws["C4"] = 20
    ws["A1"] = "=B2+1"
    p = tmp_path / "sparse_compat.xlsx"
    wb.save(p)

    # Without cached value, data_only=True reads None without evaluating
    cwb = compat_openpyxl.load_workbook(p, data_only=True)
    cws = cwb.active
    assert cws is not None
    assert cws["A1"].value is None
    assert cws["B2"].value == 10
    assert cws["C4"].value == 20
    cws.cell(2, 2, value=None)
    assert cws["B2"].value is None
    rng = cws["B2:C3"]
    assert len(rng) == 2 and len(rng[0]) == 2

    # Calamine: sparse block matches RealCalamineWorkbook on both modes
    real_cal = RealCalamineWorkbook.from_path(str(p))
    compat_cal = compat_calamine.CalamineWorkbook.from_path(p)
    assert compat_cal.get_sheet_by_index(0).to_python(
        skip_empty_area=True
    ) == real_cal.get_sheet_by_index(0).to_python(skip_empty_area=True)
    assert compat_cal.get_sheet_by_index(0).to_python(
        skip_empty_area=False
    ) == real_cal.get_sheet_by_index(0).to_python(skip_empty_area=False)
