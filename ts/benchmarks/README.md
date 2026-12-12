# supaxlsx benchmarks

**`supaxlsx` is the fastest XLSX library for JavaScript — 11.1×–19.2× faster single-sheet parsing, 49.6× faster multi-sheet workbooks, and 6.1×–9.8× faster encoding on Bun and Node, plus 4.6×–7.7× faster in Chrome with 60fps Web Worker encoding and zero dependencies.**

## Summary

Geometric-mean speedup ranges of `supaxlsx` over every benchmarked library across `parse`, `workbook.parse`, `stream.parse`, `bytes`, and `stream.bytes` on all 6 datasets (from `117 KB` to `113 MB` / `1,000,000` rows):

| Operation | Bun `1.4.5` | Node `v26.14.0` | Chrome `158` |
| --- | ---: | ---: | ---: |
| `parse` | **11.1×–19.2×** faster (37.5–103.2 MB/s · 10.9–59.8 MB RSS Δ) | **8.6×–17.9×** faster (24.8–92.5 MB/s · 6.4–69.0 MB RSS Δ) | **4.6×–4.8×** faster (10.6–22.5 MB/s) |
| `workbook.parse` (`10×50k`) | **49.6×** faster (214.0 MB/s · 334.9 MB RSS Δ) | **40.4×** faster (123.5 MB/s · 367.3 MB RSS Δ) | **5.3×** faster (19.6 MB/s) |
| `stream.parse` (`1M×12`) | **91.2 MB/s** (53.6 MB Peak RSS Δ) | **76.8 MB/s** (32.4 MB Peak RSS Δ) | — |
| `bytes` | **6.1×–9.8×** faster (40.4–51.2 MB/s · 3.0–60.3 MB RSS Δ) | **4.6×–9.4×** faster (24.5–32.5 MB/s · 0.4–32.3 MB RSS Δ) | **5.8×–7.7×** faster (25.4–28.3 MB/s · 60fps) |
| `stream.bytes` (`1M×12`) | **56.1 MB/s** (38.2 MB Peak RSS Δ) | **44.9 MB/s** (28.9 MB Peak RSS Δ) | — |

## Charts

![](../../assets/speed-vs-ram-bun.svg)

![](../../assets/encode-speed-vs-ram-bun.svg)

![](../../assets/speed-vs-ram-node.svg)

![](../../assets/encode-speed-vs-ram-node.svg)

![](../../assets/speed-vs-ram-chrome.svg)

![](../../assets/encode-speed-vs-ram-chrome.svg)

## Methodology

- **Throughput & memory:** In-memory speeds are `mitata` averages across repeated warmed runs; throughput (`MB/s`) is measured against compressed `.xlsx` archive bytes on disk. Peak RSS Δ is measured in isolated subprocesses (one per operation, dataset, and library) after a 2-row init warmup and before full-file execution so V8/JSC arena retention cannot skew later measurements.
- **Streaming & multi-core:** `stream.parse` on `massive-1m.xlsx` (`113 MB`, `1,000,000 × 12`) reads directly off disk via random-access file descriptor (`ZipReader.openFileSync`) and columnar WASM SIMD128 batches (`layout: "columns"`), never loading the archive into memory. `stream.bytes` pipelines `Z_SYNC_FLUSH` raw DEFLATE blocks across worker threads (`pigz`-style) with bounded in-flight memory. `exceljs` failed to stream `massive-1m.xlsx` (`unzipper` ZIP64 signature error) and is omitted from that panel.
- **Browser measurements:** Headless Chrome `158` via CDP with `--enable-precise-memory-info --js-flags=--expose-gc` records median wall time, worst-case `requestAnimationFrame` delta (`> 16.7 ms` drops 60fps frames), and peak JS heap Δ across `File` inputs. Files `>= 256 KB` and writes `>= 2,000` rows automatically offload to `client-worker.mjs`, holding `16.6–16.8 ms` max rAF across all encoding workloads while SheetJS (`xlsx`) and `exceljs` freeze the main thread for `383–2,315 ms`.
- **Environment:** Apple M3 Max (`arm64`) · `Bun 1.4.5`, `Node v26.14.0`, `Headless Chrome 158` · `supaxlsx 0.0.1`, `xlsx (SheetJS) 0.20.3`, and `exceljs 4.4.0`.

## Reproducing the results

Run benchmarks with `just` (datasets generate automatically via `datasets/prepare.ts`; defaults to `supaxlsx` only, pass `--lib all` for all libraries):

```bash
just ts benchmark bun --lib all
just ts benchmark node --lib all
just ts benchmark chrome --lib all
just ts benchmark --lib all
```

## Raw results

These benchmarks compare `supaxlsx`, `xlsx` (SheetJS), and `exceljs` across single-sheet parsing, 10-sheet parallel workbook parsing, encoding, 1M-row streaming, peak RSS memory, and browser UI frame smoothness on Bun `1.4.5`, Node `v26.14.0`, and Headless Chrome `158`, from `117 KB` (`1,000 × 12`) to `113 MB` (`1,000,000 × 12`).

Full raw results are published as CSVs right in this directory:

- [bun.csv](bun.csv) — `parse`, `workbook.parse`, `bytes`, and 1M-row `stream.parse` & `stream.bytes` on Bun `1.4.5`
- [node.csv](node.csv) — `parse`, `workbook.parse`, `bytes`, and 1M-row `stream.parse` & `stream.bytes` on Node `v26.14.0`
- [chrome.csv](chrome.csv) — Headless Chrome `158` `parse`, `workbook.parse`, and `bytes` (wall time, MB/s, max rAF, peak JS heap Δ, Web Worker status)
