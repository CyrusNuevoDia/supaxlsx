"""Pyodide (WASM SIMD128) throughput + isolated Peak RSS Δ benchmark runner.

Runs each ``(op, file, lib)`` case inside an isolated
``py/.pyodide-venv/bin/python`` subprocess and exports ``py/benchmarks/pyodide.csv``.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import platform
import subprocess
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402

PY_DIR = cases.REPO_ROOT / "py"
PYODIDE_PYTHON = PY_DIR / ".pyodide-venv" / "bin" / "python"
OUT_CSV = cases.BENCH_DIR / "pyodide.csv"
RESULT_PREFIX = "__SUPAXLSX_PYODIDE_RESULT__"

_PROBE_SCRIPT = """\
import json
import platform

info = {
    "python_version": platform.python_version(),
    "pyodide_version": None,
    "supaxlsx_ok": False,
    "openpyxl_ok": False,
    "xlsxwriter_ok": False,
}
try:
    import pyodide  # type: ignore[import-not-found]
    info["pyodide_version"] = getattr(pyodide, "__version__", None)
except Exception:
    pass
try:
    import supaxlsx  # type: ignore[import-not-found]
    info["supaxlsx_ok"] = hasattr(supaxlsx, "load")
except Exception:
    pass
try:
    import openpyxl  # type: ignore[import-not-found]
    info["openpyxl_ok"] = hasattr(openpyxl, "load_workbook")
except Exception:
    pass
try:
    import xlsxwriter  # type: ignore[import-not-found]
    info["xlsxwriter_ok"] = hasattr(xlsxwriter, "Workbook")
except Exception:
    pass
print("__SUPAXLSX_PYODIDE_RESULT__" + json.dumps(info))
"""

_WORKER_SCRIPT = """\
import gc
import json
import os
import statistics
import sys
import tempfile
import time

op = sys.argv[1]
fname = sys.argv[2]
full_path = sys.argv[3]
lib = sys.argv[4]
fast = sys.argv[5] == "1"


def _rss_mb() -> float:
    try:
        import js  # type: ignore[import-not-found]

        rss = float(js.process.memoryUsage().rss)
        if rss > 0:
            return rss / 1_000_000.0
    except Exception:
        pass
    try:
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if rss > 0:
            if sys.platform == "darwin":
                return rss / 1_000_000.0
            return rss / 1000.0
    except Exception:
        pass
    return 0.0


def _warmup(target_lib: str) -> None:
    import supaxlsx

    tiny = supaxlsx.dumps([{"a": 1, "b": "x"}, {"a": 2, "b": "y"}])
    if target_lib == "supaxlsx":
        supaxlsx.loads(tiny)
        list(supaxlsx.stream.loads(tiny))
    elif target_lib == "openpyxl":
        import io
        import openpyxl

        wb = openpyxl.load_workbook(io.BytesIO(tiny), read_only=True, data_only=True)
        wb.close()
    elif target_lib == "xlsxwriter":
        import io
        import xlsxwriter

        wb = xlsxwriter.Workbook(io.BytesIO(), {"in_memory": True})
        ws = wb.add_worksheet()
        ws.write_row(0, 0, ["a", "b"])
        wb.close()


_warmup(lib)
file_mb = os.path.getsize(full_path) / 1_000_000.0

rows = None
headers = []
tuples = []
tmp_path = None

if op == "dump":
    import supaxlsx

    rows = supaxlsx.load(full_path)
    headers = list(rows[0].keys()) if rows else []
    tuples = [tuple(r[k] for k in headers) for r in rows]
    tf = tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False)
    tmp_path = tf.name
    tf.close()
elif op == "stream.dump":
    tf = tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False)
    tmp_path = tf.name
    tf.close()


def _gen_1m():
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


def run_once() -> float:
    if op == "load":
        if lib == "supaxlsx":
            import supaxlsx

            res = supaxlsx.load(full_path)
            assert len(res) > 0
            return file_mb
        if lib == "openpyxl":
            import openpyxl

            wb = openpyxl.load_workbook(full_path, read_only=True, data_only=True)
            ws = wb.active
            assert ws is not None
            cnt = sum(1 for _ in ws.iter_rows(values_only=True))
            wb.close()
            assert cnt > 0
            return file_mb
    elif op == "workbook.load":
        if lib == "supaxlsx":
            import supaxlsx

            wb = supaxlsx.workbook.load(full_path)
            assert len(wb["sheets"]) == 10
            return file_mb
    elif op == "stream.load":
        if lib == "supaxlsx":
            import supaxlsx

            cnt = sum(1 for _ in supaxlsx.stream.load(full_path))
            assert cnt > 0
            return file_mb
    elif op == "dump":
        assert tmp_path is not None
        if lib == "supaxlsx":
            import supaxlsx

            supaxlsx.dump(rows, tmp_path)
        elif lib == "xlsxwriter":
            import xlsxwriter

            wb = xlsxwriter.Workbook(tmp_path, {"constant_memory": True})
            ws = wb.add_worksheet()
            ws.write_row(0, 0, headers)
            for r_idx, row in enumerate(tuples, start=1):
                ws.write_row(r_idx, 0, row)
            wb.close()
        elif lib == "openpyxl":
            import openpyxl

            wb = openpyxl.Workbook(write_only=True)
            ws = wb.create_sheet()
            ws.append(headers)
            for row in tuples:
                ws.append(row)
            wb.save(tmp_path)
        return os.path.getsize(tmp_path) / 1_000_000.0
    elif op == "stream.dump":
        assert tmp_path is not None
        hdrs = [f"col_{c}" for c in range(12)]
        if lib == "supaxlsx":
            import supaxlsx

            supaxlsx.stream.dump(_gen_1m(), tmp_path, header=hdrs)
        return os.path.getsize(tmp_path) / 1_000_000.0
    raise ValueError(f"Unsupported {op} / {lib}")


try:
    gc.collect()
    base_rss = _rss_mb()
    t0 = time.perf_counter()
    measured_mb = run_once()
    first_s = time.perf_counter() - t0
    peak_rss_delta = max(0.0, _rss_mb() - base_rss)

    if op in ("stream.load", "stream.dump") or first_s > 2.0:
        samples = [first_s]
    else:
        iters = 3 if fast else (7 if first_s < 0.1 else 3)
        samples = []
        for _ in range(iters):
            s0 = time.perf_counter()
            measured_mb = run_once()
            samples.append(time.perf_counter() - s0)

    med_s = float(statistics.median(samples))
    mb_s = measured_mb / med_s if med_s > 0 else 0.0
    payload = {
        "op": op,
        "file": fname,
        "lib": lib,
        "ms": round(med_s * 1000.0, 3),
        "mb_s": round(mb_s, 2),
        "peak_rss_delta_mb": round(peak_rss_delta, 2),
    }
    print("__SUPAXLSX_PYODIDE_RESULT__" + json.dumps(payload))
finally:
    if tmp_path and os.path.exists(tmp_path):
        os.unlink(tmp_path)
"""


def _extract_result(stdout: str) -> dict[str, Any]:
    for line in reversed(stdout.splitlines()):
        if line.startswith(RESULT_PREFIX):
            return json.loads(line[len(RESULT_PREFIX) :])
    raise RuntimeError(f"Missing result marker in Pyodide output:\n{stdout}")


def _probe_env() -> dict[str, Any]:
    if not PYODIDE_PYTHON.is_file():
        raise RuntimeError(
            f"Pyodide venv not found at {PYODIDE_PYTHON}. "
            "Run `just py build-pyodide` and `just py benchmark pyodide`."
        )
    proc = subprocess.run(
        [str(PYODIDE_PYTHON), "-c", _PROBE_SCRIPT],
        cwd=str(PY_DIR),
        capture_output=True,
        text=True,
        check=True,
    )
    info = _extract_result(proc.stdout)
    if not info.get("supaxlsx_ok"):
        raise RuntimeError("`supaxlsx` is not installed in py/.pyodide-venv.")
    return info


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lib", default="supaxlsx")
    parser.add_argument("--fast", action="store_true")
    parser.add_argument("--fresh", action="store_true")
    parser.add_argument("filter", nargs="?", default="")
    args = parser.parse_args()

    env = _probe_env()
    all_flag = args.lib.strip().lower() in ("*", "all")
    allowed = (
        {"supaxlsx", "openpyxl", "xlsxwriter"}
        if all_flag
        else {x.strip().lower() for x in args.lib.split(",") if x.strip()}
    )
    if not env.get("openpyxl_ok"):
        allowed.discard("openpyxl")
    if not env.get("xlsxwriter_ok"):
        allowed.discard("xlsxwriter")
    flt = args.filter.lower()

    jobs: list[tuple[str, str, str]] = []
    for f in cases.READ_FILES:
        if flt and flt not in f.lower() and flt not in "load":
            continue
        for lib in ("supaxlsx", "openpyxl"):
            if lib not in allowed:
                continue
            if lib == "openpyxl" and f in (
                "wide-120cols.xlsx",
                "numeric-dense-100k.xlsx",
            ):
                continue
            jobs.append(("load", f, lib))

    if not flt or "multisheet" in flt or "workbook" in flt:
        if "supaxlsx" in allowed:
            jobs.append(("workbook.load", "multisheet-10x50k.xlsx", "supaxlsx"))

    for f in cases.WRITE_FILES:
        if flt and flt not in f.lower() and flt not in "dump":
            continue
        for lib in ("supaxlsx", "xlsxwriter", "openpyxl"):
            if lib not in allowed:
                continue
            if lib == "openpyxl" and f == "numeric-dense-100k.xlsx":
                continue
            jobs.append(("dump", f, lib))

    if not flt or "stream" in flt or "1m" in flt:
        if "supaxlsx" in allowed:
            jobs.append(("stream.load", "massive-1m.xlsx", "supaxlsx"))
            jobs.append(("stream.dump", "massive-1m.xlsx", "supaxlsx"))

    print(
        f"Running Pyodide benchmarks (WASM SIMD128) on {platform.machine()} · "
        f"Pyodide {env.get('pyodide_version')} · Python {env.get('python_version')} "
        f"({len(jobs)} cases)"
    )

    rows: list[dict[str, Any]] = []
    for op, fname, lib in jobs:
        full_path = str(cases.DATASETS_DIR / fname)
        proc = subprocess.run(
            [
                str(PYODIDE_PYTHON),
                "-c",
                _WORKER_SCRIPT,
                op,
                fname,
                full_path,
                lib,
                "1" if args.fast else "0",
            ],
            cwd=str(PY_DIR),
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0:
            rec = _extract_result(proc.stdout)
            rows.append(rec)
            print(
                f"  {op:14s} | {fname:24s} | {lib:10s} | "
                f"{rec['ms']:9.2f} ms | {rec['mb_s']:6.2f} MB/s | "
                f"RSS Δ {rec['peak_rss_delta_mb']:6.2f} MB"
            )
        else:
            print(
                f"  FAILED ({op} {fname} {lib}): {proc.stderr.strip()}",
                file=sys.stderr,
            )

    if not flt and all_flag and rows:
        OUT_CSV.parent.mkdir(parents=True, exist_ok=True)
        with open(OUT_CSV, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(
                ["runtime", "op", "file", "lib", "ms", "mb_s", "peak_rss_delta_mb"]
            )
            for r in rows:
                w.writerow(
                    [
                        "pyodide",
                        r["op"],
                        r["file"],
                        r["lib"],
                        f"{float(r['ms']):.3f}",
                        f"{float(r['mb_s']):.2f}",
                        f"{float(r['peak_rss_delta_mb']):.2f}",
                    ]
                )
        print(f"Exported {len(rows)} rows to {OUT_CSV}")


if __name__ == "__main__":
    main()
