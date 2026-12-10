"""Workbook-level XLSX inspection, multi-sheet reading/writing, and evaluation API."""

from __future__ import annotations

import array
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Literal

from . import _core
from .api import (
    _FROZENDICT_CLS,
    BytesInput,
    PathInput,
    _coerce_bytes,
    _coerce_path,
    _normalize_engine_source,
)
from .types import ColWidth, ErrorValue, Formula, FreezePane, SecurityLimits, Sheet

__all__ = ["dump", "dumps", "evaluate", "inspect", "load", "loads"]


def inspect(
    source: PathInput | BytesInput,
    *,
    limits: SecurityLimits | None = None,
) -> dict[str, Any]:
    """Inspect workbook metadata and sheet names from the ZIP central directory."""
    if isinstance(source, (bytes, bytearray, memoryview)):
        return _core.inspect_py(_coerce_bytes(source), is_path=False, limits=limits)
    return _core.inspect_py(_coerce_path(source), is_path=True, limits=limits)


def loads(
    data: BytesInput,
    *,
    sheets: Sequence[int | str] | None = None,
    header: bool | Sequence[str] = True,
    columns: Sequence[str | int] | None = None,
    layout: Literal["rows", "columns"] = "rows",
    skip: int = 0,
    limit: int | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    formulas: bool = False,
    evaluate: bool = False,
    include_metadata: bool = False,
    limits: SecurityLimits | None = None,
) -> dict[str, Any]:
    """Parse multiple or all sheets from an ``.xlsx`` buffer in parallel."""
    return _core.load_workbook_py(
        _coerce_bytes(data),
        is_path=False,
        sheets=sheets,
        header=header,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
        dates=dates,
        formulas=formulas,
        evaluate=evaluate,
        include_metadata=include_metadata,
        limits=limits,
        formula_cls=Formula,
        error_cls=ErrorValue,
        frozendict_cls=_FROZENDICT_CLS,
        array_fn=array.array,
    )


def load(
    path: PathInput,
    *,
    sheets: Sequence[int | str] | None = None,
    header: bool | Sequence[str] = True,
    columns: Sequence[str | int] | None = None,
    layout: Literal["rows", "columns"] = "rows",
    skip: int = 0,
    limit: int | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    formulas: bool = False,
    evaluate: bool = False,
    include_metadata: bool = False,
    limits: SecurityLimits | None = None,
) -> dict[str, Any]:
    """Parse multiple or all sheets from an ``.xlsx`` file at ``path`` in parallel."""
    return _core.load_workbook_py(
        _coerce_path(path),
        is_path=True,
        sheets=sheets,
        header=header,
        columns=columns,
        layout=layout,
        skip=skip,
        limit=limit,
        dates=dates,
        formulas=formulas,
        evaluate=evaluate,
        include_metadata=include_metadata,
        limits=limits,
        formula_cls=Formula,
        error_cls=ErrorValue,
        frozendict_cls=_FROZENDICT_CLS,
        array_fn=array.array,
    )


def _coerce_sheet(item: Any, idx: int) -> Sheet:
    if isinstance(item, Sheet):
        return item
    if isinstance(item, Mapping):
        name = str(item.get("name") or f"Sheet{idx + 1}")
        if "data" in item:
            data = item["data"]
        elif "rows" in item:
            data = item["rows"]
        else:
            raise TypeError("Workbook sheet mapping must define 'data' or 'rows'")
        meta_raw = item.get("metadata")
        meta: Mapping[str, Any] = meta_raw if isinstance(meta_raw, Mapping) else {}
        col_widths_raw = item.get("col_widths", meta.get("col_widths"))
        col_widths: Sequence[float | ColWidth] | None = None
        if col_widths_raw is not None:
            coerced_cw: list[float | ColWidth] = []
            for cw in col_widths_raw:
                if isinstance(cw, (int, float, ColWidth)):
                    coerced_cw.append(cw)
                elif isinstance(cw, Mapping):
                    coerced_cw.append(
                        ColWidth(
                            min=int(cw["min"]),
                            max=int(cw["max"]),
                            width=float(cw["width"]),
                        )
                    )
            col_widths = coerced_cw
        fp_raw = item.get("freeze_pane", meta.get("freeze_pane"))
        freeze_pane: FreezePane | tuple[int, int] | None = None
        if isinstance(fp_raw, (FreezePane, tuple)):
            freeze_pane = fp_raw
        elif isinstance(fp_raw, Mapping):
            freeze_pane = FreezePane(row=int(fp_raw["row"]), col=int(fp_raw["col"]))
        merges_raw = item.get("merges", meta.get("merges"))
        merges: Sequence[str] | None = None
        if merges_raw is not None:
            merges = [
                m["ref"] if isinstance(m, Mapping) else str(m) for m in merges_raw
            ]
        return Sheet(
            name=name,
            data=data,
            header=item.get("header"),
            col_widths=col_widths,
            freeze_pane=freeze_pane,
            auto_filter=item.get("auto_filter", meta.get("auto_filter")),
            merges=merges,
        )
    raise TypeError(
        "workbook.dump/dumps expects a Workbook dict or sequence of Sheet objects"
    )


def _normalize_workbook_input(
    wb_or_sheets: Any,
    date1904: bool | None,
) -> tuple[list[Sheet], bool]:
    if isinstance(wb_or_sheets, Sheet):
        return ([wb_or_sheets], bool(date1904) if date1904 is not None else False)
    if isinstance(wb_or_sheets, Mapping) and "sheets" in wb_or_sheets:
        raw_sheets = wb_or_sheets["sheets"]
        if not isinstance(raw_sheets, Iterable) or isinstance(
            raw_sheets, (str, bytes, bytearray, memoryview)
        ):
            raise TypeError("Workbook 'sheets' must be an iterable of sheets")
        resolved_date1904 = (
            bool(date1904)
            if date1904 is not None
            else bool(wb_or_sheets.get("date1904", False))
        )
        return (
            [_coerce_sheet(item, idx) for idx, item in enumerate(raw_sheets)],
            resolved_date1904,
        )
    if isinstance(wb_or_sheets, Iterable) and not isinstance(
        wb_or_sheets, (str, bytes, bytearray, memoryview, Mapping)
    ):
        sheets = [_coerce_sheet(item, idx) for idx, item in enumerate(wb_or_sheets)]
        return (sheets, bool(date1904) if date1904 is not None else False)
    raise TypeError(
        "workbook.dump/dumps expects a Workbook dict or sequence of Sheet objects"
    )


def dumps(
    wb_or_sheets: Any,
    *,
    header: bool | Sequence[str] | None = None,
    strings: Literal["shared", "inline"] = "shared",
    compression_level: int = 1,
    date1904: bool | None = None,
    force_zip64: bool = False,
    evaluate: bool = False,
) -> bytes:
    """Encode a Workbook dict or sequence of ``Sheet`` objects into ``.xlsx`` bytes."""
    sheets, resolved_date1904 = _normalize_workbook_input(wb_or_sheets, date1904)
    return _core.dumps_py(
        sheets,
        header=header,
        strings=strings,
        compression_level=compression_level,
        date1904=resolved_date1904,
        force_zip64=force_zip64,
        evaluate=evaluate,
    )


def dump(
    wb_or_sheets: Any,
    path: PathInput,
    *,
    header: bool | Sequence[str] | None = None,
    strings: Literal["shared", "inline"] = "shared",
    compression_level: int = 1,
    date1904: bool | None = None,
    force_zip64: bool = False,
    evaluate: bool = False,
) -> None:
    """Encode a Workbook dict or sequence of ``Sheet`` objects directly to ``path``."""
    sheets, resolved_date1904 = _normalize_workbook_input(wb_or_sheets, date1904)
    _core.dump_path_py(
        _coerce_path(path),
        sheets,
        header=header,
        strings=strings,
        compression_level=compression_level,
        date1904=resolved_date1904,
        force_zip64=force_zip64,
        evaluate=evaluate,
    )


def evaluate(
    source: Any,
    *,
    date1904: bool | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    limits: SecurityLimits | None = None,
) -> dict[str, Any]:
    """Evaluate all formulas in a workbook file, buffer, or in-memory sheet list."""
    norm_src, is_path = _normalize_engine_source(source)
    return _core.evaluate_workbook_py(
        norm_src,
        is_path=is_path,
        date1904=date1904,
        dates=dates,
        limits=limits,
        formula_cls=Formula,
        error_cls=ErrorValue,
    )
