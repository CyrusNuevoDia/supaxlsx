"""Throughput benchmarks for supaxlsx vs Python XLSX libraries using pyperf."""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

import fastexcel
import openpyxl
import polars as pl
import pyperf
import python_calamine
import xlsxwriter

import supaxlsx

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402


def _bench_read(runner: pyperf.Runner, file: str, lib: str) -> None:
    p = str(cases.DATASETS_DIR / file)
    name = f"load::{file}::{lib}"
    if lib == "supaxlsx":
        runner.bench_func(name, supaxlsx.load, p)
    elif lib == "calamine":

        def run_cal() -> None:
            wb = python_calamine.CalamineWorkbook.from_path(p)
            _ = wb.get_sheet_by_index(0).to_python()

        runner.bench_func(name, run_cal)
    elif lib == "fastexcel":

        def run_fe() -> None:
            _ = fastexcel.read_excel(p).load_sheet(0).to_polars()

        runner.bench_func(name, run_fe)
    elif lib == "polars":
        runner.bench_func(name, pl.read_excel, p)
    elif lib == "openpyxl":

        def run_op() -> None:
            wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
            ws = wb.active
            assert ws is not None
            for _ in ws.iter_rows(values_only=True):
                pass
            wb.close()

        runner.bench_func(name, run_op)


def _bench_write(runner: pyperf.Runner, file: str, lib: str) -> None:
    p = str(cases.DATASETS_DIR / file)
    rows = supaxlsx.load(p)
    headers = list(rows[0].keys()) if rows else []
    tuples = [tuple(r[k] for k in headers) for r in rows]
    df = pl.DataFrame(rows) if lib == "polars" else None
    tmp = tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False)
    tmp_path = tmp.name
    tmp.close()
    name = f"dump::{file}::{lib}"

    try:
        if lib == "supaxlsx":
            runner.bench_func(name, supaxlsx.dump, rows, tmp_path)
        elif lib == "xlsxwriter":

            def run_xw() -> None:
                wb = xlsxwriter.Workbook(tmp_path, {"constant_memory": True})
                ws = wb.add_worksheet()
                ws.write_row(0, 0, headers)
                for r_idx, row in enumerate(tuples, start=1):
                    ws.write_row(r_idx, 0, row)
                wb.close()

            runner.bench_func(name, run_xw)
        elif lib == "polars" and df is not None:
            runner.bench_func(name, df.write_excel, tmp_path)
        elif lib == "openpyxl":

            def run_opw() -> None:
                wb = openpyxl.Workbook(write_only=True)
                ws = wb.create_sheet()
                ws.append(headers)
                for row in tuples:
                    ws.append(row)
                wb.save(tmp_path)

            runner.bench_func(name, run_opw)
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)


def main() -> None:
    raw = sys.argv[1:]
    lib_arg = "supaxlsx"
    fast = False
    json_path = ""
    flt = ""
    pass_through: list[str] = []
    i = 0
    while i < len(raw):
        a = raw[i]
        if a == "--lib" and i + 1 < len(raw):
            lib_arg = raw[i + 1]
            i += 2
        elif a.startswith("--lib="):
            lib_arg = a.split("=", 1)[1]
            i += 1
        elif a == "--json" and i + 1 < len(raw):
            json_path = raw[i + 1]
            i += 2
        elif a.startswith("--json="):
            json_path = a.split("=", 1)[1]
            i += 1
        elif a == "--filter" and i + 1 < len(raw):
            flt = raw[i + 1]
            i += 2
        elif a.startswith("--filter="):
            flt = a.split("=", 1)[1]
            i += 1
        elif a == "--fast":
            fast = True
            i += 1
        elif not a.startswith("-") and "--worker" not in raw and not flt:
            flt = a
            i += 1
        else:
            pass_through.append(a)
            i += 1

    libs = (
        set(cases.ALL_READ_LIBS + cases.ALL_WRITE_LIBS)
        if lib_arg in ("*", "all")
        else {x.strip() for x in lib_arg.split(",")}
    )

    is_worker = "--worker" in pass_through
    sys.argv = [sys.argv[0], *pass_through]
    if not is_worker:
        if fast and "--fast" not in sys.argv:
            sys.argv.append("--fast")
        if json_path and "-o" not in sys.argv:
            sys.argv.extend(["-o", json_path])

    def _forward_args(cmd: list[str], _args: object) -> None:
        cmd.extend(["--lib", lib_arg])
        if flt:
            cmd.extend(["--filter", flt])

    runner = pyperf.Runner(add_cmdline_args=_forward_args)

    flt = flt.lower()
    for f in cases.READ_FILES:
        if flt and flt not in f.lower() and flt not in "load":
            continue
        for lib in cases.ALL_READ_LIBS:
            if lib not in libs:
                continue
            if lib == "openpyxl" and f in (
                "wide-120cols.xlsx",
                "numeric-dense-100k.xlsx",
            ):
                continue
            _bench_read(runner, f, lib)

    for f in cases.WRITE_FILES:
        if flt and flt not in f.lower() and flt not in "dump":
            continue
        for lib in cases.ALL_WRITE_LIBS:
            if lib not in libs:
                continue
            if lib == "openpyxl" and f == "numeric-dense-100k.xlsx":
                continue
            _bench_write(runner, f, lib)


if __name__ == "__main__":
    main()
