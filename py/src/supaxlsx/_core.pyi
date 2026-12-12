from collections.abc import Iterable, Iterator, Sequence
from typing import Any

class XLSXError(ValueError): ...
class XLSXSecurityError(ValueError): ...
class XLSXLimitError(OverflowError): ...

def inspect_py(
    source: str | bytes | bytearray | memoryview,
    is_path: bool = False,
    limits: Any = None,
) -> dict[str, Any]: ...
def load_py(
    source: str | bytes | bytearray | memoryview,
    is_path: bool = False,
    sheet: int | str | None = None,
    header: bool | Sequence[str] | None = None,
    columns: Sequence[str | int] | None = None,
    layout: str = "rows",
    skip: int = 0,
    limit: int | None = None,
    dates: str = "date",
    formulas: bool = False,
    evaluate: bool = False,
    limits: Any = None,
    formula_cls: Any = None,
    error_cls: Any = None,
    frozendict_cls: Any = None,
    array_fn: Any = None,
) -> Any: ...
def load_workbook_py(
    source: str | bytes | bytearray | memoryview,
    is_path: bool = False,
    sheets: Sequence[int | str] | None = None,
    header: bool | Sequence[str] | None = None,
    columns: Sequence[str | int] | None = None,
    layout: str = "rows",
    skip: int = 0,
    limit: int | None = None,
    dates: str = "date",
    formulas: bool = False,
    evaluate: bool = False,
    include_metadata: bool = False,
    limits: Any = None,
    formula_cls: Any = None,
    error_cls: Any = None,
    frozendict_cls: Any = None,
    array_fn: Any = None,
    preserve_empty_rows: bool = False,
) -> dict[str, Any]: ...
def dumps_py(
    data: Any,
    sheet_name: str = "Sheet1",
    header: bool | Sequence[str] | None = None,
    strings: str = "shared",
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
    col_widths: Sequence[Any] | None = None,
    freeze_pane: Any = None,
    auto_filter: str | bool | None = None,
    merges: Sequence[str] | None = None,
    evaluate: bool = False,
) -> bytes: ...
def dump_path_py(
    path: str,
    data: Any,
    sheet_name: str = "Sheet1",
    header: bool | Sequence[str] | None = None,
    strings: str = "shared",
    compression_level: int = 1,
    date1904: bool = False,
    force_zip64: bool = False,
    col_widths: Sequence[Any] | None = None,
    freeze_pane: Any = None,
    auto_filter: str | bool | None = None,
    merges: Sequence[str] | None = None,
    evaluate: bool = False,
) -> None: ...

class FormulaEngine:
    @property
    def sheet_names(self) -> list[str]: ...
    @property
    def date1904(self) -> bool: ...
    def get_cell(self, sheet: int | str, row: int, col: int) -> Any: ...
    def set_cell(self, sheet: int | str, row: int, col: int, value: Any) -> None: ...
    def recalculate(self) -> None: ...
    def get_sheet_values(self, sheet: int | str) -> list[list[Any]]: ...
    def get_precedents(
        self, sheet: int | str, row: int, col: int
    ) -> list[dict[str, Any]]: ...
    def get_dependents(
        self, sheet: int | str, row: int, col: int
    ) -> list[dict[str, Any]]: ...
    def get_spill_range(
        self, sheet: int | str, row: int, col: int
    ) -> dict[str, int] | None: ...
    def to_bytes(self, compression_level: int = 1) -> bytes: ...

def create_formula_engine_py(
    source: Any,
    is_path: bool | None = None,
    date1904: bool | None = None,
    dates: str = "date",
    limits: Any = None,
    formula_cls: Any = None,
    error_cls: Any = None,
) -> FormulaEngine: ...
def evaluate_workbook_py(
    source: Any,
    is_path: bool | None = None,
    date1904: bool | None = None,
    dates: str = "date",
    limits: Any = None,
    formula_cls: Any = None,
    error_cls: Any = None,
) -> dict[str, Any]: ...

class StreamReader:
    def __iter__(self) -> Iterator[Any]: ...
    def __next__(self) -> Any: ...
    def __enter__(self) -> StreamReader: ...
    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None: ...
    def close(self) -> None: ...

def create_stream_reader(
    source: str | bytes | bytearray | memoryview,
    is_path: bool = False,
    sheet: int | str | None = None,
    header: bool | Sequence[str] | None = None,
    columns: Sequence[str | int] | None = None,
    skip: int = 0,
    limit: int | None = None,
    dates: str = "date",
    formulas: bool = False,
    limits: Any = None,
    formula_cls: Any = None,
    error_cls: Any = None,
    frozendict_cls: Any = None,
) -> StreamReader: ...

class StreamWriter:
    def __init__(
        self,
        path: str | None = None,
        compression_level: int = 1,
        date1904: bool = False,
        force_zip64: bool = False,
    ) -> None: ...
    def __enter__(self) -> StreamWriter: ...
    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None: ...
    def begin_sheet(
        self,
        name: str = "Sheet1",
        header: bool | Sequence[str] | None = None,
        freeze_pane: tuple[int, int] | None = None,
        auto_filter: str | bool | None = None,
        merges: Sequence[str] | None = None,
        col_widths: Sequence[Any] | None = None,
    ) -> None: ...
    def write_row(self, row: Any) -> None: ...
    def write_rows(self, rows: Iterable[Any]) -> None: ...
    def drain_bytes(self) -> bytes: ...
    def close(self) -> None: ...
