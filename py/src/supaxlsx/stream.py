"""Constant-memory streaming XLSX reader and writer."""

from __future__ import annotations

import os
from collections.abc import Iterable, Iterator, Sequence
from typing import Any, BinaryIO, Literal

from . import _core
from .api import _FROZENDICT_CLS, _coerce_bytes, _coerce_path
from .types import ErrorValue, Formula, SecurityLimits

__all__ = ["StreamReader", "StreamWriter", "dump", "dumps", "load", "loads", "writer"]

PathInput = os.PathLike[str] | os.PathLike[bytes] | str
BytesInput = bytes | bytearray | memoryview

StreamReader = _core.StreamReader
StreamWriter = _core.StreamWriter


def load(
    fp_or_path: PathInput | BinaryIO,
    *,
    sheet: int | str | None = None,
    header: bool | Sequence[str] = True,
    columns: Sequence[str | int] | None = None,
    skip: int = 0,
    limit: int | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    formulas: bool = False,
    limits: SecurityLimits | None = None,
) -> _core.StreamReader:
    """Stream rows from an ``.xlsx`` path or readable binary file-like object."""
    if isinstance(fp_or_path, (str, os.PathLike)):
        return _core.create_stream_reader(
            _coerce_path(fp_or_path),
            is_path=True,
            sheet=sheet,
            header=header,
            columns=columns,
            skip=skip,
            limit=limit,
            dates=dates,
            formulas=formulas,
            limits=limits,
            formula_cls=Formula,
            error_cls=ErrorValue,
            frozendict_cls=_FROZENDICT_CLS,
        )

    read_fn = getattr(fp_or_path, "read", None)
    if not callable(read_fn):
        raise TypeError("Incompatible format!")
    raw = read_fn()
    if not isinstance(raw, (bytes, bytearray, memoryview)):
        raise TypeError("Incompatible format!")
    return loads(
        raw,
        sheet=sheet,
        header=header,
        columns=columns,
        skip=skip,
        limit=limit,
        dates=dates,
        formulas=formulas,
        limits=limits,
    )


def loads(
    data: BytesInput,
    *,
    sheet: int | str | None = None,
    header: bool | Sequence[str] = True,
    columns: Sequence[str | int] | None = None,
    skip: int = 0,
    limit: int | None = None,
    dates: Literal["date", "iso", "serial"] = "date",
    formulas: bool = False,
    limits: SecurityLimits | None = None,
) -> _core.StreamReader:
    """Stream rows from an in-memory ``.xlsx`` buffer in constant memory."""
    return _core.create_stream_reader(
        _coerce_bytes(data),
        is_path=False,
        sheet=sheet,
        header=header,
        columns=columns,
        skip=skip,
        limit=limit,
        dates=dates,
        formulas=formulas,
        limits=limits,
        formula_cls=Formula,
        error_cls=ErrorValue,
        frozendict_cls=_FROZENDICT_CLS,
    )


def writer(
    path: PathInput,
    *,
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
) -> _core.StreamWriter:
    """Create a constant-memory streaming ``.xlsx`` writer."""
    return _core.StreamWriter(
        _coerce_path(path),
        compression_level=compression_level,
        date1904=date1904,
        force_zip64=force_zip64,
    )


def _validate_stream_encode_input(rows: Any, batch_size: int) -> None:
    if batch_size <= 0:
        raise ValueError("batch_size must be a positive integer")
    if isinstance(rows, (str, bytes, bytearray, memoryview)):
        raise TypeError("Incompatible format!")
    if not isinstance(rows, Iterable):
        raise TypeError("Incompatible format!")


def dumps(
    rows: Iterable[Any],
    *,
    sheet_name: str = "Sheet1",
    header: bool | Sequence[str] = True,
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
    freeze_pane: tuple[int, int] | None = None,
    auto_filter: str | bool | None = None,
    merges: Sequence[str] | None = None,
    col_widths: Sequence[Any] | None = None,
    batch_size: int = 4096,
) -> Iterator[bytes]:
    """Stream-encode ``rows`` into ``.xlsx`` ``bytes`` chunks in constant memory."""
    _validate_stream_encode_input(rows, batch_size)

    def _gen() -> Iterator[bytes]:
        w = _core.StreamWriter(
            None,
            compression_level=compression_level,
            date1904=date1904,
            force_zip64=force_zip64,
        )
        completed = False
        try:
            w.begin_sheet(
                sheet_name,
                header=header,
                freeze_pane=freeze_pane,
                auto_filter=auto_filter,
                merges=merges,
                col_widths=col_widths,
            )
            batch: list[Any] = []
            for row in rows:
                batch.append(row)
                if len(batch) >= batch_size:
                    w.write_rows(batch)
                    batch.clear()
                    chunk = w.drain_bytes()
                    if chunk:
                        yield chunk
            if batch:
                w.write_rows(batch)
                batch.clear()
                chunk = w.drain_bytes()
                if chunk:
                    yield chunk
            w.close()
            completed = True
            tail = w.drain_bytes()
            if tail:
                yield tail
        finally:
            if not completed:
                w.close()

    return _gen()


def dump(
    rows: Iterable[Any],
    fp_or_path: PathInput | BinaryIO,
    *,
    sheet_name: str = "Sheet1",
    header: bool | Sequence[str] = True,
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
    freeze_pane: tuple[int, int] | None = None,
    auto_filter: str | bool | None = None,
    merges: Sequence[str] | None = None,
    col_widths: Sequence[Any] | None = None,
    batch_size: int = 4096,
) -> None:
    """Stream rows directly into an ``.xlsx`` path or binary file-like object."""
    if isinstance(fp_or_path, (str, os.PathLike)):
        with writer(
            fp_or_path,
            compression_level=compression_level,
            date1904=date1904,
            force_zip64=force_zip64,
        ) as w:
            w.begin_sheet(
                sheet_name,
                header=header,
                freeze_pane=freeze_pane,
                auto_filter=auto_filter,
                merges=merges,
                col_widths=col_widths,
            )
            w.write_rows(rows)
        return

    write_fn = getattr(fp_or_path, "write", None)
    if not callable(write_fn):
        raise TypeError("Incompatible format!")

    for chunk in dumps(
        rows,
        sheet_name=sheet_name,
        header=header,
        compression_level=compression_level,
        date1904=date1904,
        force_zip64=force_zip64,
        freeze_pane=freeze_pane,
        auto_filter=auto_filter,
        merges=merges,
        col_widths=col_widths,
        batch_size=batch_size,
    ):
        write_fn(chunk)
