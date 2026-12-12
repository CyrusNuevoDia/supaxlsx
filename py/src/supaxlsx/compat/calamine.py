"""Drop-in python-calamine compatibility layer powered by supaxlsx."""

from __future__ import annotations

import array
import os
from typing import Any

from .. import ErrorValue, Formula, _core
from ..api import _FROZENDICT_CLS, _coerce_path


def _unwrap_cell(val: Any) -> Any:
    if isinstance(val, Formula):
        return _unwrap_cell(val.value)
    if isinstance(val, ErrorValue):
        return val.value
    if val is None:
        return ""
    return val


class CalamineSheet:
    """Compatibility wrapper mirroring python_calamine.CalamineSheet."""

    def __init__(self, name: str, rows: list[list[Any]]) -> None:
        self.name = name
        self._rows = rows

    def to_python(self, skip_empty_area: bool = True) -> list[list[Any]]:
        if not self._rows:
            return []
        rows = [[_unwrap_cell(c) for c in row] for row in self._rows]
        if skip_empty_area:
            while rows and all(c == "" for c in rows[-1]):
                rows.pop()
            while rows and all(c == "" for c in rows[0]):
                rows.pop(0)
            if not rows:
                return []
            min_col: int | None = None
            max_col = 0
            for row in rows:
                for idx, val in enumerate(row):
                    if val != "":
                        if min_col is None or idx < min_col:
                            min_col = idx
                        if idx + 1 > max_col:
                            max_col = idx + 1
            if min_col is None:
                return []
            width = max_col - min_col
            return [
                [row[c] if c < len(row) else "" for c in range(min_col, max_col)]
                if len(row) > min_col
                else [""] * width
                for row in rows
            ]
        max_cols = max((len(r) for r in rows), default=0)
        return [
            r + [""] * (max_cols - len(r)) if len(r) < max_cols else r for r in rows
        ]


class CalamineWorkbook:
    """Compatibility wrapper mirroring python_calamine.CalamineWorkbook."""

    def __init__(self, sheets: list[CalamineSheet]) -> None:
        self._sheets = sheets

    @classmethod
    def from_path(cls, path: str | os.PathLike[str]) -> CalamineWorkbook:
        parsed = _core.load_workbook_py(
            _coerce_path(path),
            is_path=True,
            header=False,
            formulas=False,
            evaluate=False,
            formula_cls=Formula,
            error_cls=ErrorValue,
            frozendict_cls=_FROZENDICT_CLS,
            array_fn=array.array,
            preserve_empty_rows=True,
        )
        return cls([CalamineSheet(sh["name"], sh["rows"]) for sh in parsed["sheets"]])

    @classmethod
    def from_object(cls, file_or_bytes: Any) -> CalamineWorkbook:
        if isinstance(file_or_bytes, (bytes, bytearray, memoryview)):
            raw = bytes(file_or_bytes)
        elif hasattr(file_or_bytes, "read"):
            raw = bytes(file_or_bytes.read())
        else:
            raise TypeError("Expected bytes or readable binary file-like object")
        parsed = _core.load_workbook_py(
            raw,
            is_path=False,
            header=False,
            formulas=False,
            evaluate=False,
            formula_cls=Formula,
            error_cls=ErrorValue,
            frozendict_cls=_FROZENDICT_CLS,
            array_fn=array.array,
            preserve_empty_rows=True,
        )
        return cls([CalamineSheet(sh["name"], sh["rows"]) for sh in parsed["sheets"]])

    @property
    def sheet_names(self) -> list[str]:
        return [s.name for s in self._sheets]

    def get_sheet_by_name(self, name: str) -> CalamineSheet:
        for s in self._sheets:
            if s.name == name:
                return s
        raise ValueError(f"Sheet {name!r} not found")

    def get_sheet_by_index(self, index: int) -> CalamineSheet:
        return self._sheets[index]
