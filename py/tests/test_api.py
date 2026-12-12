from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

import pytest

import supaxlsx
from supaxlsx import (
    Alignment,
    Border,
    BorderEdge,
    Cell,
    ErrorValue,
    Font,
    Formula,
    FreezePane,
    Sheet,
    Style,
)


def test_roundtrip_types_and_formulas(tmp_path: Path) -> None:
    dt = datetime(2025, 5, 15, 10, 30, 0)
    rows = [
        {
            "id": 1,
            "name": "Ada Lovelace",
            "score": 98.5,
            "active": True,
            "joined": dt,
            "err": ErrorValue("#N/A"),
            "calc": Formula("C2*2", 197.0),
        },
        {
            "id": 2,
            "name": "Grace Hopper",
            "score": -42.25,
            "active": False,
            "joined": datetime(1992, 1, 1, 0, 0, 0),
            "err": None,
            "calc": Formula("C3*2", -84.5),
        },
    ]

    buf = supaxlsx.dumps(rows, sheet_name="Engineers")
    out_file = tmp_path / "engineers.xlsx"
    supaxlsx.dump(rows, out_file, sheet_name="Engineers")

    info = supaxlsx.workbook.inspect(out_file)
    assert info["sheet_names"] == ["Engineers"]
    assert info["date1904"] is False

    loaded = supaxlsx.load(out_file)
    assert loaded == supaxlsx.loads(buf)
    assert len(loaded) == 2
    assert loaded[0]["id"] == 1
    assert loaded[0]["name"] == "Ada Lovelace"
    assert loaded[0]["score"] == 98.5
    assert loaded[0]["active"] is True
    assert loaded[0]["joined"] == dt
    assert loaded[0]["err"] == ErrorValue("#N/A")
    assert loaded[0]["calc"] == 197

    with_formulas = supaxlsx.loads(buf, formulas=True)
    assert with_formulas[0]["calc"] == Formula("C2*2", 197)

    iso_rows = supaxlsx.loads(buf, dates="iso")
    assert iso_rows[0]["joined"] == "2025-05-15T10:30:00.000Z"


def test_multisheet_styles_metadata_and_slicing() -> None:
    wb_bytes = supaxlsx.workbook.dumps(
        [
            Sheet(
                name="Summary",
                data=[
                    ["Item", "Total", "Link"],
                    [
                        Cell(
                            "Revenue",
                            style=Style(
                                num_fmt="@",
                                font=Font(bold=True, color="#1E40AF", size=12),
                                fill_color="#EFF6FF",
                                border=Border(
                                    bottom=BorderEdge(style="thin", color="#93C5FD")
                                ),
                                alignment=Alignment(horizontal="left", wrap_text=True),
                            ),
                        ),
                        Cell(12500.5, style=Style(num_fmt="$#,##0.00")),
                        Cell("Dashboard", hyperlink="https://example.com/dash"),
                    ],
                ],
                col_widths=[20.0, 15.0, 25.0],
                freeze_pane=FreezePane(row=1, col=0),
                auto_filter="A1:C2",
                merges=["A3:B3"],
            ),
            Sheet(
                name="Data",
                data=[
                    {"k": "a", "v": 10},
                    {"k": "b", "v": 20},
                    {"k": "c", "v": 30},
                    {"k": "d", "v": 40},
                ],
            ),
        ]
    )

    wb = supaxlsx.workbook.loads(wb_bytes, include_metadata=True, header=False)
    assert len(wb["sheets"]) == 2
    meta0 = wb["sheets"][0]["metadata"]
    assert meta0["freeze_pane"] == {"row": 1, "col": 0}
    assert meta0["auto_filter"] == "A1:C2"
    assert meta0["merges"][0]["ref"] == "A3:B3"
    assert meta0["hyperlinks"][0]["target"] == "https://example.com/dash"
    assert len(meta0["col_widths"]) == 3

    sliced = supaxlsx.loads(wb_bytes, sheet="Data", skip=1, limit=2, columns=["v"])
    assert sliced == [{"v": 20}, {"v": 30}]

    explicit = supaxlsx.loads(
        wb_bytes, sheet=1, header=["key", "value"], skip=1, limit=2
    )
    assert explicit == [{"key": "a", "value": 10}, {"key": "b", "value": 20}]


def test_inline_and_date1904() -> None:
    dt = datetime(2024, 2, 29, 0, 0, 0)
    buf = supaxlsx.dumps(
        [{"msg": "  padded  ", "when": dt}],
        strings="inline",
        date1904=True,
    )
    assert supaxlsx.workbook.inspect(buf)["date1904"] is True
    assert supaxlsx.loads(buf) == [{"msg": "  padded  ", "when": dt}]


def test_parallel_multisheet_file_load_workbook(tmp_path: Path) -> None:
    out_file = tmp_path / "parallel_8sheets.xlsx"
    sheets = [
        Sheet(
            name=f"S{s}",
            data=[{"id": r, "val": f"s{s}_{r}"} for r in range(1, 201)],
        )
        for s in range(8)
    ]
    supaxlsx.workbook.dump(sheets, out_file)

    wb = supaxlsx.workbook.load(out_file)
    assert len(wb["sheets"]) == 8
    for s in range(8):
        sheet_rows = wb["sheets"][s]["rows"]
        assert len(sheet_rows) == 200
        assert sheet_rows[0] == {"id": 1, "val": f"s{s}_1"}
        assert sheet_rows[-1] == {"id": 200, "val": f"s{s}_200"}


@pytest.mark.skipif(
    sys.version_info < (3, 15),
    reason="PEP 814 builtins.frozendict requires Python 3.15+",
)
def test_python315_frozendict_roundtrip(tmp_path: Path) -> None:
    import builtins

    assert sys.version_info >= (3, 15)
    frozendict_cls = getattr(builtins, "frozendict")
    assert supaxlsx.api._FROZENDICT_CLS is frozendict_cls

    buf = supaxlsx.dumps([{"a": 1, "b": "x"}, {"a": 2, "b": "y"}])
    loaded = supaxlsx.loads(buf)
    assert len(loaded) == 2
    assert type(loaded[0]) is frozendict_cls
    assert isinstance(hash(loaded[0]), int)

    # Re-encode frozendict rows directly via dumps() and stream.writer()
    roundtrip = supaxlsx.loads(supaxlsx.dumps(loaded))
    assert roundtrip == loaded

    stream_out = tmp_path / "stream_frozen.xlsx"
    with supaxlsx.stream.writer(stream_out) as w:
        w.write_row(loaded[0])
        w.write_rows(loaded[1:])
    assert supaxlsx.load(stream_out) == loaded

    # Columnar frozendict mapping also encodes cleanly
    col_buf = supaxlsx.dumps(frozendict_cls({"k": [10, 20], "v": ["p", "q"]}))
    assert supaxlsx.loads(col_buf) == [{"k": 10, "v": "p"}, {"k": 20, "v": "q"}]


def test_workbook_roundtrip_and_single_sheet_guard() -> None:
    orig = supaxlsx.workbook.dumps(
        [
            Sheet(name="Alpha", data=[{"id": 1, "label": "x"}]),
            Sheet(name="Beta", data=[{"id": 2, "label": "y"}]),
        ],
        date1904=True,
    )
    parsed = supaxlsx.workbook.loads(orig)
    reencoded = supaxlsx.workbook.dumps(parsed)
    assert supaxlsx.workbook.inspect(reencoded)["date1904"] is True
    assert supaxlsx.workbook.loads(reencoded) == parsed

    with pytest.raises(TypeError, match="supaxlsx.workbook"):
        supaxlsx.dumps([Sheet(name="S1", data=[{"a": 1}])])


def test_streaming_pigz_heterogeneous_dicts_and_compact_keys(tmp_path: Path) -> None:
    import array
    import sys
    import zipfile

    # Heterogeneous dict schema + empty sheet + inline/shared strings
    from typing import Literal

    hetero = [{"a": 1}, {"a": 2, "b": "hi & <xml>"}, {"c": 3.5}]
    modes: tuple[Literal["shared", "inline"], ...] = ("shared", "inline")
    for mode in modes:
        raw = supaxlsx.dumps(hetero, strings=mode)
        assert supaxlsx.loads(raw) == [
            {"a": 1, "b": None, "c": None},
            {"a": 2, "b": "hi & <xml>", "c": None},
            {"a": None, "b": None, "c": 3.5},
        ]

    empty_raw = supaxlsx.dumps([])
    assert supaxlsx.loads(empty_raw) == []

    # Columnar array.array direct streaming dump
    col_path = tmp_path / "col_arr.xlsx"
    supaxlsx.dump(
        {
            "i": array.array("q", range(500)),
            "f": array.array("d", [x * 0.25 for x in range(500)]),
        },
        col_path,
    )
    with zipfile.ZipFile(col_path) as zf:
        assert zf.testzip() is None
    loaded_cols = supaxlsx.load(col_path, layout="columns")
    assert list(loaded_cols["i"]) == list(range(500))
    assert list(loaded_cols["f"]) == [x * 0.25 for x in range(500)]

    # Compact Unicode-keyed dicts (not 640-byte generic tables) + workbook skip/limit
    wb_path = tmp_path / "wb_compact.xlsx"
    sheets = [
        Sheet(
            name=f"S{s}",
            data=[{f"c{c}": r * 12 + c for c in range(12)} for r in range(100)],
        )
        for s in range(4)
    ]
    supaxlsx.workbook.dump(sheets, wb_path)
    wb = supaxlsx.workbook.load(wb_path, skip=10, limit=5)
    assert len(wb["sheets"]) == 4
    for s in range(4):
        rows = wb["sheets"][s]["rows"]
        assert len(rows) == 5
        assert rows[0]["c0"] == 120
        if sys.version_info >= (3, 11):
            assert sys.getsizeof(rows[0]) <= 512
