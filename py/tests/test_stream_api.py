from __future__ import annotations

import io
from pathlib import Path
from typing import Any, cast

import pytest

import supaxlsx


def test_stream_read_and_write(tmp_path: Path) -> None:
    out_file = tmp_path / "streamed.xlsx"

    def gen_rows():
        for i in range(1000):
            yield {"id": i, "name": f"row_{i}", "val": i * 1.5}

    supaxlsx.stream.dump(gen_rows(), out_file, sheet_name="Events", freeze_pane=(1, 0))

    collected = list(
        supaxlsx.stream.load(
            out_file,
            skip=10,
            limit=5,
            columns=["id", "val"],
        )
    )
    assert collected == [
        {"id": 10, "val": 15.0},
        {"id": 11, "val": 16.5},
        {"id": 12, "val": 18.0},
        {"id": 13, "val": 19.5},
        {"id": 14, "val": 21.0},
    ]

    with supaxlsx.stream.load(out_file) as reader:
        first_two = [next(reader), next(reader)]
        assert len(first_two) == 2

    # Multi-sheet stream writer
    multi_file = tmp_path / "multi.xlsx"
    with supaxlsx.stream.writer(multi_file) as w:
        w.begin_sheet("S1", header=["x", "y"])
        w.write_row([1, "a"])
        w.write_rows([[2, "b"], [3, "c"]])
        w.begin_sheet("S2")
        w.write_row({"k": "hello", "n": 42})

    assert supaxlsx.load(multi_file, sheet="S1") == [
        {"x": 1, "y": "a"},
        {"x": 2, "y": "b"},
        {"x": 3, "y": "c"},
    ]
    assert supaxlsx.load(multi_file, sheet="S2") == [{"k": "hello", "n": 42}]

    # col_widths, empty {} first row guard, and formula header in SST
    edge_file = tmp_path / "edge.xlsx"
    with supaxlsx.stream.writer(edge_file) as w:
        w.begin_sheet("Data", col_widths=[15, 25])
        w.write_row({})
        w.write_row({"col1": supaxlsx.Formula('"hdr_x"', "hdr_x"), "col2": 99})
        w.write_row({"col1": 10, "col2": 20})

    assert supaxlsx.load(edge_file) == [
        {"col1": "hdr_x", "col2": 99},
        {"col1": 10, "col2": 20},
    ]
    # Empty header cell via formula in row 1 when stream reading
    hdr_f_file = tmp_path / "hdr_formula.xlsx"
    supaxlsx.workbook.dump(
        [
            supaxlsx.Sheet(
                name="S",
                header=False,
                data=[[supaxlsx.Formula('"Alpha"', "Alpha"), "Beta"], [1, 2]],
            )
        ],
        hdr_f_file,
    )
    assert list(supaxlsx.stream.load(hdr_f_file)) == [{"Alpha": 1, "Beta": 2}]


def test_stream_dumps_and_file_like() -> None:
    dict_rows = [{"id": i, "name": f"row_{i}", "score": i * 0.5} for i in range(5000)]
    chunks = list(
        supaxlsx.stream.dumps(dict_rows, sheet_name="Metrics", batch_size=500)
    )
    assert len(chunks) >= 2
    assert all(isinstance(c, bytes) and len(c) > 0 for c in chunks)
    raw = b"".join(chunks)
    assert supaxlsx.loads(raw, sheet="Metrics") == dict_rows
    assert list(supaxlsx.stream.loads(raw, sheet="Metrics")) == dict_rows

    # Tuple rows with explicit header
    tuple_rows = [(i, f"t_{i}") for i in range(50)]
    raw_tuples = b"".join(
        supaxlsx.stream.dumps(tuple_rows, header=["idx", "tag"], batch_size=10)
    )
    assert supaxlsx.loads(raw_tuples) == [
        {"idx": i, "tag": f"t_{i}"} for i in range(50)
    ]

    # Empty iterable still produces valid empty workbook
    raw_empty = b"".join(supaxlsx.stream.dumps([]))
    assert supaxlsx.loads(raw_empty) == []

    # File-like BytesIO dump + load round-trip
    buf = io.BytesIO()
    supaxlsx.stream.dump(dict_rows[:25], buf, sheet_name="BufSheet", batch_size=10)
    buf.seek(0)
    assert list(supaxlsx.stream.load(buf, sheet="BufSheet")) == dict_rows[:25]

    # Validation
    with pytest.raises(ValueError, match="batch_size"):
        supaxlsx.stream.dumps(dict_rows, batch_size=0)
    with pytest.raises(TypeError, match="Incompatible format"):
        supaxlsx.stream.dumps("not-rows")
    with pytest.raises(TypeError, match="Incompatible format"):
        supaxlsx.stream.dump(dict_rows[:5], cast(Any, 12345))
    with pytest.raises(TypeError, match="Incompatible format"):
        supaxlsx.stream.load(cast(Any, 12345))
