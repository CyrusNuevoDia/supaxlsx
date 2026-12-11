"""Benchmark dataset definitions and helpers for supaxlsx Python benchmarks."""

from __future__ import annotations

from pathlib import Path

BENCH_SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = BENCH_SCRIPTS_DIR.parents[2]
DATASETS_DIR = REPO_ROOT / "datasets"
BENCH_DIR = REPO_ROOT / "py" / "benchmarks"
ASSETS_DIR = REPO_ROOT / "assets"

READ_FILES = [
    "small-mixed.xlsx",
    "messy-i18n-styles.xlsx",
    "wide-120cols.xlsx",
    "numeric-dense-100k.xlsx",
]

WRITE_FILES = [
    "small-mixed.xlsx",
    "messy-i18n-styles.xlsx",
    "numeric-dense-100k.xlsx",
]

ALL_READ_LIBS = ["supaxlsx", "calamine", "fastexcel", "polars", "openpyxl"]
ALL_WRITE_LIBS = ["supaxlsx", "xlsxwriter", "polars", "openpyxl"]
ALL_STREAM_LIBS = ["supaxlsx", "openpyxl"]
ALL_STREAM_WRITE_LIBS = ["supaxlsx", "xlsxwriter", "openpyxl"]
