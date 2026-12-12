import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import { HyperFormula } from "hyperformula";
import XLSX from "xlsx";
import type { EncodeCell, EncodeSheetInput } from "../src/sync";
import {
  createFormulaEngine,
  parse,
  workbook,
} from "../src/sync";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CORPUS_PATH = path.join(REPO_ROOT, "datasets", "formula-corpus.json");

interface CorpusJSON {
  sheets: Record<string, Array<Array<string | number | boolean | null>>>;
}

function normalizeForCompare(v: unknown): unknown {
  if (v === null || v === undefined) {return null;}
  if (typeof v === "object" && v !== null && "value" in v && typeof v.value === "string") {
    if ("type" in v && v.type === "error") {return v.value;}
    if (v.value.startsWith("#")) {return v.value;}
  }
  return v;
}

describe("Goal 2: Native Formula Evaluation Engine", () => {
  test("200+ formula conformance parity against HyperFormula", () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as CorpusJSON;

    // 1. Evaluate with supaxlsx (converting leading "=" cells to { formula, value: null })
    const supaSheets = Object.entries(corpus.sheets).map(([name, rows]) => ({
      name,
      header: false as const,
      data: rows.map((row) =>
        row.map((cell) =>
          typeof cell === "string" && cell.startsWith("=")
            ? { formula: cell.slice(1), value: null }
            : cell,
        ),
      ),
    }));
    const supaWb = workbook.evaluate(supaSheets);

    // 2. Build HyperFormula instance on the same sheets (translate bare TRUE/FALSE keywords to TRUE()/FALSE() for HF parser)
    const hfSheets: Record<string, Array<Array<string | number | boolean | null>>> = {};
    for (const [name, rows] of Object.entries(corpus.sheets)) {
      hfSheets[name] = rows.map((row) =>
        row.map((cell) => {
          if (typeof cell === "string" && cell.startsWith("=")) {
            return cell.replaceAll(/\bTRUE\b(?!\()/g, "TRUE()").replaceAll(/\bFALSE\b(?!\()/g, "FALSE()");
          }
          return cell ?? null;
        }),
      );
    }
    const hf = HyperFormula.buildFromSheets(hfSheets, {
      licenseKey: "gpl-v3",
      dateFormats: ["YYYY-MM-DD", "MM/DD/YYYY", "DD/MM/YYYY"],
    });
    const hfTestsSheet = hf.getSheetId("Tests")!;

    const testRows = supaWb.sheets.find((s) => s.name === "Tests")!.rows as Array<Array<unknown>>;
    expect(testRows.length).toBeGreaterThanOrEqual(260);

    // Formulas testing Excel syntax/functions where HF 3.1 lacks support or diverges from MS Excel
    const excelExpected = new Map<string, unknown>([
      ["str_escape", "he said \"hi\""],
      ["math_avgifs", 8.75],
      ["math_sumprod_bool", 13.5],
      ["math_int", -4],
      ["math_mod", 2],
      ["lookup_x", "B"],
      ["lookup_x_missing", "fallback"],
      ["lookup_x_rev", "zeta"],
      ["lookup_xmatch", 5],
      ["lookup_indirect", 25],
      ["txt_concat", "Hi alpha"],
      ["txt_join", "a-b-c"],
      ["txt_join_keep_empty", "a,,b"],
      ["txt_value", 1235.5],
      ["txt_value_pct", 0.25],
      ["txt_text_num", "1,234.50"],
      ["txt_text_pct", "12.5%"],
      ["txt_t_n", "|1"],
      ["dt_datedif", 63],
      ["dt_datedif_d", 9],
      ["info_checks", "TRUETRUETRUETRUETRUETRUETRUETRUE"],
      ["info_type_num", 1],
      ["info_type_err", 22],
      ["info_type_bool", 4],
      ["info_err_na", 7],
      ["fin_irr", 0.163406],
      ["sheet_3d_sum_text", 0],
      ["sheet_3d_sum_num", 50],
      ["nested_combo3", "foo|lon"],
      ["o365_let_basic", 40],
      ["o365_let_shadow", 26],
      ["o365_lambda_direct", 25],
      ["o365_lambda_let", 81],
      ["o365_lambda_curry", 31],
      ["o365_lambda_omitted", 40],
      ["o365_lambda_not_omitted", 11],
      ["o365_lambda_uninvoked", "#CALC!"],
      ["o365_map_single", 30],
      ["o365_map_two", "11,22,33"],
      ["o365_reduce_init", 110],
      ["o365_reduce_prod", 1875],
      ["o365_scan", "1-3-6-10"],
      ["o365_byrow", "3|7|11"],
      ["o365_bycol", "5|6"],
      ["o365_makearray", 23],
      ["o365_sequence_sum", 222],
      ["o365_sequence_idx", 45],
      ["o365_sequence_err", "#CALC!"],
      ["o365_filter_rows", "alpha,gamma,zeta"],
      ["o365_filter_num", 125.75],
      ["o365_filter_empty_fb", "none"],
      ["o365_filter_empty_err", "#CALC!"],
      ["o365_sort_asc", "gamma,delta,zeta,alpha,beta,epsilon"],
      ["o365_sort_desc", 100.25],
      ["o365_sort_bycol", "10,20,30"],
      ["o365_sortby", "alpha,zeta,gamma,epsilon,beta,delta"],
      ["o365_unique", "A,B,C"],
      ["o365_unique_once", "C"],
      ["o365_unique_bycol", "a,b,c"],
      ["o365_take_head", 6],
      ["o365_take_tail", 9],
      ["o365_take_2d", 22],
      ["o365_drop_head", 12],
      ["o365_drop_tail", 3],
      ["o365_drop_all_err", "#CALC!"],
      ["o365_hstack", 20],
      ["o365_hstack_err", 7],
      ["o365_vstack", "1|2|3|4"],
      ["o365_vstack_pad", 7],
      ["o365_choosecols_neg", 272_766.25],
      ["o365_chooserows_neg", "zeta,alpha"],
      ["o365_tocol_ignore", "TRUE,FALSE,TRUE,TRUE,FALSE"],
      ["o365_tocol_bycol", "1,3,2,4"],
      ["o365_torow_err", 8],
      ["o365_textsplit_1d", "a|b|c"],
      ["o365_textsplit_multi", "k1/v1/k2/v2"],
      ["o365_textsplit_ci", "two"],
      ["o365_textbefore", "a-b"],
      ["o365_textbefore_neg", "a-b-c"],
      ["o365_textbefore_ci", "Foo"],
      ["o365_textafter", "c-d"],
      ["o365_textafter_neg", "c-d"],
      ["o365_textafter_end", "single"],
      ["o365_textafter_missing", "miss"],
      ["o365_xlookup_multi", "-4,A,45422"],
      ["o365_unary_arr", -6],
      ["o365_percent_arr", 0.6],
      ["o365_err_type_calc", 14],
      ["o365_err_type_spill", 9],
    ]);

    for (let r = 1; r < testRows.length; r++) {
      const id = String(testRows[r]![0]);
      const actual = normalizeForCompare(testRows[r]![1]);
      if (excelExpected.has(id)) {
        const exp = excelExpected.get(id);
        if (typeof actual === "number" && typeof exp === "number") {
          expect(actual).toBeCloseTo(exp, 8);
        } else {
          expect(actual).toBe(exp);
        }
        continue;
      }

      const hfVal = hf.getCellValue({ sheet: hfTestsSheet, row: r, col: 1 });
      const expected = normalizeForCompare(
        typeof hfVal === "object" && hfVal !== null && "type" in hfVal
          ? { type: "error", value: (hfVal as { value: string }).value }
          : hfVal,
      );

      if (typeof actual === "number" && typeof expected === "number") {
        const diff = Math.abs(actual - expected);
        const tol = Math.max(1e-7, Math.abs(expected) * 1e-8);
        if (diff > tol) {
          throw new Error(`Mismatch on ${id}: supaxlsx=${actual}, hyperformula=${expected}`);
        }
      } else if (actual !== expected) {
        throw new Error(`Mismatch on ${id}: supaxlsx=${String(actual)}, hyperformula=${String(expected)}`);
      }
    }
  });

  test("XLSX cached <v> write-back, <definedNames>, indirect, 1904 epoch, and incremental setCell", async () => {
    // Write raw workbook with uncached formulas (null values) + formulas across sheets
    const rawBuf = workbook.bytes([
      {
        name: "Inputs",
        header: false,
        data: [
          ["Price", "Qty"],
          [12.5, 4],
          [8.0, 10],
        ],
      },
      {
        name: "Q1 Summary",
        header: false,
        data: [
          ["Metric", "Value"],
          ["Line1", { formula: "Inputs!A2*Inputs!B2", value: null }],
          ["Line2", { formula: "Inputs!A3*Inputs!B3", value: null }],
          ["Total", { formula: "SUM(B2:B3)", value: null }],
          ["Label", { formula: "INDIRECT(\"Inputs!A2\")&\"x\"", value: null }],
        ],
      },
    ]);

    // 1. `evaluate: true` on parse & bytes writes recalculated <v> back into valid OOXML
    const evaluatedBuf = workbook.bytes([
      {
        name: "Inputs",
        header: false,
        data: [
          ["Price", "Qty"],
          [12.5, 4],
          [8.0, 10],
        ],
      },
      {
        name: "Q1 Summary",
        header: false,
        data: [
          ["Metric", "Value"],
          ["Line1", { formula: "Inputs!A2*Inputs!B2", value: null }],
          ["Line2", { formula: "Inputs!A3*Inputs!B3", value: null }],
          ["Total", { formula: "SUM(B2:B3)", value: null }],
          ["IndirectPrice", { formula: "INDIRECT(\"Inputs!A2\")", value: null }],
        ],
      },
    ], { evaluate: true });

    const dir = mkdtempSync(path.join(os.tmpdir(), "supaxlsx-eval-"));
    try {
      const p = path.join(dir, "evaluated.xlsx");
      writeFileSync(p, evaluatedBuf);
      const z = Bun.spawnSync(["zip", "-T", p]);
      expect(z.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Cross-oracle check in SheetJS & ExcelJS
    const sWb = XLSX.read(evaluatedBuf, { type: "buffer" });
    const sSummary = XLSX.utils.sheet_to_json<Record<string, unknown>>(sWb.Sheets["Q1 Summary"]!);
    expect(sSummary).toEqual([
      { Metric: "Line1", Value: 50 },
      { Metric: "Line2", Value: 80 },
      { Metric: "Total", Value: 130 },
      { Metric: "IndirectPrice", Value: 12.5 },
    ]);

    const eWb = new ExcelJS.Workbook();
    await eWb.xlsx.load(new Uint8Array(evaluatedBuf).buffer);
    expect(eWb.getWorksheet("Q1 Summary")!.getCell("B4").value).toEqual({
      formula: "SUM(B2:B3)",
      result: 130,
    });

    // Incremental recalculation + workbook.parse({ evaluate: true })
    const parsedEval = workbook.parse(rawBuf, { evaluate: true });
    expect(parsedEval.sheets[1]!.rows).toEqual([
      { Metric: "Line1", Value: 50 },
      { Metric: "Line2", Value: 80 },
      { Metric: "Total", Value: 130 },
      { Metric: "Label", Value: "12.5x" },
    ]);
    expect(parse(rawBuf, { sheet: "Q1 Summary", evaluate: true })).toEqual([
      { Metric: "Line1", Value: 50 },
      { Metric: "Line2", Value: 80 },
      { Metric: "Total", Value: 130 },
      { Metric: "Label", Value: "12.5x" },
    ]);

    const engine = createFormulaEngine(rawBuf);
    expect(engine.getCell("Q1 Summary", 3, 1)).toBe(130);
    engine.setCell("Inputs", 1, 1, 10); // Qty 4 -> 10 => Line1=125, Total=205
    expect(engine.getCell("Q1 Summary", 1, 1)).toBe(125);
    expect(engine.getCell("Q1 Summary", 3, 1)).toBe(205);
  });

  test("red-team safety: circular references, deep nesting, full-sheet SUM(A:XFD), syntax garbage", () => {
    const cycWb = workbook.evaluate([
      {
        name: "Safety",
        header: false,
        data: [
          [{ formula: "B1+1", value: null }, { formula: "C1+1", value: null }, { formula: "A1+1", value: null }],
          [{ formula: "A2", value: null }, { formula: "1/0", value: null }, { formula: "NO_SUCH_FN(1)", value: null }],
          [{ formula: "SUM(1:1)", value: null }, { formula: "BAD_SYNTAX(((", value: null }, { formula: `${"(".repeat(260)}1${")".repeat(260)}`, value: null }],
          [{ formula: "SUM(A100:XFD1000000)", value: null }, 10, 20],
        ],
      },
    ]);
    const rows = cycWb.sheets[0]!.rows as Array<Array<unknown>>;
    expect(normalizeForCompare(rows[0]![0])).toBe("#REF!");
    expect(normalizeForCompare(rows[0]![1])).toBe("#REF!");
    expect(normalizeForCompare(rows[0]![2])).toBe("#REF!");
    expect(normalizeForCompare(rows[1]![0])).toBe("#REF!");
    expect(normalizeForCompare(rows[1]![1])).toBe("#DIV/0!");
    expect(normalizeForCompare(rows[1]![2])).toBe("#NAME?");
    expect(normalizeForCompare(rows[2]![1])).toBe("#VALUE!");
    expect(normalizeForCompare(rows[2]![2])).toBe("#VALUE!"); // >128 nesting rejected cleanly

    const t0 = performance.now();
    const sparseFull = workbook.evaluate([
      {
        name: "Sparse",
        header: false,
        data: [
          [5, 10],
          [15, 20],
        ],
      },
      {
        name: "Summary",
        header: false,
        data: [[{ formula: "SUM(Sparse!A:XFD)", value: null }]],
      },
    ]);
    const elapsed = performance.now() - t0;
    const sRows = sparseFull.sheets[1]!.rows as Array<Array<unknown>>;
    expect(sRows[0]![0]).toBe(50);
    expect(elapsed).toBeLessThan(process.env.CI ? 100 : 10);
  });

  test("50,000-formula multi-sheet DAG evaluates < 200 ms and >= 3x faster than HyperFormula", () => {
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
    const nOrders = 10_000; // 5 formulas/row = 50,000 formulas!
    for (let i = 0; i < nOrders; i++) {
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

    const sheetsInput: Array<EncodeSheetInput> = [
      { name: "Catalog", header: false, data: skuRows },
      { name: "Orders", header: false, data: orderRows },
    ];
    const tSupa0 = performance.now();
    const engine = createFormulaEngine(sheetsInput);
    const supaMs = performance.now() - tSupa0;

    const tEdit0 = performance.now();
    engine.setCell("Orders", 1, 1, 50);
    const editMs = performance.now() - tEdit0;

    const tHf0 = performance.now();
    const hf = HyperFormula.buildFromSheets(
      { Catalog: hfSkuRows, Orders: hfOrderRows },
      { licenseKey: "gpl-v3" },
    );
    const hfMs = performance.now() - tHf0;

    // Spot check total matches HyperFormula on modified & unmodified rows
    expect(engine.getCell("Orders", 2, 6)).toBeCloseTo(Number(hf.getCellValue({ sheet: 1, row: 2, col: 6 })), 6);
    expect(supaMs).toBeLessThan(process.env.CI ? 500 : 120);
    expect(editMs).toBeLessThan(process.env.CI ? 10 : 1);
    expect(hfMs / supaMs).toBeGreaterThanOrEqual(process.env.CI ? 10 : 50);
  }, { timeout: 20_000 });

  test("Excel 365 dynamic array spilling, #SPILL! unblocking, # ref, and dependency inspection", () => {
    const engine = createFormulaEngine([
      {
        name: "Grid",
        header: false,
        data: [
          ["Limit", "Spill", "SumSpill", "Downstream"],
          [20, { formula: "FILTER(Vals!A1:A4,Vals!A1:A4>=A2)", value: null }, { formula: "SUM(B2#)", value: null }, { formula: "B3*2", value: null }],
          [null, null, null, null],
          [null, null, null, null],
          [null, { formula: "SEQUENCE(3,2,1,1)", value: null }, null, null],
          [null, "BLOCKER", null, null],
        ],
      },
      {
        name: "Vals",
        header: false,
        data: [[10], [20], [30], [40]],
      },
    ]);

    // FILTER spilled vertically across B2:B4 -> [20, 30, 40]
    expect(engine.getCell("Grid", 1, 1)).toBe(20);
    expect(engine.getCell("Grid", 2, 1)).toBe(30);
    expect(engine.getCell("Grid", 3, 1)).toBe(40);
    expect(engine.getCell("Grid", 1, 2)).toBe(90); // SUM(B2#)
    expect(engine.getCell("Grid", 1, 3)).toBe(60); // B3*2 from spilled cell!
    expect(engine.getSpillRange("Grid", 1, 1)).toEqual({ sheet: 0, r0: 1, c0: 1, r1: 3, c1: 1 });
    expect(engine.getSpillRange("Grid", 3, 1)).toEqual({ sheet: 0, r0: 1, c0: 1, r1: 3, c1: 1 });

    // Blocked spill at B5 (BLOCKER in B6) -> #SPILL!; clearing B6 auto-unblocks and spills!
    expect(normalizeForCompare(engine.getCell("Grid", 4, 1))).toBe("#SPILL!");
    engine.setCell("Grid", 5, 1, null);
    expect(engine.getCell("Grid", 4, 1)).toBe(1);
    expect(engine.getCell("Grid", 4, 2)).toBe(2);
    expect(engine.getCell("Grid", 6, 2)).toBe(6);
    expect(engine.getSpillRange("Grid", 4, 1)).toEqual({ sheet: 0, r0: 4, c0: 1, r1: 6, c1: 2 });

    // Dependency graph inspection (precedents + dependents)
    const precs = engine.getPrecedents("Grid", 1, 1);
    expect(precs.length).toBeGreaterThanOrEqual(5); // Vals!A1:A4 + Grid!A2
    expect(precs.some((c) => c.sheetName === "Grid" && c.row === 1 && c.col === 0)).toBe(true);
    const deps = engine.getDependents("Grid", 1, 0);
    expect(deps).toEqual([{ sheet: 0, sheetName: "Grid", row: 1, col: 1 }]);
  });
});
