"""High-level XLSX inspection, loading, and encoding API."""

from __future__ import annotations

import array
import builtins
import os
import sys
from collections.abc import Callable, Sequence
from typing import Any, Literal

from . import _core
from .types import ErrorValue, Formula, SecurityLimits, Sheet

__all__ = [
    "FormulaEngine",
    "dump",
    "dumps",
    "load",
    "loads",
]

PathInput = os.PathLike[str] | os.PathLike[bytes] | str
BytesInput = bytes | bytearray | memoryview


def _resolve_frozendict_cls() -> Callable[[Any], Any] | None:
    if sys.version_info >= (3, 15):
        cls = getattr(builtins, "frozendict", None)
        return cls if callable(cls) else None
    try:
        mod = __import__("frozendict")
        cls = getattr(mod, "frozendict", None)
        return cls if callable(cls) else None
    except ImportError:
        return None


_FROZENDICT_CLS = _resolve_frozendict_cls()


def _coerce_path(path: PathInput) -> str:
    return os.fsdecode(os.fspath(path))


def _coerce_bytes(data: BytesInput) -> bytes:
    if isinstance(data, bytes):
        return data
    return bytes(data)


def _assert_single_sheet_input(data: Any) -> None:
    if isinstance(data, Sheet):
        raise TypeError(
            "Use supaxlsx.workbook.dumps/dump for Sheet or multi-sheet workbooks"
        )
    if (
        isinstance(data, Sequence)
        and not isinstance(data, (str, bytes, bytearray))
        and len(data) > 0
        and isinstance(data[0], Sheet)
    ):
        raise TypeError(
            "Use supaxlsx.workbook.dumps/dump for Sheet or multi-sheet workbooks"
        )


def loads(
    data: BytesInput,
    *,
    sheet: int | str | None = None,
    header: bool | Sequence[str] = True,
    columns: Sequence[str | int] | None = None,
    layout: Literal["rows", "columns"] = "rows",
    skip: int = 0,
    limit: int | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    formulas: bool = False,
    evaluate: bool = False,
    limits: SecurityLimits | None = None,
) -> Any:
    """Parse an in-memory ``.xlsx`` byte buffer."""
    return _core.load_py(
        _coerce_bytes(data),
        is_path=False,
        sheet=sheet,
        header=header,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
        dates=dates,
        formulas=formulas,
        evaluate=evaluate,
        limits=limits,
        formula_cls=Formula,
        error_cls=ErrorValue,
        frozendict_cls=_FROZENDICT_CLS,
        array_fn=array.array,
    )


def load(
    path: PathInput,
    *,
    sheet: int | str | None = None,
    header: bool | Sequence[str] = True,
    columns: Sequence[str | int] | None = None,
    layout: Literal["rows", "columns"] = "rows",
    skip: int = 0,
    limit: int | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    formulas: bool = False,
    evaluate: bool = False,
    limits: SecurityLimits | None = None,
) -> Any:
    """Parse an ``.xlsx`` file at ``path`` using random-access ZIP seeking."""
    return _core.load_py(
        _coerce_path(path),
        is_path=True,
        sheet=sheet,
        header=header,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
        dates=dates,
        formulas=formulas,
        evaluate=evaluate,
        limits=limits,
        formula_cls=Formula,
        error_cls=ErrorValue,
        frozendict_cls=_FROZENDICT_CLS,
        array_fn=array.array,
    )


def dumps(
    data: Any,
    *,
    sheet_name: str = "Sheet1",
    header: bool | Sequence[str] | None = None,
    strings: Literal["shared", "inline"] = "shared",
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
    col_widths: Sequence[Any] | None = None,
    freeze_pane: Any = None,
    auto_filter: str | bool | None = None,
    merges: Sequence[str] | None = None,
    evaluate: bool = False,
) -> bytes:
    """Encode a single sheet of rows or columns into an ``.xlsx`` byte string."""
    _assert_single_sheet_input(data)
    return _core.dumps_py(
        data,
        sheet_name=sheet_name,
        header=header,
        strings=strings,
        compression_level=compression_level,
        date1904=date1904,
        force_zip64=force_zip64,
        col_widths=col_widths,
        freeze_pane=freeze_pane,
        auto_filter=auto_filter,
        merges=merges,
        evaluate=evaluate,
    )


def dump(
    data: Any,
    path: PathInput,
    *,
    sheet_name: str = "Sheet1",
    header: bool | Sequence[str] | None = None,
    strings: Literal["shared", "inline"] = "shared",
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
    col_widths: Sequence[Any] | None = None,
    freeze_pane: Any = None,
    auto_filter: str | bool | None = None,
    merges: Sequence[str] | None = None,
    evaluate: bool = False,
) -> None:
    """Encode a single sheet of rows or columns directly to an ``.xlsx`` file."""
    _assert_single_sheet_input(data)
    _core.dump_path_py(
        _coerce_path(path),
        data,
        sheet_name=sheet_name,
        header=header,
        strings=strings,
        compression_level=compression_level,
        date1904=date1904,
        force_zip64=force_zip64,
        col_widths=col_widths,
        freeze_pane=freeze_pane,
        auto_filter=auto_filter,
        merges=merges,
        evaluate=evaluate,
    )


def _normalize_engine_source(source: Any) -> tuple[Any, bool | None]:
    if isinstance(source, (bytes, bytearray, memoryview)):
        return (_coerce_bytes(source), False)
    if isinstance(source, os.PathLike):
        return (_coerce_path(source), True)
    if isinstance(source, str):
        return (source, True)
    return (source, None)


class FormulaEngine:
    """Native Rust incremental Excel formula evaluator."""

    def __init__(
        self,
        source: Any,
        *,
        date1904: bool | None = None,
        dates: Literal["date", "iso", "serial"] = "date",
        limits: SecurityLimits | None = None,
    ) -> None:
        norm_src, is_path = _normalize_engine_source(source)
        self._inner = _core.create_formula_engine_py(
            norm_src,
            is_path=is_path,
            date1904=date1904,
            dates=dates,
            limits=limits,
            formula_cls=Formula,
            error_cls=ErrorValue,
        )

    @property
    def sheet_names(self) -> list[str]:
        return self._inner.sheet_names

    @property
    def date1904(self) -> bool:
        return self._inner.date1904

    def get_cell(self, sheet: int | str, row: int, col: int) -> Any:
        return self._inner.get_cell(sheet, row, col)

    def set_cell(self, sheet: int | str, row: int, col: int, value: Any) -> None:
        self._inner.set_cell(sheet, row, col, value)

    def recalculate(self) -> None:
        self._inner.recalculate()

    def get_sheet_values(self, sheet: int | str) -> list[list[Any]]:
        return self._inner.get_sheet_values(sheet)

    def get_precedents(
        self, sheet: int | str, row: int, col: int
    ) -> list[dict[str, Any]]:
        return self._inner.get_precedents(sheet, row, col)

    def get_dependents(
        self, sheet: int | str, row: int, col: int
    ) -> list[dict[str, Any]]:
        return self._inner.get_dependents(sheet, row, col)

    def get_spill_range(
        self, sheet: int | str, row: int, col: int
    ) -> dict[str, int] | None:
        return self._inner.get_spill_range(sheet, row, col)

    def to_bytes(self, *, compression_level: int = 1) -> bytes:
        return self._inner.to_bytes(compression_level=compression_level)
