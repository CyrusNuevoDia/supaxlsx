from __future__ import annotations

import array

import supaxlsx


def test_columnar_layout_and_projection() -> None:
    rows = [
        {"id": 1, "score": 10.5, "tag": "a", "mix": 100},
        {"id": 2, "score": 20.5, "tag": "b", "mix": "str"},
        {"id": 3, "score": 30.5, "tag": "c", "mix": 200},
    ]
    buf = supaxlsx.dumps(rows)

    cols = supaxlsx.loads(buf, layout="columns")
    assert isinstance(cols["id"], array.array)
    assert cols["id"].typecode == "q"
    assert list(cols["id"]) == [1, 2, 3]

    assert isinstance(cols["score"], array.array)
    assert cols["score"].typecode == "d"
    assert list(cols["score"]) == [10.5, 20.5, 30.5]

    assert cols["tag"] == ("a", "b", "c")
    assert cols["mix"] == (100, "str", 200)

    proj = supaxlsx.loads(buf, layout="columns", columns=["score", "tag"])
    assert list(proj.keys()) == ["score", "tag"]
    assert list(proj["score"]) == [10.5, 20.5, 30.5]
    assert proj["tag"] == ("a", "b", "c")

    no_hdr = supaxlsx.loads(
        supaxlsx.dumps([[1, 2, 3], [4, 5, 6]]),
        header=False,
        layout="columns",
        columns=[0, 2],
    )
    assert len(no_hdr) == 2
    assert list(no_hdr[0]) == [1, 4]
    assert list(no_hdr[1]) == [3, 6]


def test_columnar_sparse_null_promotion_and_empty_sheet() -> None:
    # Leading/middle None in int & float columns promote cleanly to None
    sparse = [
        {"i": None, "f": None, "k": 1},
        {"i": 42, "f": 3.5, "k": 2},
        {"i": None, "f": None, "k": 3},
        {"i": 7, "f": 1.25, "k": 4},
    ]
    cols = supaxlsx.loads(supaxlsx.dumps(sparse), layout="columns")
    assert cols["i"] == (None, 42, None, 7)
    assert cols["f"] == (None, 3.5, None, 1.25)

    # Empty sheet layout="columns" returns empty dict-like (never empty tuple)
    empty_cols = supaxlsx.loads(supaxlsx.dumps([]), layout="columns")
    assert dict(empty_cols) == {}

    # Large multi-chunk (>256 KB) sheet deterministically keeps sparse rows
    big_rows = [
        {"a": i, "b": None if i % 2 == 0 else f"val_{i}_padding_text_chunk"}
        for i in range(6000)
    ]
    big_buf = supaxlsx.dumps(big_rows)
    loaded = supaxlsx.loads(big_buf)
    assert loaded == big_rows
    assert list(supaxlsx.stream.loads(big_buf)) == big_rows
