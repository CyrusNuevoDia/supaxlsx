"""Data types and style dataclasses for supaxlsx."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any, Literal

__all__ = [
    "Alignment",
    "Border",
    "BorderEdge",
    "Cell",
    "ColWidth",
    "ErrorValue",
    "Font",
    "Formula",
    "FreezePane",
    "SecurityLimits",
    "Sheet",
    "Style",
]


@dataclass(frozen=True, slots=True)
class ErrorValue:
    """Represents an Excel error cell such as ``#DIV/0!`` or ``#N/A``."""

    value: str
    __supaxlsx_error__: bool = field(default=True, init=False, repr=False)

    def __str__(self) -> str:
        return self.value


@dataclass(frozen=True, slots=True)
class Formula:
    """Represents an Excel formula paired with its cached value."""

    formula: str
    value: Any = None
    __supaxlsx_formula__: bool = field(default=True, init=False, repr=False)


@dataclass(frozen=True, slots=True)
class Font:
    name: str | None = None
    size: int | None = None
    bold: bool = False
    italic: bool = False
    underline: bool = False
    color: str | None = None


@dataclass(frozen=True, slots=True)
class BorderEdge:
    style: Literal["thin", "medium", "thick", "dashed", "dotted", "double"] = "thin"
    color: str | None = None


@dataclass(frozen=True, slots=True)
class Border:
    top: BorderEdge | None = None
    right: BorderEdge | None = None
    bottom: BorderEdge | None = None
    left: BorderEdge | None = None


@dataclass(frozen=True, slots=True)
class Alignment:
    horizontal: Literal["left", "center", "right", "justify"] | None = None
    vertical: Literal["top", "center", "bottom"] | None = None
    wrap_text: bool = False


@dataclass(frozen=True, slots=True)
class Style:
    num_fmt: str | None = None
    font: Font | None = None
    fill_color: str | None = None
    border: Border | None = None
    alignment: Alignment | None = None


@dataclass(frozen=True, slots=True)
class Cell:
    """Styled or hyperlinked cell wrapper for encoding."""

    value: str | int | float | bool | date | datetime | ErrorValue | None
    style: Style | None = None
    formula: str | None = None
    hyperlink: str | None = None
    __supaxlsx_cell__: bool = field(default=True, init=False, repr=False)


@dataclass(frozen=True, slots=True)
class ColWidth:
    min: int
    max: int
    width: float


@dataclass(frozen=True, slots=True)
class FreezePane:
    row: int = 0
    col: int = 0


@dataclass(slots=True)
class Sheet:
    """Worksheet descriptor for multi-sheet encoding."""

    name: str
    data: Any
    header: bool | Sequence[str] | None = None
    col_widths: Sequence[float | ColWidth] | None = None
    freeze_pane: FreezePane | tuple[int, int] | None = None
    auto_filter: str | bool | None = None
    merges: Sequence[str] | None = None
    __supaxlsx_sheet__: bool = field(default=True, init=False, repr=False)


@dataclass(frozen=True, slots=True)
class SecurityLimits:
    max_uncompressed_bytes: int = 2 * 1024 * 1024 * 1024
    max_entry_uncompressed_bytes: int = 1024 * 1024 * 1024
    max_compression_ratio: float = 100.0
    ratio_grace_bytes: int = 10 * 1024 * 1024
    max_entries: int = 65_536
    max_shared_strings: int = 10_000_000
