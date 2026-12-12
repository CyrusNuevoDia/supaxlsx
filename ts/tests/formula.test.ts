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
  test("450+ formula conformance parity against HyperFormula", () => {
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
    expect(testRows.length).toBeGreaterThanOrEqual(450);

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
      // Expanded corpus: functions HF 3.1 lacks or diverges from MS Excel
      ["fin_xirr", 0.373363],
      ["fin_xirr_guess", 0.373363],
      ["dt_isoweeknum_next", 1], // HF 3.1 bug: returns 53 for 2024-12-30; ISO 8601 & Excel return 1
      ["stat_rank_desc", 5],
      ["stat_rank_asc", 2],
      ["stat_rank_eq_tie", 3],
      ["stat_rank_avg_tie", 6],
      ["stat_rank_avg_asc", 5.5],
      ["stat_percentile", 4],
      ["stat_percentile_inc", 8.5],
      ["stat_percentile_exc", 9.5],
      ["stat_percentile_exc_err", "#NUM!"],
      ["stat_quartile", 4],
      ["stat_quartile_inc", 8.5],
      ["stat_quartile_exc", 9.5],
      ["stat_quartile_exc_err", "#NUM!"],
      ["stat_percentrank", 0.571],
      ["stat_percentrank_inc", 0.5],
      ["stat_percentrank_exc", 0.5555],
      ["stat_trimmean", 6.333333],
      ["stat_mode", 4],
      ["stat_mode_sngl", 4],
      ["stat_mode_na", "#N/A"],
      ["stat_intercept", -0.59375],
      ["stat_forecast", 16.59375],
      ["stat_forecast_lin", 16.59375],
      ["stat_normsdist", 0.908789],
      ["stat_permut", 336],
      ["stat_permutationa", 9],
      ["stat_kurt", -1.410198],
      ["stat_frequency", "1,5,2,0"],
      ["mat_mdeterm_2x2", 10],
      ["mat_mdeterm_3x3", 1],
      ["mat_minverse_elem", -0.7],
      ["mat_minverse_id2", 2],
      ["mat_minverse_id3_diag", 1],
      ["mat_minverse_id3_off", 0],
      ["math_agg_avg_ign", 25],
      ["math_agg_max_ign", 40],
      ["math_agg_sum_ign", 100],
      ["math_agg_large_ign", 30],
      ["math_agg_small_ign", 20],
      ["math_agg_sum_err", "#DIV/0!"],
      ["eng_gestep_ge", 1],
      ["eng_gestep_lt", 0],
      ["eng_gestep_1arg", 0],
      ["ref_lookup_3arg", 300],
      ["ref_lookup_2arg", 25],
      ["ref_address_sheet_sp", "'Q1 Sales'!$C$2"], // HF omits single quotes on sheet names with spaces
      ["ref_sheets_3d", 2],
      ["ref_areas_1", 1],
      ["ref_areas_multi", 2],
      ["txt_numbervalue_eu", 1234.56],
      ["txt_numbervalue_pct", 0.25],
      ["txt_fixed_commas", "1,234.57"],
      ["txt_fixed_nocommas", "1234.6"],
      ["txt_dollar_pos", "$1,234.57"],
      ["txt_dollar_neg", "($1,234.50)"],
      ["txt_valuetotext_0", "hello"],
      ["txt_valuetotext_1", "\"hello\""],
      ["txt_valuetotext_num", "42"],
      ["txt_arraytotext_0", "1, 2, 3, 4"],
      ["txt_arraytotext_1", "{1,\"a\";TRUE,4}"],
      ["txt_encodeurl", "hello%20world%2Fa%26b%3D1"],
      ["info_isodd_neg", true], // Excel truncates -5.9 -> -5 (odd); HF floors to -6
      ["info_isref_t", true], // HF evaluates arg before ISREF sees it
      ["o365_wraprows_pad", "5|0"],
      ["o365_wraprows_na", 7],
      ["o365_wrapcols_pad", "5|99"],
      ["o365_expand_pad", 0],
      ["o365_expand_na", 7],
      ["o365_percentof", 0.254937],
      ["o365_regextest_t", true],
      ["o365_regextest_cs", false],
      ["o365_regextest_ci", true],
      ["o365_regexextract_m0", "12"],
      ["o365_regexextract_m1", "12,34,56"],
      ["o365_regexextract_m2", "2025:03:10"],
      ["o365_regexextract_na", "#N/A"],
      ["o365_regexreplace_all", "aX bX cX"],
      ["o365_regexreplace_occ", "a1 bX c3"],
      ["o365_regexreplace_neg", "a1 b2 cX"],
      ["o365_regexreplace_ref", "Smith, John"],
      // Full-Excel coverage corpus: functions/syntax HF 3.1 lacks or diverges from MS Excel
      ["fc_betadist", 0.6854705810117458],
      ["fc_binom_dist_range", 0.65625],
      ["fc_negbinomdist", 0.05504866037517786],
      ["fc_hypgeomdist", 0.3632610939112487],
      ["fc_lognormdist", 0.0390835557068005],
      ["fc_prob", 0.8],
      ["fc_mode_mult", "2,3"],
      ["fc_linest", 0.6],
      ["fc_logest", 3],
      ["fc_trend", 5.8],
      ["fc_growth", 486],
      ["fc_forecast_ets", 130],
      ["fc_forecast_ets_confint", true],
      ["fc_forecast_ets_season", 4],
      ["fc_forecast_ets_stat", true],
      ["fc_erf_precise", 0.7079289200957377],
      ["fc_erfc_precise", 0.15729920705028516],
      ["fc_convert_temp", 212],
      ["fc_convert_dist", 1.609344],
      ["fc_convert_bin", 1024],
      ["fc_convert_na", "#N/A"],
      ["fc_disc", 0.05170212765957447],
      ["fc_intrate", 0.05768],
      ["fc_received", 1_014_584.6544071021],
      ["fc_pricedisc", 99.79583333333333],
      ["fc_yielddisc", 0.05282257198685877],
      ["fc_pricemat", 100.24053497942386],
      ["fc_yieldmat", 0.05],
      ["fc_accrint", 16.666666666666668],
      ["fc_accrintm", 20.54794520547945],
      ["fc_vdb", 691.2],
      ["fc_amordegrc", 776],
      ["fc_amorlinc", 360],
      ["fc_coupdaybs", 71],
      ["fc_coupdays", 181],
      ["fc_coupdaysnc", 110],
      ["fc_coupncd", 40_678],
      ["fc_coupnum", 2],
      ["fc_couppcd", 40_497],
      ["fc_price", 91.88910422064498],
      ["fc_yield", 0.08],
      ["fc_duration", 4.361457867016025],
      ["fc_mduration", 4.193709487515409],
      ["fc_oddfprice", 101.20030579853196],
      ["fc_oddfyield", 0.05],
      ["fc_oddlprice", 100.24074074074075],
      ["fc_oddlyield", 0.05],
      ["fc_daverage", 12],
      ["fc_dcount", 2],
      ["fc_dcounta", 2],
      ["fc_dget", 9],
      ["fc_dmax", 18],
      ["fc_dmin", 14],
      ["fc_dproduct", 140],
      ["fc_dstdev", 2.8284271247461903],
      ["fc_dstdevp", 2],
      ["fc_dsum", 24],
      ["fc_dvar", 8],
      ["fc_dvarp", 4],
      ["fc_munit", 3],
      ["fc_randarray", 3],
      ["fc_ecma_ceiling", -4],
      ["fc_lenb", 3],
      ["fc_leftb", "abc"],
      ["fc_rightb", "ef"],
      ["fc_midb", "bcd"],
      ["fc_findb", 3],
      ["fc_searchb", 3],
      ["fc_replaceb", "aXYef"],
      ["fc_asc", "ABC123"],
      ["fc_dbcs", "ＡＢＣ１２３"],
      ["fc_jis", "ＡＢＣ１２３"],
      ["fc_bahttext", "หนึ่งพันสองร้อยสามสิบสี่บาทถ้วน"],
      ["fc_cell_row", 1],
      ["fc_info_recalc", "Automatic"],
      ["fc_filterxml", 20],
      ["fc_trimrange", 3],
      ["fc_groupby", 90],
      ["fc_pivotby", 60],
      ["fc_intersect_sum", 34],
      ["fc_intersect_null", "#NULL!"],
      ["fc_eta_byrow", "2,-5,8"],
      ["fc_eta_map", 45],
      ["fc_eta_reduce", 2],
      ["fc_trimref_trail", 4],
      ["fc_trimref_both", 210],
      // HF 3.1's bessel package returns 0.32992582867 (off by 1.01e-7 from exact J_2(1.9) / MS Excel)
      ["fc_besselj", 0.32992572769238715],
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
  }, { timeout: 60_000 });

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

  test("volatile functions: TODAY, NOW, RAND, RANDBETWEEN", () => {
    const wb = workbook.evaluate([
      {
        name: "Volatile",
        header: false,
        data: [
          [
            { formula: "TODAY()", value: null },
            { formula: "NOW()", value: null },
            { formula: "TODAY()=INT(NOW())", value: null },
            { formula: "RAND()", value: null },
            { formula: "RANDBETWEEN(10, 20)", value: null },
          ],
        ],
      },
    ]);
    const row = (wb.sheets[0]!.rows as Array<Array<unknown>>)[0]!;
    const today = row[0] as number;
    const now = row[1] as number;
    const eqInt = row[2];
    const rand = row[3] as number;
    const randBetween = row[4] as number;

    expect(typeof today).toBe("number");
    expect(Number.isInteger(today)).toBe(true);
    expect(today).toBeGreaterThan(45_000);
    expect(typeof now).toBe("number");
    expect(now).toBeGreaterThanOrEqual(today);
    expect(now).toBeLessThan(today + 1);
    expect(eqInt).toBe(true);
    expect(typeof rand).toBe("number");
    expect(rand).toBeGreaterThanOrEqual(0);
    expect(rand).toBeLessThan(1);
    expect(typeof randBetween).toBe("number");
    expect(Number.isInteger(randBetween)).toBe(true);
    expect(randBetween).toBeGreaterThanOrEqual(10);
    expect(randBetween).toBeLessThanOrEqual(20);
  });

  test("implicit intersection operator @ (vertical, horizontal, and disjoint #VALUE!)", () => {
    const wb = workbook.evaluate([
      {
        name: "Intersect",
        header: false,
        data: [
          [10, null, 100, 200, 300],
          [20, { formula: "@A1:A5", value: null }, null, { formula: "@C1:E1", value: null }, null],
          [30, null, null, null, null],
          [40, { formula: "@A1:A5*2", value: null }, null, null, null],
          [50, null, null, null, null],
          [null, null, null, null, null],
          [null, null, null, null, null],
          [null, { formula: "@A1:A5", value: null }, null, null, null],
        ],
      },
    ]);
    const rows = wb.sheets[0]!.rows as Array<Array<unknown>>;
    expect(rows[1]![1]).toBe(20); // row 2 intersects A1:A5 -> A2
    expect(rows[1]![3]).toBe(200); // col D intersects C1:E1 -> D1
    expect(rows[3]![1]).toBe(80); // row 4 intersects A1:A5 -> A4*2
    expect(normalizeForCompare(rows[7]![1])).toBe("#VALUE!"); // row 8 disjoint from A1:A5
  });

  test("Excel Table structured references in real .xlsx ZIP (xl/tables/table1.xml)", () => {
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) === 1 ? (0xED_B8_83_20 ^ (c >>> 1)) : (c >>> 1);
      }
      crcTable[i] = c >>> 0;
    }
    const crc32 = (data: Uint8Array): number => {
      let c = 0xFF_FF_FF_FF;
      for (const byte of data) {
        c = crcTable[(c ^ byte) & 0xFF]! ^ (c >>> 8);
      }
      return (c ^ 0xFF_FF_FF_FF) >>> 0;
    };
    const buildStoreZip = (entries: Array<[string, string]>): Uint8Array => {
      const enc = new TextEncoder();
      const localParts: Array<Uint8Array> = [];
      const centralParts: Array<Uint8Array> = [];
      let offset = 0;
      for (const [name, content] of entries) {
        const nameBytes = enc.encode(name);
        const dataBytes = enc.encode(content);
        const crc = crc32(dataBytes);

        const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04_03_4B_50, true);
        lv.setUint16(4, 20, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, dataBytes.length, true);
        lv.setUint32(22, dataBytes.length, true);
        lv.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(dataBytes, 30 + nameBytes.length);
        localParts.push(local);

        const central = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02_01_4B_50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, dataBytes.length, true);
        cv.setUint32(24, dataBytes.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(42, offset, true);
        central.set(nameBytes, 46);
        centralParts.push(central);

        offset += local.length;
      }
      const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06_05_4B_50, true);
      ev.setUint16(8, entries.length, true);
      ev.setUint16(10, entries.length, true);
      ev.setUint32(12, centralSize, true);
      ev.setUint32(16, offset, true);

      const total = new Uint8Array(offset + centralSize + 22);
      let pos = 0;
      for (const p of localParts) {
        total.set(p, pos);
        pos += p.length;
      }
      for (const p of centralParts) {
        total.set(p, pos);
        pos += p.length;
      }
      total.set(eocd, pos);
      return total;
    };

    const ct = "application/vnd.openxmlformats-";
    const rt = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const relNs = "http://schemas.openxmlformats.org/package/2006/relationships";
    const ssNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

    const xlsxBytes = buildStoreZip([
      [
        "[Content_Types].xml",
        `<?xml version="1.0"?>`
        + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
        + `<Default Extension="rels" ContentType="${ct}package.relationships+xml"/>`
        + `<Default Extension="xml" ContentType="application/xml"/>`
        + `<Override PartName="/xl/workbook.xml" ContentType="${ct}officedocument.spreadsheetml.sheet.main+xml"/>`
        + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${ct}officedocument.spreadsheetml.worksheet+xml"/>`
        + `<Override PartName="/xl/tables/table1.xml" ContentType="${ct}officedocument.spreadsheetml.table+xml"/>`
        + `</Types>`,
      ],
      [
        "_rels/.rels",
        `<?xml version="1.0"?><Relationships xmlns="${relNs}">`
        + `<Relationship Id="rId1" Type="${rt}/officeDocument" Target="xl/workbook.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/_rels/workbook.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${relNs}">`
        + `<Relationship Id="rId1" Type="${rt}/worksheet" Target="worksheets/sheet1.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/workbook.xml",
        `<?xml version="1.0"?><workbook xmlns="${ssNs}" xmlns:r="${rt}">`
        + `<sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets>`
        + `</workbook>`,
      ],
      [
        "xl/worksheets/_rels/sheet1.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${relNs}">`
        + `<Relationship Id="rId1" Type="${rt}/table" Target="../tables/table1.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/tables/table1.xml",
        `<?xml version="1.0"?><table xmlns="${ssNs}" id="1" name="Table1" displayName="Table1" ref="A1:D5" headerRowCount="1" totalsRowCount="1">`
        + `<tableColumns count="4">`
        + `<tableColumn id="1" name="Item"/>`
        + `<tableColumn id="2" name="Qty"/>`
        + `<tableColumn id="3" name="Price"/>`
        + `<tableColumn id="4" name="Total"/>`
        + `</tableColumns></table>`,
      ],
      [
        "xl/worksheets/sheet1.xml",
        `<?xml version="1.0"?><worksheet xmlns="${ssNs}" xmlns:r="${rt}">`
        + `<sheetData>`
        + `<row r="1">`
        + `<c r="A1" t="inlineStr"><is><t>Item</t></is></c>`
        + `<c r="B1" t="inlineStr"><is><t>Qty</t></is></c>`
        + `<c r="C1" t="inlineStr"><is><t>Price</t></is></c>`
        + `<c r="D1" t="inlineStr"><is><t>Total</t></is></c>`
        + `<c r="F1"><f>SUM(Table1[[#Data],[Total]])</f></c>`
        + `</row>`
        + `<row r="2">`
        + `<c r="A2" t="inlineStr"><is><t>Apple</t></is></c>`
        + `<c r="B2"><v>3</v></c>`
        + `<c r="C2"><v>1.5</v></c>`
        + `<c r="D2"><f>[@Qty]*[@Price]</f></c>`
        + `<c r="F2"><f>Table1[[#Totals],[Total]]</f></c>`
        + `</row>`
        + `<row r="3">`
        + `<c r="A3" t="inlineStr"><is><t>Banana</t></is></c>`
        + `<c r="B3"><v>4</v></c>`
        + `<c r="C3"><v>2</v></c>`
        + `<c r="D3"><f>[@Qty]*[@Price]</f></c>`
        + `<c r="E3"><f>Table1[[#This Row],[Qty]]</f></c>`
        + `<c r="F3"><f>Table1[[#Headers],[Item]]</f></c>`
        + `</row>`
        + `<row r="4">`
        + `<c r="A4" t="inlineStr"><is><t>Cherry</t></is></c>`
        + `<c r="B4"><v>2</v></c>`
        + `<c r="C4"><v>5</v></c>`
        + `<c r="D4"><f>[@Qty]*[@Price]</f></c>`
        + `<c r="F4"><f>SUM(Table1[[Qty]:[Price]])</f></c>`
        + `</row>`
        + `<row r="5">`
        + `<c r="A5" t="inlineStr"><is><t>Total</t></is></c>`
        + `<c r="D5"><f>SUM(Table1[Total])</f></c>`
        + `<c r="F5"><f>INDEX(Table1[Item], 2)</f></c>`
        + `</row>`
        + `</sheetData>`
        + `<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
        + `</worksheet>`,
      ],
    ]);

    const engine = createFormulaEngine(xlsxBytes);
    expect(engine.getCell("Sales", 1, 3)).toBeCloseTo(4.5, 8); // D2: [@Qty]*[@Price]
    expect(engine.getCell("Sales", 2, 3)).toBeCloseTo(8, 8); // D3
    expect(engine.getCell("Sales", 3, 3)).toBeCloseTo(10, 8); // D4
    expect(engine.getCell("Sales", 4, 3)).toBeCloseTo(22.5, 8); // D5: SUM(Table1[Total])
    expect(engine.getCell("Sales", 0, 5)).toBeCloseTo(22.5, 8); // F1: SUM(Table1[[#Data],[Total]])
    expect(engine.getCell("Sales", 1, 5)).toBeCloseTo(22.5, 8); // F2: Table1[[#Totals],[Total]]
    expect(engine.getCell("Sales", 2, 5)).toBe("Item"); // F3: Table1[[#Headers],[Item]]
    expect(engine.getCell("Sales", 3, 5)).toBeCloseTo(17.5, 8); // F4: SUM(Table1[[Qty]:[Price]])
    expect(engine.getCell("Sales", 4, 5)).toBe("Banana"); // F5: INDEX(Table1[Item], 2)
    expect(engine.getCell("Sales", 2, 4)).toBe(4); // E3: Table1[[#This Row],[Qty]]

    // Also verify parse(..., { evaluate: true }) evaluates structured references cleanly
    const parsed = parse(xlsxBytes, { sheet: "Sales", evaluate: true, header: false }) as Array<Array<unknown>>;
    expect(parsed[1]![3]).toBeCloseTo(4.5, 8);
    expect(parsed[4]![3]).toBeCloseTo(22.5, 8);
    expect(parsed[4]![5]).toBe("Banana");
  });
});
