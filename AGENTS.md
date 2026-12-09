# AGENTS.md

Operational guide for agents and maintainers working on `supaxlsx` (TypeScript in `ts/`, Python + Rust in `py/`).

## Quick commands

```bash
just check                                 # run full checks across both ts/ and py/
just build                                 # build both ts/ dist bundles and py/ wheel
just fmt / lint / test / benchmark         # run across both ts/ and py/
just ts <check|build|fmt|lint|test|run>    # scoped to ts/
just py <check|build|fmt|lint|test|run>    # scoped to py/
just benchmark [filter] [--lib a,b,c|all]  # run benchmarks sequentially across ts/ and py/
```

Always prepend `export PATH="$HOME/.local/share/mise/shims:$PATH"` in shell commands so mise-managed Bun, Node, Python, Rust, and `just` are used. Run `just check` after every code change before claiming anything passes.

## Non-negotiable invariants

1. **Zero runtime dependencies:** Neither `ts/src/` nor `py/src/` may import third-party runtime packages (`ts/package.json` has NO `"dependencies"` field; `py/pyproject.toml` has `dependencies = []`; `py/Cargo.toml` stays minimal pure-Rust).
2. **Never edit generated WASM artifacts by hand:** Modify `ts/scripts/gen-wasm.ts` and run `just ts run scripts/gen-wasm.ts` to regenerate `ts/src/xml/wasm-simd-bytes.ts` and `ts/src/xml/scanner.wasm`.
3. **Never materialize huge XML worksheets as full strings/DOMs:** Always stream chunked DEFLATE directly into the rolling byte XML scanner and out through the streaming ZIP64 writer.
4. **Cap default parallelism at `OS cores - 1`:** Keep automatic worker/thread counts capped at `max(1, cpus - 1)` across Node/Bun `worker_threads`, browser Web Workers, and Python Rust multi-sheet execution.
5. **Sequential CPU benchmarks:** Never run Bun, Node, and CPython benchmarks concurrently. Always use `MB` / `MB/s` units in docs and charts.

## Architecture Map

- **Core Reader/Writer:** `ts/src/{zip,xml,ooxml,parse,parallel,client}` and `py/rust/core/{zip,xml,ooxml,reader,writer,dates}.rs`
- **Formula Engine (Goal 2):** `ts/src/formula/` and `py/rust/core/formula/`
- **Migration Compat & CLI (Goal 3):** `ts/src/compat/{xlsx,exceljs}.ts`, `ts/src/cli.ts`, `py/src/supaxlsx/compat/{openpyxl,calamine}.py`, and `py/src/supaxlsx/cli.py`

See [ADR.md](ADR.md) for architectural decisions and [GOAL.md](GOAL.md), [GOAL2.md](GOAL2.md), [GOAL3.md](GOAL3.md) for verification gates.
