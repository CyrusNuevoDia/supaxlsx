import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HyperFormula } from "hyperformula";
import type { createFormulaEngine as CreateFormulaEngineFn } from "../../src/formula/index";
import type { EncodeCell, EncodeSheetInput } from "../../src/types";

const { createFormulaEngine } = (await import(
  new URL("../../dist/formula.mjs", import.meta.url).href
)) as { createFormulaEngine: typeof CreateFormulaEngineFn };

interface Workload50k {
  supaSheets: Array<EncodeSheetInput>;
  hfSheets: Record<string, Array<Array<string | number>>>;
}

interface BenchRow {
  runtime: string;
  benchmark: string;
  lib: string;
  ms: number;
}

const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const BENCH_DIR = path.resolve(HERE, "..", "..", "benchmarks");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");

function build50kWorkload(): Workload50k {
  const skuRows: Array<Array<EncodeCell>> = [["sku", "price", "tax_rate"]];
  const hfSkuRows: Array<Array<string | number>> = [["sku", "price", "tax_rate"]];
  for (let i = 0; i < 2000; i++) {
    const price = 10 + (i % 97) * 0.5;
    const tax = 0.08 + (i % 5) * 0.01;
    skuRows.push([`SKU_${i}`, price, tax]);
    hfSkuRows.push([`SKU_${i}`, price, tax]);
  }
  const orderRows: Array<Array<EncodeCell>> = [
    ["sku", "qty", "unit_price", "subtotal", "tax", "discount", "total"],
  ];
  const hfOrderRows: Array<Array<string | number>> = [
    ["sku", "qty", "unit_price", "subtotal", "tax", "discount", "total"],
  ];
  for (let i = 0; i < 10_000; i++) {
    const rNum = i + 2;
    const sku = `SKU_${i % 2000}`;
    const qty = (i % 20) + 1;
    orderRows.push([
      sku,
      qty,
      { formula: `VLOOKUP(A${rNum},Catalog!A2:C2001,2,FALSE)`, value: null },
      { formula: `B${rNum}*C${rNum}`, value: null },
      { formula: `D${rNum}*VLOOKUP(A${rNum},Catalog!A2:C2001,3,FALSE)`, value: null },
      { formula: `IF(D${rNum}>200,D${rNum}*0.1,0)`, value: null },
      { formula: `D${rNum}+E${rNum}-F${rNum}`, value: null },
    ]);
    hfOrderRows.push([
      sku,
      qty,
      `=VLOOKUP(A${rNum},Catalog!A2:C2001,2,FALSE())`,
      `=B${rNum}*C${rNum}`,
      `=D${rNum}*VLOOKUP(A${rNum},Catalog!A2:C2001,3,FALSE())`,
      `=IF(D${rNum}>200,D${rNum}*0.1,0)`,
      `=D${rNum}+E${rNum}-F${rNum}`,
    ]);
  }
  return {
    supaSheets: [
      { name: "Catalog", header: false, data: skuRows },
      { name: "Orders", header: false, data: orderRows },
    ],
    hfSheets: { Catalog: hfSkuRows, Orders: hfOrderRows },
  };
}

function buildO365Workload(): Array<EncodeSheetInput> {
  const salesRows: Array<Array<EncodeCell>> = [["region", "sku", "amount", "flag"]];
  const regions = ["North", "South", "East", "West"];
  for (let i = 0; i < 10_000; i++) {
    salesRows.push([
      regions[i % 4]!,
      `SKU_${i % 150}`,
      10 + ((i * 37) % 500),
      i % 3 === 0 ? "Y" : "N",
    ]);
  }
  const summaryRows: Array<Array<EncodeCell>> = [
    ["UniqueRegions", "HighValueCount", "Top5Sorted", "ReduceTotal"],
    [
      { formula: "ROWS(UNIQUE(Sales!A2:A10001))", value: null },
      {
        formula:
          'LET(vals, Sales!C2:C10001, flt, FILTER(vals, vals>=400), ROWS(flt))',
        value: null,
      },
      {
        formula:
          'TEXTJOIN(",", TRUE, TAKE(SORT(FILTER(Sales!C2:C10001, Sales!C2:C10001>=490), 1, -1), 5))',
        value: null,
      },
      {
        formula:
          'REDUCE(0, Sales!C2:C501, LAMBDA(acc, x, acc + IF(x>250, x, 0)))',
        value: null,
      },
    ],
  ];
  return [
    { name: "Sales", header: false, data: salesRows },
    { name: "Summary", header: false, data: summaryRows },
  ];
}

function median(vals: Array<number>): number {
  const sorted = [...vals].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function runSuite(runtimeName: string): Array<BenchRow> {
  const { supaSheets, hfSheets } = build50kWorkload();
  const o365Sheets = buildO365Workload();
  const rows: Array<BenchRow> = [];

  // 1. Cold 50k build+eval
  const tCold0 = performance.now();
  const coldEng = createFormulaEngine(supaSheets);
  const tCold = performance.now() - tCold0;
  coldEng.getCell("Orders", 1, 6);
  rows.push({ runtime: runtimeName, benchmark: "50k_dag_cold", lib: "supaxlsx", ms: tCold });

  // 2. Warm 50k build+eval
  const warmSamples: Array<number> = [];
  let eng = coldEng;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    eng = createFormulaEngine(supaSheets);
    warmSamples.push(performance.now() - t0);
  }
  rows.push({
    runtime: runtimeName,
    benchmark: "50k_dag_warm",
    lib: "supaxlsx",
    ms: median(warmSamples),
  });

  // 3. Full recalc
  const recalcSamples: Array<number> = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    eng.recalculate();
    recalcSamples.push(performance.now() - t0);
  }
  rows.push({
    runtime: runtimeName,
    benchmark: "50k_recalc",
    lib: "supaxlsx",
    ms: median(recalcSamples),
  });

  // 4. Incremental setCell (200 edits)
  const tEdit0 = performance.now();
  for (let i = 0; i < 200; i++) {
    eng.setCell("Orders", 1 + (i % 100), 1, 50 + i);
  }
  const tEditAvg = (performance.now() - tEdit0) / 200;
  rows.push({
    runtime: runtimeName,
    benchmark: "50k_set_cell",
    lib: "supaxlsx",
    ms: tEditAvg,
  });

  // 5. Excel 365 10k dynamic array pipeline
  const o365Samples: Array<number> = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const oe = createFormulaEngine(o365Sheets);
    oe.getCell("Summary", 1, 3);
    o365Samples.push(performance.now() - t0);
  }
  rows.push({
    runtime: runtimeName,
    benchmark: "o365_10k_dynamic",
    lib: "supaxlsx",
    ms: median(o365Samples),
  });

  // 6. HyperFormula 3.1 baseline
  const tHf0 = performance.now();
  const hf = HyperFormula.buildFromSheets(hfSheets, { licenseKey: "gpl-v3" });
  const tHfWarm = performance.now() - tHf0;
  rows.push({
    runtime: runtimeName,
    benchmark: "50k_dag_warm",
    lib: "hyperformula",
    ms: tHfWarm,
  });

  const tHfRecalc0 = performance.now();
  hf.rebuildAndRecalculate();
  const tHfRecalc = performance.now() - tHfRecalc0;
  rows.push({
    runtime: runtimeName,
    benchmark: "50k_recalc",
    lib: "hyperformula",
    ms: tHfRecalc,
  });

  const ordersId = hf.getSheetId("Orders")!;
  const tHfEdit0 = performance.now();
  for (let i = 0; i < 200; i++) {
    hf.setCellContents({ sheet: ordersId, row: 1 + (i % 100), col: 1 }, [[50 + i]]);
  }
  const tHfEditAvg = (performance.now() - tHfEdit0) / 200;
  rows.push({
    runtime: runtimeName,
    benchmark: "50k_set_cell",
    lib: "hyperformula",
    ms: tHfEditAvg,
  });

  return rows;
}

function esc(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderSVG(allRows: Array<BenchRow>): string {
  const width = 880;
  const height = 430;
  const out: Array<string> = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif">`,
    `<rect width="${width}" height="${height}" fill="#FFFFFF"/>`,
    `<text x="24" y="32" font-size="16" font-weight="700" fill="#0F172A">supaxlsx Formula Engine — 50,000-Formula DAG &amp; Excel 365 Benchmarks</text>`,
    `<text x="24" y="50" font-size="11" fill="#64748B">Lower is faster · Log-scale milliseconds (ms) across CPython 3.15 + Rust, Bun, and Node vs HyperFormula 3.1</text>`,
  ];

  const panels: Array<{
    title: string;
    benchmark: string;
    entries: Array<{ label: string; rt: string; lib: string; color: string }>;
  }> = [
    {
      title: "50k Multi-Sheet DAG Build + Eval (warm ms)",
      benchmark: "50k_dag_warm",
      entries: [
        { label: "supaxlsx (Python 3.15 + Rust)", rt: "cpython", lib: "supaxlsx", color: "#0284C7" },
        { label: "supaxlsx (Bun)", rt: "bun", lib: "supaxlsx", color: "#2563EB" },
        { label: "supaxlsx (Node)", rt: "node", lib: "supaxlsx", color: "#3B82F6" },
        { label: "HyperFormula 3.1 (Node)", rt: "node", lib: "hyperformula", color: "#94A3B8" },
        { label: "HyperFormula 3.1 (Bun)", rt: "bun", lib: "hyperformula", color: "#CBD5E1" },
      ],
    },
    {
      title: "50k DAG Full recalculate() (warm ms)",
      benchmark: "50k_recalc",
      entries: [
        { label: "supaxlsx (Python 3.15 + Rust)", rt: "cpython", lib: "supaxlsx", color: "#0284C7" },
        { label: "supaxlsx (Bun)", rt: "bun", lib: "supaxlsx", color: "#2563EB" },
        { label: "supaxlsx (Node)", rt: "node", lib: "supaxlsx", color: "#3B82F6" },
        { label: "HyperFormula 3.1 (Node)", rt: "node", lib: "hyperformula", color: "#94A3B8" },
        { label: "HyperFormula 3.1 (Bun)", rt: "bun", lib: "hyperformula", color: "#CBD5E1" },
      ],
    },
    {
      title: "Single-Cell Incremental setCell() (ms)",
      benchmark: "50k_set_cell",
      entries: [
        { label: "supaxlsx (Bun)", rt: "bun", lib: "supaxlsx", color: "#2563EB" },
        { label: "supaxlsx (Node)", rt: "node", lib: "supaxlsx", color: "#3B82F6" },
        { label: "supaxlsx (Python 3.15 + Rust)", rt: "cpython", lib: "supaxlsx", color: "#0284C7" },
        { label: "HyperFormula 3.1 (Bun)", rt: "bun", lib: "hyperformula", color: "#CBD5E1" },
        { label: "HyperFormula 3.1 (Node)", rt: "node", lib: "hyperformula", color: "#94A3B8" },
      ],
    },
    {
      title: "10k-Row Excel 365 Dynamic Pipeline (ms)",
      benchmark: "o365_10k_dynamic",
      entries: [
        { label: "supaxlsx (Python 3.15 + Rust)", rt: "cpython", lib: "supaxlsx", color: "#0284C7" },
        { label: "supaxlsx (Bun)", rt: "bun", lib: "supaxlsx", color: "#2563EB" },
        { label: "supaxlsx (Node)", rt: "node", lib: "supaxlsx", color: "#3B82F6" },
      ],
    },
  ];

  const pw = 415;
  const ph = 175;
  for (let pIdx = 0; pIdx < panels.length; pIdx++) {
    const p = panels[pIdx]!;
    const col = pIdx % 2;
    const row = Math.floor(pIdx / 2);
    const ox = 24 + col * (pw + 18);
    const oy = 68 + row * (ph + 14);
    const labelW = 165;
    const barMaxW = pw - labelW - 72;

    out.push(
      `<rect x="${ox}" y="${oy}" width="${pw}" height="${ph}" rx="6" fill="#F8FAFC" stroke="#E2E8F0"/>`,
      `<text x="${ox + 12}" y="${oy + 22}" font-size="12.5" font-weight="650" fill="#0F172A">${esc(p.title)}</text>`,
    );

    const vals = p.entries.map((e) => ({
      ...e,
      val: allRows.find((r) => r.benchmark === p.benchmark && r.runtime === e.rt && r.lib === e.lib)?.ms ?? 0,
    }));
    const positive = vals.filter((v) => v.val > 0).map((v) => v.val);
    const minLog = Math.log10(Math.min(...positive, 0.002) * 0.5);
    const maxLog = Math.log10(Math.max(...positive, 10) * 1.4);

    for (let i = 0; i < vals.length; i++) {
      const item = vals[i]!;
      const by = oy + 36 + i * 26;
      out.push(`<text x="${ox + 12}" y="${by + 14}" font-size="10.5" fill="#334155">${esc(item.label)}</text>`);
      if (item.val > 0) {
        const frac = Math.max(0.04, Math.min(1, (Math.log10(item.val) - minLog) / (maxLog - minLog)));
        const bw = frac * barMaxW;
        out.push(
          `<rect x="${ox + labelW}" y="${by + 3}" width="${bw.toFixed(1)}" height="14" rx="3" fill="${item.color}"/>`,
          `<text x="${(ox + labelW + bw + 6).toFixed(1)}" y="${by + 14}" font-size="10.5" font-weight="600" fill="#0F172A">${item.val < 1 ? item.val.toFixed(4) : item.val.toFixed(2)} ms</text>`,
        );
      } else {
        out.push(`<text x="${ox + labelW}" y="${by + 14}" font-size="10" fill="#94A3B8">n/a</text>`);
      }
    }
  }

  out.push("</svg>");
  return out.join("\n");
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.includes("--render")) {
    const bunJson = path.join(BENCH_DIR, "formula-bun.json");
    const nodeJson = path.join(BENCH_DIR, "formula-node.json");
    const pyJson = path.join(BENCH_DIR, "formula-cpython.json");
    const all: Array<BenchRow> = [];
    for (const p of [bunJson, nodeJson, pyJson]) {
      if (existsSync(p)) {
        all.push(...(JSON.parse(readFileSync(p, "utf8")) as Array<BenchRow>));
      }
    }
    mkdirSync(BENCH_DIR, { recursive: true });
    mkdirSync(ASSETS_DIR, { recursive: true });
    const csvLines = ["runtime,benchmark,lib,ms"];
    for (const r of all) {
      csvLines.push(`${r.runtime},${r.benchmark},${r.lib},${r.ms.toFixed(4)}`);
    }
    writeFileSync(path.join(BENCH_DIR, "formula.csv"), `${csvLines.join("\n")}\n`);
    writeFileSync(path.join(ASSETS_DIR, "formula-benchmark.svg"), renderSVG(all));
    process.stdout.write(`Wrote formula.csv and assets/formula-benchmark.svg (${all.length} rows)\n`);
    return;
  }

  const runtimeName = typeof Bun !== "undefined" ? "bun" : "node";
  const rows = runSuite(runtimeName);
  const jsonIdx = args.indexOf("--json");
  if (jsonIdx !== -1 && args[jsonIdx + 1]) {
    mkdirSync(path.dirname(args[jsonIdx + 1]!), { recursive: true });
    writeFileSync(args[jsonIdx + 1]!, JSON.stringify(rows, null, 2));
  }
  for (const r of rows) {
    process.stdout.write(`${r.runtime} | ${r.benchmark} | ${r.lib} = ${r.ms.toFixed(4)} ms\n`);
  }
}

main();
