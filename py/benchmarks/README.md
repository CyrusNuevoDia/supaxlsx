# supaxlsx benchmarks

**`supaxlsx` is the fastest Python XLSX library — 1.6×–15.2× faster single-sheet reading with lower peak RSS than `fastexcel`/`polars`/`calamine`, 4.1×–7.3× faster multi-sheet workbooks, 13.7×–20.8× faster encoding in 0.4–4.2 MB peak RSS Δ, and 16.2× faster 1M-row streaming writes with 0.21 MB streaming read RSS Δ on CPython 3.15, plus 28.0×–53.9× faster on Pyodide WebAssembly SIMD128 with zero dependencies.**

## Summary

Geometric-mean speedup ranges of `supaxlsx` over every benchmarked Python and Rust-backed library (`fastexcel`, `polars`, `python-calamine`, `xlsxwriter`, `openpyxl`) across all 6 datasets (from `117 KB` to `113 MB` / `1,000,000` rows):

| Operation | CPython `3.15.2` | Pyodide `WASM` |
| --- | ---: | ---: |
| `load` | **1.6×–15.2×** faster (35.7–55.5 MB/s · 1.4–92.0 MB RSS Δ) | **28.0×** faster (25.2–46.2 MB/s) |
| `workbook.load` (`10×50k`) | **4.1×–7.3×** faster (112.3 MB/s · 266.4 MB RSS Δ) | **35.9 MB/s** (`983 ms`) |
| `stream.load` (`1M×12`) | **60.8 MB/s** (0.21 MB Peak RSS Δ) | **43.1 MB/s** (0.59 MB Peak RSS Δ) |
| `dump` | **13.7×–20.8×** faster (29.8–43.8 MB/s · 0.4–4.2 MB RSS Δ) | **36.4×–53.9×** faster (24.6–36.8 MB/s) |
| `stream.dump` (`1M×12`) | **16.2×** faster than `xlsxwriter` (53.3 MB/s · 3.5 MB Peak RSS Δ) | **32.1 MB/s** (0.84 MB Peak RSS Δ) |

## Charts

![](../../assets/speed-vs-ram-cpython.svg)

![](../../assets/encode-speed-vs-ram-cpython.svg)

![](../../assets/speed-vs-ram-pyodide.svg)

![](../../assets/encode-speed-vs-ram-pyodide.svg)

## Methodology

- **Throughput & memory:** Throughput is measured sequentially with [`pyperf`](https://pyperf.readthedocs.io/) across isolated worker subprocesses with automatic loop calibration and warmup discarding; throughput (`MB/s`) is measured against compressed `.xlsx` archive bytes on disk. Peak RSS Δ (`ru_maxrss`) is measured in separate isolated subprocesses after a 2-row init warmup and before full-file execution so allocator arenas cannot skew memory readings.
- **Native Rust core & multi-core pipelines:** `supaxlsx` splits `>= 2 MiB` worksheets across worker threads outside the GIL on `<row` boundaries using NEON/SWAR XML scanning, materializes columnar numeric vectors directly into Python `array.array` buffers, and encodes sheets with `pigz`-style parallel `FlushCompress::Sync` raw DEFLATE + `crc32fast::Hasher::combine`. Streaming (`stream.load` / `stream.loads` / `stream.dump` / `stream.dumps`) runs in constant memory directly against OS file descriptors or chunk iterators.
- **Pyodide measurements:** Built with `wasm32-unknown-emscripten` + `-C target-feature=+simd128` (`just py build-pyodide`) and executed in isolated `.pyodide-venv/bin/python` subprocesses (one per operation, dataset, and library) across all 6 datasets, comparing `supaxlsx` against `openpyxl` and `xlsxwriter`.
- **Environment:** Apple M3 Max (`arm64`) · `CPython 3.15.2` & `Pyodide 314.0.8` (`Python 3.14.2`, `wasm32-emscripten`, SIMD128) · `supaxlsx 0.0.1`, `fastexcel`, `python-calamine`, `polars`, `xlsxwriter`, and `openpyxl`.

## Reproducing the results

Run benchmarks with `just` (datasets generate automatically via `datasets/prepare.ts`):

```bash
just py benchmark cpython --lib all
just py benchmark pyodide --lib all
just py benchmark --lib all
```

Or run the individual scripts in `py/scripts/benchmark/`:

```bash
cd py
uv sync --reinstall-package supaxlsx
uv run python scripts/benchmark/export_csv.py --lib all
uv run python scripts/benchmark/charts.py --runtime cpython
just build-pyodide
uv run python scripts/benchmark/pyodide.py --lib all
uv run python scripts/benchmark/charts.py --runtime pyodide
```

## Raw results

These benchmarks compare `supaxlsx` against Rust-native (`fastexcel`, `python-calamine`, `polars`) and pure-Python (`openpyxl`, `xlsxwriter`) libraries across single-sheet reading, 10-sheet workbook reading, writing, and 1M-row constant-memory streaming on CPython and Pyodide WebAssembly SIMD128, from `117 KB` (`1,000 × 12`) to `113 MB` (`1,000,000 × 12`).

Full raw results are published as CSVs right in this directory:

- [cpython.csv](cpython.csv) — `load`, `workbook.load`, `dump`, `stream.load`, and `stream.dump` on CPython `3.15.2` (mean ms, MB/s, Peak RSS Δ)
- [pyodide.csv](pyodide.csv) — Pyodide WebAssembly SIMD128 `load`, `workbook.load`, `dump`, `stream.load`, and `stream.dump` (median ms, MB/s, Peak RSS Δ)
