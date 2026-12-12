"""supaxlsx — Fast ECMA-376 XLSX parser and encoder."""

from __future__ import annotations

from . import _core, stream, workbook
from .api import (
    FormulaEngine,
    dump,
    dumps,
    load,
    loads,
)
from .types import (
    Alignment,
    Border,
    BorderEdge,
    Cell,
    ColWidth,
    ErrorValue,
    Font,
    Formula,
    FreezePane,
    SecurityLimits,
    Sheet,
    Style,
)

XLSXError = _core.XLSXError
XLSXSecurityError = _core.XLSXSecurityError
XLSXLimitError = _core.XLSXLimitError

__version__ = "0.0.1"

__all__ = [
    "Alignment",
    "Border",
    "BorderEdge",
    "Cell",
    "ColWidth",
    "ErrorValue",
    "Font",
    "Formula",
    "FormulaEngine",
    "FreezePane",
    "SecurityLimits",
    "Sheet",
    "Style",
    "XLSXError",
    "XLSXLimitError",
    "XLSXSecurityError",
    "dump",
    "dumps",
    "load",
    "loads",
    "stream",
    "workbook",
]
