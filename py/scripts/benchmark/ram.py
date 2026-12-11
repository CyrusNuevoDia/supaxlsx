"""Isolated Peak RSS Δ and timing probes for CPython XLSX operations."""

from __future__ import annotations

import gc
import json
import os
import resource
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import fastexcel
import openpyxl
import polars as pl
import psutil
import python_calamine
import xlsxwriter

import supaxlsx

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402


def _peak_rss_mb() -> float:
    rss = psutil.Process(os.getpid()).memory_info().rss
    if sys.platform == "darwin":
        ru = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return max(rss, ru) / 1_000_000.0
    return rss / 1_000_000.0


def _warmup() -> None:
    tiny = supaxlsx.dumps([{"a": 1, "b": "x"}, {"a": 2, "b": "y"}])
    _ = supaxlsx.loads(tiny)
    _ = list(supaxlsx.stream.loads(tiny))
    gc.collect()


def run_single(op: str, file: str, lib: str) -> dict[str, object]:
    full_path = str(cases.DATASETS_DIR / file)
    file_mb = os.path.getsize(full_path) / 1_000_000.0

    _warmup()
    base_rss = _peak_rss_mb()
    t0 = time.perf_counter()

    if op == "load":
        if lib == "supaxlsx":
            res = supaxlsx.load(full_path)
            assert len(res) > 0
        elif lib == "calamine":
            wb = python_calamine.CalamineWorkbook.from_path(full_path)
            res = wb.get_sheet_by_index(0).to_python()
            assert len(res) > 0
        elif lib == "fastexcel":
            df = fastexcel.read_excel(full_path).load_sheet(0).to_polars()
            assert df.height > 0
        elif lib == "polars":
            df = pl.read_excel(full_path)
            assert df.height > 0
        elif lib == "openpyxl":
            wb = openpyxl.load_workbook(full_path, read_only=True, data_only=True)
            ws = wb.active
            assert ws is not None
            cnt = sum(1 for _ in ws.iter_rows(values_only=True))
            wb.close()
            assert cnt > 0
    elif op == "workbook.load":
        if lib == "supaxlsx":
            wb = supaxlsx.workbook.load(full_path)
            assert len(wb["sheets"]) == 10
        elif lib == "calamine":
            wb = python_calamine.CalamineWorkbook.from_path(full_path)
            for sname in wb.sheet_names:
                _ = wb.get_sheet_by_name(sname).to_python()
        elif lib == "fastexcel":
            reader = fastexcel.read_excel(full_path)
            for sname in reader.sheet_names:
                _ = reader.load_sheet(sname).to_polars()
    elif op == "stream.load":
        cnt = 0
        if lib == "supaxlsx":
            for _row in supaxlsx.stream.load(full_path):
                cnt += 1
        elif lib == "openpyxl":
            wb = openpyxl.load_workbook(full_path, read_only=True, data_only=True)
            ws = wb.active
            assert ws is not None
            for _row in ws.iter_rows(values_only=True):
                cnt += 1
            wb.close()
        assert cnt > 0
    elif op == "dump":
        rows = supaxlsx.load(full_path)
        headers = list(rows[0].keys()) if rows else []
        tuples = [tuple(r[k] for k in headers) for r in rows]
        df = pl.DataFrame(rows) if lib == "polars" else None
        tmp = tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False)
        tmp_path = tmp.name
        tmp.close()
        try:
            gc.collect()
            base_rss = _peak_rss_mb()
            t0 = time.perf_counter()
            if lib == "supaxlsx":
                supaxlsx.dump(rows, tmp_path)
            elif lib == "xlsxwriter":
                wb = xlsxwriter.Workbook(tmp_path, {"constant_memory": True})
                ws = wb.add_worksheet()
                ws.write_row(0, 0, headers)
                for r_idx, row in enumerate(tuples, start=1):
                    ws.write_row(r_idx, 0, row)
                wb.close()
            elif lib == "polars" and df is not None:
                df.write_excel(tmp_path)
            elif lib == "openpyxl":
                wb = openpyxl.Workbook(write_only=True)
                ws = wb.create_sheet()
                ws.append(headers)
                for row in tuples:
                    ws.append(row)
                wb.save(tmp_path)
            dt = time.perf_counter() - t0
            out_mb = os.path.getsize(tmp_path) / 1_000_000.0
            peak = _peak_rss_mb()
            return {
                "op": op,
                "file": file,
                "lib": lib,
                "ms": round(dt * 1000.0, 3),
                "mb_s": round(out_mb / dt, 2),
                "peak_rss_delta_mb": round(max(0.0, peak - base_rss), 2),
            }
        finally:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
    elif op == "stream.dump":
        tmp = tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False)
        tmp_path = tmp.name
        tmp.close()
        try:

            def gen_rows():
                for r in range(1_000_000):
                    yield (
                        r,
                        f"cat_{r & 63}",
                        (r * 17) % 10_000,
                        (r % 500) * 0.5,
                        r * 1.5,
                        (r & 255) - 128,
                        f"tag_{r & 15}",
                        (r * 31) % 997,
                        (r % 100) * 0.25,
                        r & 1023,
                        (r * 13) % 777,
                        r * 0.01,
                    )

            headers = [f"col_{c}" for c in range(12)]
            if lib == "supaxlsx":
                supaxlsx.stream.dump(gen_rows(), tmp_path, header=headers)
            elif lib == "xlsxwriter":
                wb = xlsxwriter.Workbook(tmp_path, {"constant_memory": True})
                ws = wb.add_worksheet("BigData")
                ws.write_row(0, 0, headers)
                for r_idx, row in enumerate(gen_rows(), start=1):
                    ws.write_row(r_idx, 0, row)
                wb.close()
            elif lib == "openpyxl":
                wb = openpyxl.Workbook(write_only=True)
                ws = wb.create_sheet("BigData")
                ws.append(headers)
                for row in gen_rows():
                    ws.append(row)
                wb.save(tmp_path)
            dt = time.perf_counter() - t0
            out_mb = os.path.getsize(tmp_path) / 1_000_000.0
            peak = _peak_rss_mb()
            return {
                "op": op,
                "file": file,
                "lib": lib,
                "ms": round(dt * 1000.0, 3),
                "mb_s": round(out_mb / dt, 2),
                "peak_rss_delta_mb": round(max(0.0, peak - base_rss), 2),
            }
        finally:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)

    dt = time.perf_counter() - t0
    peak = _peak_rss_mb()
    return {
        "op": op,
        "file": file,
        "lib": lib,
        "ms": round(dt * 1000.0, 3),
        "mb_s": round(file_mb / dt, 2),
        "peak_rss_delta_mb": round(max(0.0, peak - base_rss), 2),
    }


RSS_BUDGETS_MB: dict[tuple[str, str], float] = {
    ("load", "wide-120cols.xlsx"): 105.0,
    ("load", "numeric-dense-100k.xlsx"): 100.0,
    ("workbook.load", "multisheet-10x50k.xlsx"): 290.0,
    ("dump", "messy-i18n-styles.xlsx"): 12.0,
    ("dump", "numeric-dense-100k.xlsx"): 12.0,
    ("stream.load", "massive-1m.xlsx"): 2.0,
    ("stream.dump", "massive-1m.xlsx"): 8.0,
}


def run_all(
    lib_filter: str = "supaxlsx", flt: str = "", check_budgets: bool = False
) -> list[dict[str, object]]:
    all_flag = lib_filter in ("*", "all")
    libs = (
        set(
            cases.ALL_READ_LIBS
            + cases.ALL_WRITE_LIBS
            + cases.ALL_STREAM_LIBS
            + cases.ALL_STREAM_WRITE_LIBS
        )
        if all_flag
        else {x.strip() for x in lib_filter.split(",")}
    )

    jobs: list[tuple[str, str, str]] = []
    for f in cases.READ_FILES:
        if flt and flt not in f.lower() and flt not in "load":
            continue
        for lib in cases.ALL_READ_LIBS:
            if lib in libs:
                if lib == "openpyxl" and f in (
                    "wide-120cols.xlsx",
                    "numeric-dense-100k.xlsx",
                ):
                    continue
                jobs.append(("load", f, lib))

    if not flt or "multisheet" in flt:
        for lib in ("supaxlsx", "calamine", "fastexcel"):
            if lib in libs:
                jobs.append(("workbook.load", "multisheet-10x50k.xlsx", lib))

    for f in cases.WRITE_FILES:
        if flt and flt not in f.lower() and flt not in "dump":
            continue
        for lib in cases.ALL_WRITE_LIBS:
            if lib in libs:
                if lib == "openpyxl" and f == "numeric-dense-100k.xlsx":
                    continue
                jobs.append(("dump", f, lib))

    if not flt or "stream" in flt or "1m" in flt:
        for lib in cases.ALL_STREAM_LIBS:
            if lib in libs:
                if lib == "openpyxl":
                    continue
                jobs.append(("stream.load", "massive-1m.xlsx", lib))
        for lib in cases.ALL_STREAM_WRITE_LIBS:
            if lib in libs:
                if lib == "openpyxl":
                    continue
                jobs.append(("stream.dump", "massive-1m.xlsx", lib))

    results: list[dict[str, object]] = []
    budget_failures: list[str] = []
    for op, f, lib in jobs:
        proc = subprocess.run(
            [sys.executable, __file__, "--single", op, f, lib],
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            row = json.loads(proc.stdout.strip())
            print(json.dumps(row))
            results.append(row)
            if check_budgets and lib == "supaxlsx":
                budget = RSS_BUDGETS_MB.get((op, f))
                rss_val = float(row["peak_rss_delta_mb"])
                if budget is not None and rss_val > budget:
                    budget_failures.append(
                        f"cpython {op} {f}: {rss_val:.2f} MB > budget {budget:.2f} MB"
                    )
        else:
            print(f"Probe failed ({op} {f} {lib}): {proc.stderr}", file=sys.stderr)
    if budget_failures:
        print(
            "RSS budget check failed:\n" + "\n".join(budget_failures), file=sys.stderr
        )
        sys.exit(1)
    return results


if __name__ == "__main__":
    if len(sys.argv) >= 5 and sys.argv[1] == "--single":
        print(json.dumps(run_single(sys.argv[2], sys.argv[3], sys.argv[4])))
    else:
        run_all(check_budgets="--check-budgets" in sys.argv[1:])
