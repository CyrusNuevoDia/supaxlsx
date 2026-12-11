"""Run CPython pyperf + RAM probes and export py/benchmarks/cpython.csv."""

from __future__ import annotations

import argparse
import csv
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402
import ram  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--lib", default="supaxlsx")
    parser.add_argument("--fast", action="store_true")
    parser.add_argument("--fresh", action="store_true")
    parser.add_argument("filter", nargs="?", default="")
    args = parser.parse_args()

    ram_rows = ram.run_all(args.lib, args.filter.lower())

    tmp_json = tempfile.NamedTemporaryFile(suffix=".json", delete=False)
    tmp_json_path = tmp_json.name
    tmp_json.close()
    os.unlink(tmp_json_path)

    speed_script = str(Path(__file__).resolve().parent / "speed.py")
    cmd = [sys.executable, speed_script, "--lib", args.lib, "--json", tmp_json_path]
    if args.fast:
        cmd.append("--fast")
    if args.filter:
        cmd.append(args.filter)
    subprocess.run(cmd, check=False)

    pyperf_ms: dict[str, float] = {}
    if os.path.exists(tmp_json_path):
        with open(tmp_json_path, encoding="utf-8") as fh:
            data = json.load(fh)
        os.unlink(tmp_json_path)
        for bm in data.get("benchmarks", []):
            name = bm.get("metadata", {}).get("name")
            runs = bm.get("runs", [])
            vals = [v for r in runs for v in r.get("values", [])]
            if name and vals:
                pyperf_ms[name] = (sum(vals) / len(vals)) * 1000.0

    cases.BENCH_DIR.mkdir(parents=True, exist_ok=True)
    out_csv = cases.BENCH_DIR / "cpython.csv"
    with open(out_csv, "w", newline="", encoding="utf-8") as fh:
        writer = csv.writer(fh)
        writer.writerow(
            ["runtime", "op", "file", "lib", "ms", "mb_s", "peak_rss_delta_mb"]
        )
        for row in ram_rows:
            op = str(row["op"])
            f = str(row["file"])
            lib = str(row["lib"])
            probe_ms = float(str(row["ms"]))
            probe_mbs = float(str(row["mb_s"]))
            rss = float(str(row["peak_rss_delta_mb"]))
            key = f"{op}::{f}::{lib}"
            ms = pyperf_ms.get(key, probe_ms)
            mb = probe_mbs * (probe_ms / 1000.0)
            mb_s = mb / (ms / 1000.0)
            writer.writerow(
                ["cpython", op, f, lib, f"{ms:.3f}", f"{mb_s:.2f}", f"{rss:.2f}"]
            )
    print(f"Exported {len(ram_rows)} rows to {out_csv}")


if __name__ == "__main__":
    main()
