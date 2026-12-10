"""Drop-in openpyxl compatibility layer powered by supaxlsx."""

from __future__ import annotations

import array
import os
from collections.abc import Iterable, Iterator, Sequence
from pathlib import Path
from typing import Any

from .. import ErrorValue, Formula, Sheet, _core, workbook
from ..api import _FROZENDICT_CLS, _coerce_path

_UNSET = object()


def _col_to_idx(col_str: str) -> int:
    col = 0
    for ch in col_str:
        col = col * 26 + (ord(ch.upper()) - 64)
    return col


def _idx_to_col(col: int) -> str:
    n = col
    chars: list[str] = []
    while n > 0:
        n, rem = divmod(n - 1, 26)
        chars.append(chr(65 + rem))
    return "".join(reversed(chars))


def _parse_coord(coord: str) -> tuple[int, int]:
    clean = coord.replace("$", "")
    i = 0
    while i < len(clean) and clean[i].isalpha():
        i += 1
    if i == 0 or i >= len(clean):
        raise ValueError(f"Invalid cell coordinate: {coord!r}")
    return int(clean[i:]), _col_to_idx(clean[:i])


class Cell:
    """Compatibility wrapper mirroring openpyxl.cell.Cell."""

    def __init__(self, row: int, column: int, value: Any = None) -> None:
        self.row = row
        self.column = column
        self.value = value

    @property
    def coordinate(self) -> str:
        return f"{_idx_to_col(self.column)}{self.row}"


class Worksheet:
    """Compatibility wrapper mirroring openpyxl.worksheet.worksheet.Worksheet."""

    def __init__(self, title: str = "Sheet") -> None:
        self.title = title
        self._rows: list[list[Any]] = []
        self._max_col = 0

    @property
    def max_row(self) -> int:
        return len(self._rows)

    @property
    def max_column(self) -> int:
        return self._max_col

    def _set_cell_val(self, row: int, col: int, val: Any) -> None:
        if row < 1 or col < 1:
            raise ValueError("Row and column indices must be >= 1")
        while len(self._rows) < row:
            self._rows.append([])
        target = self._rows[row - 1]
        if len(target) < col:
            target.extend([None] * (col - len(target)))
        target[col - 1] = val
        if col > self._max_col:
            self._max_col = col

    def _get_cell_val(self, row: int, col: int) -> Any:
        if row < 1 or col < 1 or row > len(self._rows):
            return None
        r = self._rows[row - 1]
        if col > len(r):
            return None
        return r[col - 1]

    def cell(self, row: int, column: int, value: Any = _UNSET) -> Cell:
        if value is not _UNSET:
            self._set_cell_val(row, column, value)
        return _LiveCell(self, row, column)

    def append(self, row: Iterable[Any]) -> None:
        vals = list(row)
        self._rows.append(vals)
        if len(vals) > self._max_col:
            self._max_col = len(vals)

    def iter_rows(
        self,
        min_row: int = 1,
        max_row: int | None = None,
        min_col: int = 1,
        max_col: int | None = None,
        values_only: bool = False,
    ) -> Iterator[tuple[Any, ...]]:
        r_end = self.max_row if max_row is None else min(max_row, self.max_row)
        c_end = self.max_column if max_col is None else min(max_col, self.max_column)
        for r in range(max(1, min_row), r_end + 1):
            if values_only:
                yield tuple(
                    self._get_cell_val(r, c) for c in range(max(1, min_col), c_end + 1)
                )
            else:
                yield tuple(
                    _LiveCell(self, r, c) for c in range(max(1, min_col), c_end + 1)
                )

    def __getitem__(self, key: str) -> Any:
        if ":" in key:
            start_s, end_s = key.split(":", 1)
            r1, c1 = _parse_coord(start_s)
            r2, c2 = _parse_coord(end_s)
            r_lo, r_hi = (r1, r2) if r1 <= r2 else (r2, r1)
            c_lo, c_hi = (c1, c2) if c1 <= c2 else (c2, c1)
            return tuple(
                tuple(_LiveCell(self, r, c) for c in range(c_lo, c_hi + 1))
                for r in range(r_lo, r_hi + 1)
            )
        row, col = _parse_coord(key)
        return _LiveCell(self, row, col)

    def __setitem__(self, key: str, value: Any) -> None:
        row, col = _parse_coord(key)
        self._set_cell_val(row, col, value)


class _LiveCell(Cell):
    def __init__(self, ws: Worksheet, row: int, column: int) -> None:
        self._ws = ws
        self.row = row
        self.column = column

    @property
    def value(self) -> Any:
        return self._ws._get_cell_val(self.row, self.column)

    @value.setter
    def value(self, val: Any) -> None:
        self._ws._set_cell_val(self.row, self.column, val)


class Workbook:
    """Compatibility wrapper mirroring openpyxl.Workbook."""

    def __init__(self, *, _init_empty: bool = False) -> None:
        self._sheets: list[Worksheet] = [] if _init_empty else [Worksheet("Sheet")]
        self._active_idx = 0
        self._date1904 = False

    @property
    def active(self) -> Worksheet | None:
        if not self._sheets:
            return None
        return self._sheets[self._active_idx]

    @property
    def sheetnames(self) -> list[str]:
        return [s.title for s in self._sheets]

    @property
    def worksheets(self) -> list[Worksheet]:
        return list(self._sheets)

    def create_sheet(
        self, title: str | None = None, index: int | None = None
    ) -> Worksheet:
        if title is None:
            idx = len(self._sheets) + 1
            title = f"Sheet{idx}"
        ws = Worksheet(title)
        if index is None:
            self._sheets.append(ws)
        else:
            self._sheets.insert(index, ws)
        return ws

    def __getitem__(self, name: str) -> Worksheet:
        for s in self._sheets:
            if s.title == name:
                return s
        raise KeyError(f"Worksheet {name!r} does not exist.")

    def __contains__(self, name: str) -> bool:
        return any(s.title == name for s in self._sheets)

    def save(self, filename: str | os.PathLike[str] | Any) -> None:
        sheets_in: list[Sheet] = []
        has_formulas = False
        for ws in self._sheets:
            converted_rows: list[Sequence[Any]] = []
            for row in ws._rows:
                out_row: list[Any] = []
                for cell in row:
                    if isinstance(cell, str) and cell.startswith("="):
                        has_formulas = True
                        out_row.append(Formula(cell[1:], None))
                    else:
                        if isinstance(cell, Formula):
                            has_formulas = True
                        out_row.append(cell)
                converted_rows.append(out_row)
            sheets_in.append(Sheet(name=ws.title, header=False, data=converted_rows))

        if isinstance(filename, (str, os.PathLike)):
            workbook.dump(
                sheets_in,
                Path(filename),
                date1904=self._date1904,
                evaluate=has_formulas,
            )
        elif hasattr(filename, "write"):
            filename.write(
                workbook.dumps(
                    sheets_in, date1904=self._date1904, evaluate=has_formulas
                )
            )
        else:
            raise TypeError(
                "filename must be a path or writable binary file-like object"
            )


def _convert_loaded_cell(val: Any, *, data_only: bool) -> Any:
    if isinstance(val, Formula):
        inner = val.value if data_only else f"={val.formula}"
        return inner.value if isinstance(inner, ErrorValue) else inner
    if isinstance(val, ErrorValue):
        return val.value
    return val


def load_workbook(
    filename: str | os.PathLike[str] | Any,
    *,
    read_only: bool = False,
    data_only: bool = False,
) -> Workbook:
    """Drop-in replacement for openpyxl.load_workbook."""
    _ = read_only
    if isinstance(filename, (str, os.PathLike)):
        parsed = _core.load_workbook_py(
            _coerce_path(filename),
            is_path=True,
            header=False,
            formulas=not data_only,
            evaluate=False,
            formula_cls=Formula,
            error_cls=ErrorValue,
            frozendict_cls=_FROZENDICT_CLS,
            array_fn=array.array,
            preserve_empty_rows=True,
        )
    elif hasattr(filename, "read"):
        raw = bytes(filename.read())
        parsed = _core.load_workbook_py(
            raw,
            is_path=False,
            header=False,
            formulas=not data_only,
            evaluate=False,
            formula_cls=Formula,
            error_cls=ErrorValue,
            frozendict_cls=_FROZENDICT_CLS,
            array_fn=array.array,
            preserve_empty_rows=True,
        )
    else:
        raise TypeError("filename must be a path or readable binary file-like object")

    wb = Workbook(_init_empty=True)
    wb._date1904 = bool(parsed.get("date1904", False))
    for sh in parsed["sheets"]:
        ws = wb.create_sheet(sh["name"])
        for row in sh["rows"]:
            ws.append([_convert_loaded_cell(c, data_only=data_only) for c in row])
    return wb
