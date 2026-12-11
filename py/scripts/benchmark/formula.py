"""Benchmark CPython 3.15 + Rust formula engine on 50k DAG & Excel 365 dynamic arrays."""

from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path

from supaxlsx import Formula, FormulaEngine, Sheet


def build_50k_workload() -> list[Sheet]:
    sku_rows: list[list[object]] = [["sku", "price", "tax_rate"]]
    for i in range(2000):
        sku_rows.append([f"SKU_{i}", 10.0 + (i % 97) * 0.5, 0.08 + (i % 5) * 0.01])

    order_rows: list[list[object]] = [
        ["sku", "qty", "unit_price", "subtotal", "tax", "discount", "total"]
    ]
    for i in range(10_000):
        r_num = i + 2
        order_rows.append(
            [
                f"SKU_{i % 2000}",
                (i % 20) + 1,
                Formula(f"VLOOKUP(A{r_num},Catalog!A2:C2001,2,FALSE)", None),
                Formula(f"B{r_num}*C{r_num}", None),
                Formula(f"D{r_num}*VLOOKUP(A{r_num},Catalog!A2:C2001,3,FALSE)", None),
                Formula(f"IF(D{r_num}>200,D{r_num}*0.1,0)", None),
                Formula(f"D{r_num}+E{r_num}-F{r_num}", None),
            ]
        )
    return [
        Sheet(name="Catalog", header=False, data=sku_rows),
        Sheet(name="Orders", header=False, data=order_rows),
    ]


def build_o365_workload() -> list[Sheet]:
    regions = ["North", "South", "East", "West"]
    sales_rows: list[list[object]] = [["region", "sku", "amount", "flag"]]
    for i in range(10_000):
        sales_rows.append(
            [
                regions[i % 4],
                f"SKU_{i % 150}",
                10 + ((i * 37) % 500),
                "Y" if i % 3 == 0 else "N",
            ]
        )
    summary_rows: list[list[object]] = [
        ["UniqueRegions", "HighValueCount", "Top5Sorted", "ReduceTotal"],
        [
            Formula("ROWS(UNIQUE(Sales!A2:A10001))", None),
            Formula(
                "LET(vals, Sales!C2:C10001, flt, FILTER(vals, vals>=400), ROWS(flt))",
                None,
            ),
            Formula(
                'TEXTJOIN(",", TRUE, TAKE('
                "SORT(FILTER(Sales!C2:C10001, Sales!C2:C10001>=490), 1, -1), 5))",
                None,
            ),
            Formula(
                "REDUCE(0, Sales!C2:C501, LAMBDA(acc, x, acc + IF(x>250, x, 0)))",
                None,
            ),
        ],
    ]
    return [
        Sheet(name="Sales", header=False, data=sales_rows),
        Sheet(name="Summary", header=False, data=summary_rows),
    ]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--json", type=Path, default=None)
    args = parser.parse_args()

    sheets_50k = build_50k_workload()
    sheets_o365 = build_o365_workload()

    t0 = time.perf_counter()
    eng = FormulaEngine(sheets_50k)
    cold_ms = (time.perf_counter() - t0) * 1000.0
    eng.get_cell("Orders", 1, 6)

    warm_samples = []
    for _ in range(5):
        t = time.perf_counter()
        eng = FormulaEngine(sheets_50k)
        warm_samples.append((time.perf_counter() - t) * 1000.0)
    warm_ms = statistics.median(warm_samples)

    recalc_samples = []
    for _ in range(5):
        t = time.perf_counter()
        eng.recalculate()
        recalc_samples.append((time.perf_counter() - t) * 1000.0)
    recalc_ms = statistics.median(recalc_samples)

    t_edit0 = time.perf_counter()
    for i in range(200):
        eng.set_cell("Orders", 1 + (i % 100), 1, 50 + i)
    edit_ms = ((time.perf_counter() - t_edit0) * 1000.0) / 200.0

    o365_samples = []
    for _ in range(5):
        t = time.perf_counter()
        oe = FormulaEngine(sheets_o365)
        oe.get_cell("Summary", 1, 3)
        o365_samples.append((time.perf_counter() - t) * 1000.0)
    o365_ms = statistics.median(o365_samples)

    rows = [
        {
            "runtime": "cpython",
            "benchmark": "50k_dag_cold",
            "lib": "supaxlsx",
            "ms": cold_ms,
        },
        {
            "runtime": "cpython",
            "benchmark": "50k_dag_warm",
            "lib": "supaxlsx",
            "ms": warm_ms,
        },
        {
            "runtime": "cpython",
            "benchmark": "50k_recalc",
            "lib": "supaxlsx",
            "ms": recalc_ms,
        },
        {
            "runtime": "cpython",
            "benchmark": "50k_set_cell",
            "lib": "supaxlsx",
            "ms": edit_ms,
        },
        {
            "runtime": "cpython",
            "benchmark": "o365_10k_dynamic",
            "lib": "supaxlsx",
            "ms": o365_ms,
        },
    ]
    if args.json is not None:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(rows, indent=2), encoding="utf-8")
    for r in rows:
        print(f"{r['runtime']} | {r['benchmark']} | {r['lib']} = {r['ms']:.4f} ms")


if __name__ == "__main__":
    main()
