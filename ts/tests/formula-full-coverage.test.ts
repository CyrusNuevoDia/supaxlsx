import { describe, expect, test } from "bun:test";
import { HyperFormula } from "hyperformula";
import type { EncodeCell } from "../src/sync";
import { workbook } from "../src/sync";

function norm(v: unknown): unknown {
  if (v === null || v === undefined) {
    return null;
  }
  if (typeof v === "object" && "value" in v && typeof v.value === "string") {
    if ("type" in v && v.type === "error") {
      return v.value;
    }
    if (v.value.startsWith("#")) {
      return v.value;
    }
  }
  return v;
}

function evalGrid(data: Array<Array<EncodeCell>>): Array<Array<unknown>> {
  const wb = workbook.evaluate([{ name: "S", header: false, data }]);
  const sheetRows = wb.sheets[0]!.rows as Array<Array<unknown>>;
  return sheetRows.map((row) => row.map((cell) => norm(cell)));
}

function evalSingle(formula: string, dataRows: Array<Array<EncodeCell>> = []): unknown {
  const rows: Array<Array<EncodeCell>> = [
    [{ formula, value: null }],
    ...dataRows,
  ];
  return evalGrid(rows)[0]![0];
}

function expectClose(actual: unknown, expected: number, relTol = 1e-7, absTol = 1e-7): void {
  expect(typeof actual).toBe("number");
  const num = actual as number;
  const tol = Math.max(absTol, Math.abs(expected) * relTol);
  if (Math.abs(num - expected) > tol) {
    throw new Error(`Expected ${num} to be within ${tol} of ${expected} (diff=${Math.abs(num - expected)})`);
  }
}

function parseComplex(raw: string): [number, number] | null {
  const s = raw.trim();
  if (s === "i" || s === "j" || s === "+i" || s === "+j") {
    return [0, 1];
  }
  if (s === "-i" || s === "-j") {
    return [0, -1];
  }
  const pureImag = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[ij]$/.exec(s);
  if (pureImag) {
    return [0, Number(pureImag[1])];
  }
  const pureReal = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(s);
  if (pureReal) {
    return [Number(pureReal[1]), 0];
  }
  const both = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([+-](?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)?)[ij]$/.exec(s);
  if (both) {
    const re = Number(both[1]);
    const imPart = both[2]!;
    const im = imPart === "+" ? 1 : imPart === "-" ? -1 : Number(imPart);
    return [re, im];
  }
  return null;
}

interface HFCompareCase {
  id: string;
  formula: string;
  complex?: boolean;
  relTol?: number;
}

function toHFFormula(formula: string): string {
  return `=${formula
    .replaceAll(/\bTRUE\b(?!\()/g, "TRUE()")
    .replaceAll(/\bFALSE\b(?!\()/g, "FALSE()")}`;
}

function compareWithHyperFormula(
  cases: Array<HFCompareCase>,
  dataRows: Array<Array<string | number | boolean | null>> = [],
): void {
  const supaData: Array<Array<EncodeCell>> = [
    ...dataRows,
    ...cases.map((c): Array<EncodeCell> => [c.id, { formula: c.formula, value: null }]),
  ];
  const hfData: Array<Array<string | number | boolean | null>> = [
    ...dataRows,
    ...cases.map((c): Array<string | number | boolean | null> => [c.id, toHFFormula(c.formula)]),
  ];

  const supaRows = evalGrid(supaData);
  const hf = HyperFormula.buildFromSheets(
    { S: hfData },
    { licenseKey: "gpl-v3", dateFormats: ["YYYY-MM-DD", "MM/DD/YYYY", "DD/MM/YYYY"] },
  );

  const offset = dataRows.length;
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!;
    const actual = supaRows[offset + i]![1];
    const hfRaw = hf.getCellValue({ sheet: 0, row: offset + i, col: 1 });
    const expected = norm(
      typeof hfRaw === "object" && hfRaw !== null && "type" in hfRaw
        ? { type: "error", value: (hfRaw as { value: string }).value }
        : hfRaw,
    );

    if (c.complex && typeof actual === "string" && typeof expected === "string") {
      const a = parseComplex(actual);
      const e = parseComplex(expected);
      if (!a || !e) {
        throw new Error(`Complex parse mismatch on ${c.id}: supaxlsx=${actual}, hyperformula=${expected}`);
      }
      const tolRe = Math.max(1e-7, Math.abs(e[0]) * (c.relTol ?? 1e-7));
      const tolIm = Math.max(1e-7, Math.abs(e[1]) * (c.relTol ?? 1e-7));
      if (Math.abs(a[0] - e[0]) > tolRe || Math.abs(a[1] - e[1]) > tolIm) {
        throw new Error(`Complex mismatch on ${c.id}: supaxlsx=${actual}, hyperformula=${expected}`);
      }
      continue;
    }

    if (typeof actual === "number" && typeof expected === "number") {
      const relTol = c.relTol ?? 1e-7;
      const tol = Math.max(1e-7, Math.abs(expected) * relTol);
      if (Math.abs(actual - expected) > tol) {
        throw new Error(`Mismatch on ${c.id} (${c.formula}): supaxlsx=${actual}, hyperformula=${expected}`);
      }
    } else if (actual !== expected) {
      throw new Error(`Mismatch on ${c.id} (${c.formula}): supaxlsx=${String(actual)}, hyperformula=${String(expected)}`);
    }
  }
}

// ===========================================================================
// DOMAIN A: Distributions, Hypothesis Tests, Regression & ETS (75 functions)
// ===========================================================================
describe("Domain A: Distributions, Hypothesis Tests, Regression & ETS", () => {
  test("Gamma & Beta families vs HyperFormula + legacy BETADIST oracle", () => {
    compareWithHyperFormula([
      { id: "gamma_5", formula: "GAMMA(5)" },
      { id: "gamma_half", formula: "GAMMA(0.5)" },
      { id: "gamma_neg_frac", formula: "GAMMA(-2.5)" },
      { id: "gammaln_4", formula: "GAMMALN(4)" },
      { id: "gammaln_precise", formula: "GAMMALN.PRECISE(4.5)" },
      { id: "gamma_dist_cdf", formula: "GAMMA.DIST(10, 9, 2, TRUE)" },
      { id: "gamma_dist_pdf", formula: "GAMMA.DIST(10, 9, 2, FALSE)" },
      { id: "gammadist_cdf", formula: "GAMMADIST(10, 9, 2, TRUE)" },
      { id: "gammadist_pdf", formula: "GAMMADIST(10, 9, 2, FALSE)" },
      { id: "gamma_inv", formula: "GAMMA.INV(0.068094, 9, 2)" },
      { id: "gammainv", formula: "GAMMAINV(0.068094, 9, 2)" },
      { id: "beta_dist_cdf", formula: "BETA.DIST(2, 8, 10, TRUE, 1, 3)" },
      { id: "beta_dist_std", formula: "BETA.DIST(0.4, 2, 5, TRUE)" },
      { id: "beta_inv", formula: "BETA.INV(0.685470581, 8, 10, 1, 3)" },
      { id: "betainv", formula: "BETAINV(0.685470581, 8, 10, 1, 3)" },
    ]);

    // Legacy BETADIST(x, alpha, beta, [A], [B]) always computes CDF (HF 3.1 incorrectly aliases to BETA.DIST)
    // Also BETA.DIST PDF on [A, B] divides by (B - A) in MS Excel (HF 3.1 omits the 1/(B-A) factor)
    const rows = evalGrid([
      [
        { formula: "BETADIST(2, 8, 10, 1, 3)", value: null },
        { formula: "BETA.DIST(2, 8, 10, TRUE, 1, 3)", value: null },
        { formula: "BETADIST(0.4, 2, 5)", value: null },
        { formula: "GAMMA(0)", value: null },
        { formula: "GAMMA(-3)", value: null },
        { formula: "GAMMALN(0)", value: null },
        { formula: "GAMMA.INV(1, 9, 2)", value: null },
        { formula: "BETA.DIST(4, 8, 10, TRUE, 1, 3)", value: null },
        { formula: "BETA.DIST(2, 8, 10, FALSE, 1, 3)", value: null },
      ],
    ]);
    expectClose(rows[0]![0], rows[0]![1] as number, 1e-9);
    expectClose(rows[0]![0], 0.6854705810117458, 1e-7);
    expectClose(rows[0]![2], 0.76672, 1e-7);
    expect(rows[0]![3]).toBe("#NUM!");
    expect(rows[0]![4]).toBe("#NUM!");
    expectClose(rows[0]![8], 1.4837646484375, 1e-9);
    expect(rows[0]![5]).toBe("#NUM!");
    expect(rows[0]![6]).toBe("#NUM!");
    expect(rows[0]![7]).toBe("#NUM!");
  });

  test("Chi-square, Student's t, and F families vs HyperFormula", () => {
    const data: Array<Array<number>> = [
      [58, 35, 45.35, 47.65],
      [11, 25, 17.56, 18.44],
      [3, 4, 5, 8],
      [6, 19, 3, 2],
    ];
    compareWithHyperFormula(
      [
        { id: "chisq_dist_cdf", formula: "CHISQ.DIST(0.5, 1, TRUE)" },
        { id: "chisq_dist_pdf", formula: "CHISQ.DIST(0.5, 1, FALSE)" },
        { id: "chisq_dist_rt", formula: "CHISQ.DIST.RT(18.307, 10)" },
        { id: "chidist", formula: "CHIDIST(18.307, 10)" },
        { id: "chisq_inv", formula: "CHISQ.INV(0.93, 1)" },
        { id: "chisq_inv_rt", formula: "CHISQ.INV.RT(0.05, 10)" },
        { id: "chiinv", formula: "CHIINV(0.05, 10)" },
        { id: "chisq_test", formula: "CHISQ.TEST(A1:B2, C1:D2)" },
        { id: "chitest", formula: "CHITEST(A1:B2, C1:D2)" },
        { id: "t_dist_cdf", formula: "T.DIST(60, 1, TRUE)" },
        { id: "t_dist_pdf", formula: "T.DIST(60, 1, FALSE)" },
        { id: "t_dist_2t", formula: "T.DIST.2T(1.959999998, 60)" },
        { id: "t_dist_rt", formula: "T.DIST.RT(1.959999998, 60)" },
        { id: "tdist_2", formula: "TDIST(1.959999998, 60, 2)" },
        { id: "tdist_1", formula: "TDIST(1.959999998, 60, 1)" },
        { id: "t_inv", formula: "T.INV(0.75, 2)" },
        { id: "t_inv_2t", formula: "T.INV.2T(0.05464493, 60)" },
        { id: "tinv", formula: "TINV(0.05464493, 60)" },
        { id: "t_test_paired", formula: "T.TEST(A3:D3, A4:D4, 2, 1)" },
        { id: "t_test_homo", formula: "T.TEST(A3:D3, A4:D4, 2, 2)" },
        { id: "t_test_hetero", formula: "T.TEST(A3:D3, A4:D4, 1, 3)" },
        { id: "ttest_homo", formula: "TTEST(A3:D3, A4:D4, 2, 2)" },
        { id: "f_dist_cdf", formula: "F.DIST(15.20686486, 6, 4, TRUE)" },
        { id: "f_dist_pdf", formula: "F.DIST(15.20686486, 6, 4, FALSE)" },
        { id: "f_dist_rt", formula: "F.DIST.RT(15.20686486, 6, 4)" },
        { id: "fdist", formula: "FDIST(15.20686486, 6, 4)" },
        { id: "f_inv", formula: "F.INV(0.01, 6, 4)" },
        { id: "f_inv_rt", formula: "F.INV.RT(0.01, 6, 4)" },
        { id: "finv", formula: "FINV(0.01, 6, 4)" },
        { id: "f_test", formula: "F.TEST(A3:D3, A4:D4)" },
        { id: "ftest", formula: "FTEST(A3:D3, A4:D4)" },
      ],
      data,
    );

    expect(evalSingle("CHISQ.DIST(-1, 5, TRUE)")).toBe("#NUM!");
    expect(evalSingle("T.DIST.2T(-1, 10)")).toBe("#NUM!");
    expect(evalSingle("F.DIST(-0.5, 6, 4, TRUE)")).toBe("#NUM!");
    expect(evalSingle("T.INV(0, 10)")).toBe("#NUM!");
    expect(evalSingle("F.INV(1, 6, 4)")).toBe("#NUM!");
  });

  test("Discrete distributions vs HyperFormula + BINOM.DIST.RANGE & legacy 3/4-arg variants", () => {
    compareWithHyperFormula([
      { id: "binom_dist_pmf", formula: "BINOM.DIST(6, 10, 0.5, FALSE)" },
      { id: "binom_dist_cdf", formula: "BINOM.DIST(6, 10, 0.5, TRUE)" },
      { id: "binomdist_pmf", formula: "BINOMDIST(6, 10, 0.5, FALSE)" },
      { id: "binom_inv", formula: "BINOM.INV(6, 0.5, 0.75)" },
      { id: "critbinom", formula: "CRITBINOM(6, 0.5, 0.75)" },
      { id: "negbinom_dist_pmf", formula: "NEGBINOM.DIST(10, 5, 0.25, FALSE)" },
      { id: "negbinom_dist_cdf", formula: "NEGBINOM.DIST(10, 5, 0.25, TRUE)" },
      { id: "hypgeom_dist_pmf", formula: "HYPGEOM.DIST(1, 4, 8, 20, FALSE)" },
      { id: "hypgeom_dist_cdf", formula: "HYPGEOM.DIST(1, 4, 8, 20, TRUE)" },
      { id: "poisson_dist_cdf", formula: "POISSON.DIST(2, 5, TRUE)" },
      { id: "poisson_dist_pmf", formula: "POISSON.DIST(2, 5, FALSE)" },
      { id: "poisson_pmf", formula: "POISSON(2, 5, FALSE)" },
    ]);

    const rows = evalGrid([
      [
        { formula: "BINOM.DIST.RANGE(10, 0.5, 4)", value: null },
        { formula: "BINOM.DIST.RANGE(10, 0.5, 4, 6)", value: null },
        { formula: "BINOM.DIST.RANGE(60, 0.75, 48)", value: null },
        { formula: "NEGBINOMDIST(10, 5, 0.25)", value: null },
        { formula: "NEGBINOM.DIST(10, 5, 0.25, FALSE)", value: null },
        { formula: "HYPGEOMDIST(1, 4, 8, 20)", value: null },
        { formula: "HYPGEOM.DIST(1, 4, 8, 20, FALSE)", value: null },
        { formula: "BINOM.DIST.RANGE(10, 0.5, 7, 4)", value: null },
      ],
    ]);
    expectClose(rows[0]![0], 0.205078125, 1e-9);
    expectClose(rows[0]![1], 0.65625, 1e-9);
    expectClose(rows[0]![2], 0.0839749674290475, 1e-7);
    expectClose(rows[0]![3], rows[0]![4] as number, 1e-9);
    expectClose(rows[0]![5], rows[0]![6] as number, 1e-9);
    expect(rows[0]![7]).toBe("#NUM!");
  });

  test("Continuous distributions, Confidence, Fisher, Z.TEST, PROB, SKEW.P, MODE.MULT", () => {
    const data: Array<Array<number>> = [
      [3, 4, 5, 8, 9, 1, 2, 4, 5],
      [0, 1, 2, 3],
      [0.2, 0.3, 0.1, 0.4],
    ];
    compareWithHyperFormula(
      [
        { id: "expon_dist_cdf", formula: "EXPON.DIST(0.2, 10, TRUE)" },
        { id: "expon_dist_pdf", formula: "EXPON.DIST(0.2, 10, FALSE)" },
        { id: "expondist_pdf", formula: "EXPONDIST(0.2, 10, FALSE)" },
        { id: "weibull_dist_cdf", formula: "WEIBULL.DIST(105, 20, 100, TRUE)" },
        { id: "weibull_dist_pdf", formula: "WEIBULL.DIST(105, 20, 100, FALSE)" },
        { id: "weibull_pdf", formula: "WEIBULL(105, 20, 100, FALSE)" },
        { id: "lognorm_dist_cdf", formula: "LOGNORM.DIST(4, 3.5, 1.2, TRUE)" },
        { id: "lognorm_dist_pdf", formula: "LOGNORM.DIST(4, 3.5, 1.2, FALSE)" },
        { id: "lognorm_inv", formula: "LOGNORM.INV(0.039084, 3.5, 1.2)" },
        { id: "loginv", formula: "LOGINV(0.039084, 3.5, 1.2)" },
        { id: "phi", formula: "PHI(0.75)" },
        { id: "gauss", formula: "GAUSS(2)" },
        { id: "confidence", formula: "CONFIDENCE(0.05, 2.5, 50)" },
        { id: "confidence_norm", formula: "CONFIDENCE.NORM(0.05, 2.5, 50)" },
        { id: "confidence_t", formula: "CONFIDENCE.T(0.05, 1, 50)" },
        { id: "fisher", formula: "FISHER(0.75)" },
        { id: "fisherinv", formula: "FISHERINV(0.972955)" },
        { id: "z_test", formula: "Z.TEST(A1:I1, 4)" },
        { id: "ztest_sigma", formula: "ZTEST(A1:I1, 4, 2)" },
        { id: "skew_p", formula: "SKEW.P(A1:I1)" },
      ],
      data,
    );

    const rows = evalGrid([
      [0, 1, 2, 3],
      [0.2, 0.3, 0.1, 0.4],
      [1, 2, 3, 4, 3, 2, 1, 2, 3],
      [
        { formula: "LOGNORMDIST(4, 3.5, 1.2)", value: null },
        { formula: "LOGNORM.DIST(4, 3.5, 1.2, TRUE)", value: null },
        { formula: "PROB(A1:D1, A2:D2, 2)", value: null },
        { formula: "PROB(A1:D1, A2:D2, 1, 3)", value: null },
        { formula: "TEXTJOIN(\",\", TRUE, MODE.MULT(A3:I3))", value: null },
        { formula: "MODE.MULT({1,2,3,4})", value: null },
        { formula: "FISHER(1)", value: null },
      ],
    ]);
    expectClose(rows[3]![0], rows[3]![1] as number, 1e-9);
    expectClose(rows[3]![2], 0.1, 1e-9);
    expectClose(rows[3]![3], 0.8, 1e-9);
    expect(rows[3]![4]).toBe("2,3");
    expect(rows[3]![5]).toBe("#N/A");
    expect(rows[3]![6]).toBe("#NUM!");
  });

  test("Regression: LINEST, LOGEST, TREND, GROWTH", () => {
    const rows = evalGrid([
      // Row 1: x = [1,2,3,4,5], Row 2: y = [2,4,5,4,5] (slope=0.6, intercept=2.2)
      [1, 2, 3, 4, 5],
      [2, 4, 5, 4, 5],
      // Row 3: exp x = [1,2,3,4], Row 4: exp y = [6,18,54,162] (m=3, b=2)
      [1, 2, 3, 4, null],
      [6, 18, 54, 162, null],
      // Row 5: scalar extracts via INDEX
      [
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 1, 1)", value: null }, // m = 0.6
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 1, 2)", value: null }, // b = 2.2
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 2, 1)", value: null }, // se_m
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 3, 1)", value: null }, // r2 = 0.6
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 4, 1)", value: null }, // F = 4.5
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 4, 2)", value: null }, // df = 3
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 5, 1)", value: null }, // ss_reg = 3.6
        { formula: "INDEX(LINEST(A2:E2, A1:E1, TRUE, TRUE), 5, 2)", value: null }, // ss_res = 2.4
      ],
      // Row 6: const=FALSE, TREND, LOGEST, GROWTH
      [
        { formula: "INDEX(LINEST(A2:E2, A1:E1, FALSE), 1, 1)", value: null }, // 1.2
        { formula: "INDEX(LINEST(A2:E2, A1:E1, FALSE), 1, 2)", value: null }, // 0
        { formula: "TREND(A2:E2, A1:E1, 6)", value: null }, // 5.8
        { formula: "INDEX(LOGEST(A4:D4, A3:D3), 1, 1)", value: null }, // 3
        { formula: "INDEX(LOGEST(A4:D4, A3:D3), 1, 2)", value: null }, // 2
        { formula: "GROWTH(A4:D4, A3:D3, 5)", value: null }, // 486
      ],
    ]);

    expectClose(rows[4]![0], 0.6, 1e-7);
    expectClose(rows[4]![1], 2.2, 1e-7);
    expectClose(rows[4]![2], 0.282842712474619, 1e-7);
    expectClose(rows[4]![3], 0.6, 1e-7);
    expectClose(rows[4]![4], 4.5, 1e-7);
    expectClose(rows[4]![5], 3, 1e-7);
    expectClose(rows[4]![6], 3.6, 1e-7);
    expectClose(rows[4]![7], 2.4, 1e-7);

    expectClose(rows[5]![0], 1.2, 1e-7);
    expectClose(rows[5]![1], 0, 1e-7);
    expectClose(rows[5]![2], 5.8, 1e-7);
    expectClose(rows[5]![3], 3, 1e-7);
    expectClose(rows[5]![4], 2, 1e-7);
    expectClose(rows[5]![5], 486, 1e-6);
  });

  test("Exponential Triple Smoothing: FORECAST.ETS, CONFINT, SEASONALITY, STAT", () => {
    // 12-period seasonal series (period = 4): base linear + seasonal pattern [+10, -5, +5, -10]
    const rows = evalGrid([
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      [110, 105, 125, 120, 150, 145, 165, 160, 190, 185, 205, 200],
      // Pure linear series (no seasonality): y = 10 * t
      [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120],
      [
        { formula: "FORECAST.ETS(13, A3:L3, A1:L1, 0)", value: null }, // ~130
        { formula: "FORECAST.ETS(13, A2:L2, A1:L1, 4)", value: null }, // ~230
        { formula: "FORECAST.ETS.SEASONALITY(A2:L2, A1:L1)", value: null }, // 4
        { formula: "FORECAST.ETS.CONFINT(13, A2:L2, A1:L1, 0.95, 4)", value: null }, // >= 0
        { formula: "FORECAST.ETS.STAT(A2:L2, A1:L1, 1, 4)", value: null }, // alpha in [0, 1]
        { formula: "FORECAST.ETS.STAT(A2:L2, A1:L1, 2, 4)", value: null }, // beta in [0, 1]
        { formula: "FORECAST.ETS.STAT(A2:L2, A1:L1, 3, 4)", value: null }, // gamma in [0, 1]
        { formula: "FORECAST.ETS.STAT(A2:L2, A1:L1, 8, 4)", value: null }, // RMSE >= 0
        { formula: "FORECAST.ETS.STAT(A2:L2, A1:L1, 9, 4)", value: null }, // invalid stat_type -> #NUM!
      ],
    ]);

    expectClose(rows[3]![0], 130, 1e-2, 1.0);
    expectClose(rows[3]![1], 230, 5e-2, 5.0);
    expect(rows[3]![2]).toBe(4);
    expect(typeof rows[3]![3]).toBe("number");
    expect(rows[3]![3] as number).toBeGreaterThanOrEqual(0);
    expect(rows[3]![4] as number).toBeGreaterThanOrEqual(0);
    expect(rows[3]![4] as number).toBeLessThanOrEqual(1);
    expect(rows[3]![5] as number).toBeGreaterThanOrEqual(0);
    expect(rows[3]![5] as number).toBeLessThanOrEqual(1);
    expect(rows[3]![6] as number).toBeGreaterThanOrEqual(0);
    expect(rows[3]![6] as number).toBeLessThanOrEqual(1);
    expect(rows[3]![7] as number).toBeGreaterThanOrEqual(0);
    expect(rows[3]![8]).toBe("#NUM!");
  });
});

// ===========================================================================
// DOMAIN B: Engineering (41 functions)
// ===========================================================================
describe("Domain B: Engineering (Complex, Bessel, Error, Base Conv, CONVERT)", () => {
  test("All 26 Complex number functions vs HyperFormula", () => {
    compareWithHyperFormula([
      { id: "complex_i", formula: "COMPLEX(3, 4)" },
      { id: "complex_j", formula: "COMPLEX(3, -1, \"j\")" },
      { id: "complex_zero", formula: "COMPLEX(0, 0)" },
      { id: "imabs", formula: "IMABS(\"3+4i\")" },
      { id: "imaginary", formula: "IMAGINARY(\"3+4i\")" },
      { id: "imargument", formula: "IMARGUMENT(\"3+4i\")" },
      { id: "imconjugate", formula: "IMCONJUGATE(\"3+4i\")", complex: true },
      { id: "imcos", formula: "IMCOS(\"1+i\")", complex: true },
      { id: "imcosh", formula: "IMCOSH(\"1+i\")", complex: true },
      { id: "imcot", formula: "IMCOT(\"4+3i\")", complex: true },
      { id: "imcsc", formula: "IMCSC(\"4+3i\")", complex: true },
      { id: "imcsch", formula: "IMCSCH(\"4+3i\")", complex: true },
      { id: "imdiv", formula: "IMDIV(\"-238+240i\", \"10+24i\")", complex: true },
      { id: "imexp", formula: "IMEXP(\"1+i\")", complex: true },
      { id: "imln", formula: "IMLN(\"3+4i\")", complex: true },
      { id: "imlog10", formula: "IMLOG10(\"3+4i\")", complex: true },
      { id: "imlog2", formula: "IMLOG2(\"3+4i\")", complex: true },
      { id: "impower", formula: "IMPOWER(\"2+3i\", 3)", complex: true },
      { id: "improduct", formula: "IMPRODUCT(\"3+4i\", \"5-3i\")", complex: true },
      { id: "imreal", formula: "IMREAL(\"3+4i\")" },
      { id: "imsec", formula: "IMSEC(\"4+3i\")", complex: true },
      { id: "imsech", formula: "IMSECH(\"4+3i\")", complex: true },
      { id: "imsin", formula: "IMSIN(\"4+3i\")", complex: true },
      { id: "imsinh", formula: "IMSINH(\"4+3i\")", complex: true },
      { id: "imsqrt", formula: "IMSQRT(\"1+i\")", complex: true },
      { id: "imsub", formula: "IMSUB(\"13+4i\", \"5+3i\")", complex: true },
      { id: "imsum", formula: "IMSUM(\"3+4i\", \"5-3i\")", complex: true },
      { id: "imtan", formula: "IMTAN(\"4+3i\")", complex: true },
    ]);

    expect(evalSingle("COMPLEX(1, 2, \"k\")")).toBe("#VALUE!");
    expect(evalSingle("IMABS(\"not_complex\")")).toBe("#NUM!");
    expect(evalSingle("IMDIV(\"1+i\", \"0\")")).toBe("#NUM!");
    expect(evalSingle("IMARGUMENT(\"0\")")).toBe("#DIV/0!");
  });

  test("Bessel (4), Error (4), and Base Conversion (6) functions vs HyperFormula", () => {
    compareWithHyperFormula([
      { id: "besseli_0", formula: "BESSELI(1.5, 0)" },
      { id: "besseli_1", formula: "BESSELI(1.5, 1)" },
      { id: "besselj_2", formula: "BESSELJ(1.9, 2)", relTol: 1e-6 },
      { id: "besselk_1", formula: "BESSELK(1.5, 1)" },
      { id: "bessely_1", formula: "BESSELY(2.5, 1)" },
      { id: "erf_1arg", formula: "ERF(0.745)" },
      { id: "erf_2arg", formula: "ERF(0.5, 1.5)" },
      { id: "erfc", formula: "ERFC(1)" },
      { id: "bin2hex", formula: "BIN2HEX(\"11111011\", 4)" },
      { id: "bin2hex_neg", formula: "BIN2HEX(\"1111111111\")" },
      { id: "bin2oct", formula: "BIN2OCT(\"1001\", 3)" },
      { id: "hex2bin", formula: "HEX2BIN(\"F\", 8)" },
      { id: "hex2oct", formula: "HEX2OCT(\"F\", 3)" },
      { id: "oct2bin", formula: "OCT2BIN(\"3\", 3)" },
      { id: "oct2hex", formula: "OCT2HEX(\"100\", 4)" },
    ]);

    // ERF.PRECISE & ERFC.PRECISE + exact MS Excel BESSELJ(1.9, 2) + error cases
    expectClose(evalSingle("BESSELJ(1.9, 2)"), 0.32992572769238715, 1e-9);
    expectClose(evalSingle("ERF.PRECISE(0.745)"), 0.7079289200957377, 1e-7);
    expectClose(evalSingle("ERFC.PRECISE(1)"), 0.15729920705028516, 1e-7);
    expect(evalSingle("BESSELI(1.5, -1)")).toBe("#NUM!");
    expect(evalSingle("BESSELK(0, 1)")).toBe("#NUM!");
    expect(evalSingle("BESSELY(-1, 1)")).toBe("#NUM!");
    expect(evalSingle("BIN2HEX(\"102\")")).toBe("#NUM!");
    expect(evalSingle("HEX2BIN(\"200\")")).toBe("#NUM!");
  });

  test("CONVERT across all 13 Excel unit categories + SI/binary prefixes + #N/A errors", () => {
    const rows = evalGrid([
      [
        { formula: "CONVERT(1, \"lbm\", \"kg\")", value: null }, // Weight/Mass: 0.45359237
        { formula: "CONVERT(1, \"mi\", \"km\")", value: null }, // Distance + SI prefix k: 1.609344
        { formula: "CONVERT(1, \"day\", \"sec\")", value: null }, // Time: 86400
        { formula: "CONVERT(1, \"atm\", \"Pa\")", value: null }, // Pressure: 101325
        { formula: "CONVERT(1, \"lbf\", \"N\")", value: null }, // Force: 4.4482216152605
        { formula: "CONVERT(1, \"cal\", \"J\")", value: null }, // Energy: 4.1868
        { formula: "CONVERT(1, \"HP\", \"W\")", value: null }, // Power: 745.6998715822702
      ],
      [
        { formula: "CONVERT(1, \"T\", \"ga\")", value: null }, // Magnetism: 10000
        { formula: "CONVERT(100, \"C\", \"F\")", value: null }, // Temperature: 212
        { formula: "CONVERT(0, \"C\", \"K\")", value: null }, // Temperature: 273.15
        { formula: "CONVERT(1, \"gal\", \"l\")", value: null }, // Volume: 3.785411784
        { formula: "CONVERT(1, \"acre\", \"m2\")", value: null }, // Area: 4046.8564224
        { formula: "CONVERT(1, \"Gibyte\", \"Mibyte\")", value: null }, // Information + binary prefix: 1024
        { formula: "CONVERT(100, \"km/h\", \"m/s\")", value: null }, // Speed: 27.7777777778
      ],
      [
        { formula: "CONVERT(1, \"km\", \"mm\")", value: null }, // SI prefixes: 1e6
        { formula: "CONVERT(1, \"Kibit\", \"bit\")", value: null }, // Binary prefix: 1024
        { formula: "CONVERT(1, \"m\", \"kg\")", value: null }, // Incompatible categories -> #N/A
        { formula: "CONVERT(1, \"nosuchunit\", \"m\")", value: null }, // Unknown unit -> #N/A
      ],
    ]);

    expectClose(rows[0]![0], 0.45359237, 1e-7);
    expectClose(rows[0]![1], 1.609344, 1e-7);
    expectClose(rows[0]![2], 86_400, 1e-9);
    expectClose(rows[0]![3], 101_325, 1e-7);
    expectClose(rows[0]![4], 4.4482216152605, 1e-6);
    expectClose(rows[0]![5], 4.1868, 1e-5);
    expectClose(rows[0]![6], 745.6998715822702, 1e-5);

    expectClose(rows[1]![0], 10_000, 1e-9);
    expectClose(rows[1]![1], 212, 1e-9);
    expectClose(rows[1]![2], 273.15, 1e-9);
    expectClose(rows[1]![3], 3.785411784, 1e-6);
    expectClose(rows[1]![4], 4046.8564224, 1e-5);
    expectClose(rows[1]![5], 1024, 1e-9);
    expectClose(rows[1]![6], 100 / 3.6, 1e-7);

    expectClose(rows[2]![0], 1_000_000, 1e-9);
    expectClose(rows[2]![1], 1024, 1e-9);
    expect(rows[2]![2]).toBe("#N/A");
    expect(rows[2]![3]).toBe("#N/A");
  });
});

// ===========================================================================
// DOMAIN C: Bonds, Securities, Coupons & Depreciation (35 functions)
// ===========================================================================
describe("Domain C: Bonds, Securities, Coupons & Depreciation", () => {
  test("T-bills, Dollar fractions, FVSCHEDULE, ISPMT, PDURATION, RRI vs HyperFormula", () => {
    compareWithHyperFormula(
      [
        { id: "tbilleq", formula: "TBILLEQ(DATE(2008,3,31), DATE(2008,6,1), 0.0914)" },
        { id: "tbillprice", formula: "TBILLPRICE(DATE(2008,3,31), DATE(2008,6,1), 0.09)" },
        { id: "tbillyield", formula: "TBILLYIELD(DATE(2008,3,31), DATE(2008,6,1), 98.45)" },
        { id: "dollarde", formula: "DOLLARDE(1.02, 16)" },
        { id: "dollarfr", formula: "DOLLARFR(1.125, 16)" },
        { id: "fvschedule", formula: "FVSCHEDULE(1, A1:C1)" },
        { id: "ispmt", formula: "ISPMT(0.1/12, 1, 36, 8000000)" },
        { id: "pduration", formula: "PDURATION(0.025, 2000, 2200)" },
        { id: "rri", formula: "RRI(96, 10000, 11000)" },
      ],
      [[0.09, 0.11, 0.1]],
    );

    expect(evalSingle("TBILLPRICE(DATE(2008,6,1), DATE(2008,3,31), 0.09)")).toBe("#NUM!");
    expect(evalSingle("DOLLARDE(1.02, 0)")).toBe("#DIV/0!");
    expect(evalSingle("PDURATION(0, 100, 200)")).toBe("#NUM!");
    expect(evalSingle("RRI(0, 100, 200)")).toBe("#NUM!");
  });

  test("Discount, maturity, and accrued interest securities: DISC, INTRATE, RECEIVED, PRICEDISC, YIELDDISC, PRICEMAT, YIELDMAT, ACCRINT, ACCRINTM", () => {
    const rows = evalGrid([
      [
        { formula: "DISC(DATE(2007,1,25), DATE(2007,6,15), 97.975, 100, 2)", value: null },
        { formula: "PRICEDISC(DATE(2008,2,16), DATE(2008,3,1), 0.0525, 100, 2)", value: null },
        { formula: "YIELDDISC(DATE(2008,2,16), DATE(2008,3,1), 99.795, 100, 2)", value: null },
        { formula: "INTRATE(DATE(2008,2,15), DATE(2008,5,15), 1000000, 1014420, 2)", value: null },
        { formula: "RECEIVED(DATE(2008,2,15), DATE(2008,5,15), 1000000, 0.0575, 2)", value: null },
      ],
      [
        { formula: "PRICEMAT(DATE(2024,2,15), DATE(2024,5,15), DATE(2024,1,15), 0.06, 0.05, 2)", value: null },
        { formula: "YIELDMAT(DATE(2024,2,15), DATE(2024,5,15), DATE(2024,1,15), 0.06, A2, 2)", value: null },
        { formula: "ACCRINTM(DATE(2008,4,1), DATE(2008,6,15), 0.1, 1000, 3)", value: null },
        { formula: "ACCRINT(DATE(2008,3,1), DATE(2008,8,31), DATE(2008,5,1), 0.1, 1000, 2, 0)", value: null },
        { formula: "DISC(DATE(2007,6,15), DATE(2007,1,25), 97.975, 100, 2)", value: null },
      ],
    ]);

    expectClose(rows[0]![0], 0.0517021277, 1e-7);
    expectClose(rows[0]![1], 99.7958333333, 1e-7);
    expectClose(rows[0]![2], 0.052822572, 1e-7);
    expectClose(rows[0]![3], 0.05768, 1e-7);
    expectClose(rows[0]![4], 1_014_584.6544071021, 1e-7);

    expectClose(rows[1]![0], 100.2405349794, 1e-7);
    expectClose(rows[1]![1], 0.05, 1e-7);
    expectClose(rows[1]![2], 20.5479452055, 1e-7);
    expectClose(rows[1]![3], 16.6666666667, 1e-7);
    expect(rows[1]![4]).toBe("#NUM!");
  });

  test("Depreciation: VDB, AMORDEGRC, AMORLINC", () => {
    const rows = evalGrid([
      [
        { formula: "VDB(2400, 300, 10, 0, 1)", value: null },
        { formula: "VDB(2400, 300, 10, 0, 10)", value: null },
        { formula: "VDB(2400, 300, 10, 1, 3)", value: null },
        { formula: "VDB(2400, 300, 10, 0, 0.875, 1.5)", value: null },
        { formula: "AMORLINC(2400, DATE(2008,8,19), DATE(2008,12,31), 300, 1, 0.15, 1)", value: null },
        { formula: "AMORDEGRC(2400, DATE(2008,8,19), DATE(2008,12,31), 300, 1, 0.15, 1)", value: null },
        { formula: "VDB(2400, 300, 10, 5, 3)", value: null },
      ],
    ]);

    expectClose(rows[0]![0], 480, 1e-7);
    expectClose(rows[0]![1], 2100, 1e-7);
    expectClose(rows[0]![2], 691.2, 1e-7);
    expectClose(rows[0]![3], 315, 1e-7);
    expectClose(rows[0]![4], 360, 1e-7);
    expectClose(rows[0]![5], 776, 1e-2, 1.0);
    expect(rows[0]![6]).toBe("#NUM!");
  });

  test("Coupon functions: COUPDAYBS, COUPDAYS, COUPDAYSNC, COUPNCD, COUPNUM, COUPPCD", () => {
    const rows = evalGrid([
      [
        { formula: "COUPDAYBS(DATE(2011,1,25), DATE(2011,11,15), 2, 1)", value: null },
        { formula: "COUPDAYS(DATE(2011,1,25), DATE(2011,11,15), 2, 1)", value: null },
        { formula: "COUPDAYSNC(DATE(2011,1,25), DATE(2011,11,15), 2, 1)", value: null },
        { formula: "COUPNCD(DATE(2011,1,25), DATE(2011,11,15), 2, 1)", value: null },
        { formula: "COUPNUM(DATE(2011,1,25), DATE(2011,11,15), 2, 1)", value: null },
        { formula: "COUPPCD(DATE(2011,1,25), DATE(2011,11,15), 2, 1)", value: null },
        { formula: "COUPNUM(DATE(2011,11,15), DATE(2011,1,25), 2, 1)", value: null },
      ],
    ]);

    expect(rows[0]![0]).toBe(71);
    expect(rows[0]![1]).toBe(181);
    expect(rows[0]![2]).toBe(110);
    expect(rows[0]![3]).toBe(40_678); // DATE(2011,5,15)
    expect(rows[0]![4]).toBe(2);
    expect(rows[0]![5]).toBe(40_497); // DATE(2010,11,15)
    expect(rows[0]![6]).toBe("#NUM!");
  });

  test("Regular & Odd-period bonds: PRICE, YIELD, DURATION, MDURATION, ODDFPRICE, ODDFYIELD, ODDLPRICE, ODDLYIELD", () => {
    const rows = evalGrid([
      [
        { formula: "PRICE(DATE(2024,1,1), DATE(2029,1,1), 0.06, 0.08, 100, 2, 0)", value: null },
        { formula: "YIELD(DATE(2024,1,1), DATE(2029,1,1), 0.06, A1, 100, 2, 0)", value: null },
        { formula: "PRICE(DATE(2024,1,1), DATE(2029,1,1), 0.06, 0.06, 100, 2, 0)", value: null },
        { formula: "DURATION(DATE(2024,1,1), DATE(2029,1,1), 0.06, 0.08, 2, 0)", value: null },
        { formula: "MDURATION(DATE(2024,1,1), DATE(2029,1,1), 0.06, 0.08, 2, 0)", value: null },
      ],
      [
        { formula: "ODDLPRICE(DATE(2024,2,1), DATE(2024,5,1), DATE(2024,1,1), 0.06, 0.05, 100, 2, 0)", value: null },
        { formula: "ODDLYIELD(DATE(2024,2,1), DATE(2024,5,1), DATE(2024,1,1), 0.06, A2, 100, 2, 0)", value: null },
        { formula: "ODDFPRICE(DATE(2024,2,1), DATE(2025,5,1), DATE(2024,1,1), DATE(2024,5,1), 0.06, 0.05, 100, 2, 0)", value: null },
        { formula: "ODDFYIELD(DATE(2024,2,1), DATE(2025,5,1), DATE(2024,1,1), DATE(2024,5,1), 0.06, C2, 100, 2, 0)", value: null },
        { formula: "PRICE(DATE(2029,1,1), DATE(2024,1,1), 0.06, 0.08, 100, 2, 0)", value: null },
      ],
    ]);

    expectClose(rows[0]![0], 91.8891042206, 1e-7);
    expectClose(rows[0]![1], 0.08, 1e-6);
    expectClose(rows[0]![2], 100, 1e-7);
    expectClose(rows[0]![3], 4.361457867, 1e-7);
    expectClose(rows[0]![4], 4.1937094875, 1e-7);

    expectClose(rows[1]![0], 100.2407407407, 1e-7);
    expectClose(rows[1]![1], 0.05, 1e-6);
    expectClose(rows[1]![2], 101.2003057985, 1e-6);
    expectClose(rows[1]![3], 0.05, 1e-5);
    expect(rows[1]![4]).toBe("#NUM!");
  });
});

// ===========================================================================
// DOMAIN D: Database, Trig/Math, Byte Text, Info, XML & Excel 365 (37 functions)
// ===========================================================================
describe("Domain D: Database, Trig/Math, Byte Text, Info, XML & Excel 365", () => {
  test("All 12 Database functions (DAVERAGE..DVARP) with AND/OR criteria & DGET edge cases", () => {
    const rows = evalGrid([
      // Database A1:D7
      ["Tree", "Height", "Age", "Yield"],
      ["Apple", 18, 20, 14],
      ["Pear", 12, 12, 10],
      ["Cherry", 13, 14, 9],
      ["Apple", 14, 15, 10],
      ["Pear", 9, 8, 8],
      ["Apple", 8, 9, 6],
      // Criteria 1 (F1:G2): Tree="Apple" AND Height>10 -> rows 2 (18,20,14) and 5 (14,15,10)
      ["Tree", "Height", null, null],
      ["Apple", ">10", null, null],
      // Criteria 2 (A10:A11): Tree="Cherry" -> single row 4 (13,14,9)
      ["Tree", null, null, null],
      ["Cherry", null, null, null],
      // Criteria 3 (A12:A13): Tree="Oak" -> 0 rows
      ["Tree", null, null, null],
      ["Oak", null, null, null],
      // Row 14: all 12 database functions
      [
        { formula: "DSUM(A1:D7, \"Yield\", A8:B9)", value: null }, // 14+10 = 24
        { formula: "DAVERAGE(A1:D7, \"Yield\", A8:B9)", value: null }, // 12
        { formula: "DCOUNT(A1:D7, \"Age\", A8:B9)", value: null }, // 2
        { formula: "DCOUNTA(A1:D7, \"Tree\", A8:B9)", value: null }, // 2
        { formula: "DGET(A1:D7, \"Yield\", A10:A11)", value: null }, // 9
        { formula: "DMAX(A1:D7, \"Height\", A8:B9)", value: null }, // 18
        { formula: "DMIN(A1:D7, \"Height\", A8:B9)", value: null }, // 14
        { formula: "DPRODUCT(A1:D7, \"Yield\", A8:B9)", value: null }, // 140
        { formula: "DSTDEV(A1:D7, \"Yield\", A8:B9)", value: null }, // sqrt(8) = 2.8284271247
        { formula: "DSTDEVP(A1:D7, \"Yield\", A8:B9)", value: null }, // 2
        { formula: "DVAR(A1:D7, \"Yield\", A8:B9)", value: null }, // 8
        { formula: "DVARP(A1:D7, \"Yield\", A8:B9)", value: null }, // 4
      ],
      // Row 15: DGET errors + numeric column index
      [
        { formula: "DGET(A1:D7, \"Yield\", A8:B9)", value: null }, // >1 match -> #NUM!
        { formula: "DGET(A1:D7, \"Yield\", A12:A13)", value: null }, // 0 match -> #VALUE!
        { formula: "DSUM(A1:D7, 4, A8:B9)", value: null }, // col index 4 = Yield -> 24
      ],
    ]);

    expect(rows[13]![0]).toBe(24);
    expect(rows[13]![1]).toBe(12);
    expect(rows[13]![2]).toBe(2);
    expect(rows[13]![3]).toBe(2);
    expect(rows[13]![4]).toBe(9);
    expect(rows[13]![5]).toBe(18);
    expect(rows[13]![6]).toBe(14);
    expect(rows[13]![7]).toBe(140);
    expectClose(rows[13]![8], Math.SQRT2 * 2, 1e-7);
    expectClose(rows[13]![9], 2, 1e-7);
    expectClose(rows[13]![10], 8, 1e-7);
    expectClose(rows[13]![11], 4, 1e-7);

    expect(rows[14]![0]).toBe("#NUM!");
    expect(rows[14]![1]).toBe("#VALUE!");
    expect(rows[14]![2]).toBe(24);
  });

  test("Trig & Math: ACOT, ACOTH, COTH, CSCH, SECH (vs HF) + MUNIT, RANDARRAY, ECMA.CEILING", () => {
    compareWithHyperFormula([
      { id: "acot_pos", formula: "ACOT(2)" },
      { id: "acoth", formula: "ACOTH(6)" },
      { id: "coth", formula: "COTH(2)" },
      { id: "csch", formula: "CSCH(1.5)" },
      { id: "sech", formula: "SECH(1.5)" },
    ]);

    // MS Excel ACOT returns principal value in (0, pi); HF 3.1 returns atan(1/x) < 0 for x < 0
    expectClose(evalSingle("ACOT(-2)"), Math.PI - Math.atan(0.5), 1e-9);

    const rows = evalGrid([
      [
        { formula: "SUM(MUNIT(3))", value: null }, // trace = 3
        { formula: "INDEX(MUNIT(3), 2, 2)", value: null }, // 1
        { formula: "INDEX(MUNIT(3), 1, 3)", value: null }, // 0
        { formula: "MUNIT(0)", value: null }, // #VALUE!
        { formula: "ECMA.CEILING(4.3, 1)", value: null }, // 5
        { formula: "ECMA.CEILING(-4.3, 1)", value: null }, // -4 (toward +infinity)
        { formula: "ECMA.CEILING(4.3, -2)", value: null }, // 6 (uses abs(significance))
        { formula: "ROWS(RANDARRAY(3, 2, 10, 20, TRUE))", value: null }, // 3
        { formula: "COLUMNS(RANDARRAY(3, 2, 10, 20, TRUE))", value: null }, // 2
        { formula: "MIN(RANDARRAY(4, 4, 10, 20, TRUE))>=10", value: null }, // true
        { formula: "MAX(RANDARRAY(4, 4, 10, 20, TRUE))<=20", value: null }, // true
      ],
    ]);

    expect(rows[0]![0]).toBe(3);
    expect(rows[0]![1]).toBe(1);
    expect(rows[0]![2]).toBe(0);
    expect(rows[0]![3]).toBe("#VALUE!");
    expect(rows[0]![4]).toBe(5);
    expect(rows[0]![5]).toBe(-4);
    expect(rows[0]![6]).toBe(6);
    expect(rows[0]![7]).toBe(3);
    expect(rows[0]![8]).toBe(2);
    expect(rows[0]![9]).toBe(true);
    expect(rows[0]![10]).toBe(true);
  });

  test("Byte & East-Asian Text: LENB, LEFTB, RIGHTB, MIDB, FINDB, SEARCHB, REPLACEB, ASC, DBCS, JIS, BAHTTEXT", () => {
    const rows = evalGrid([
      [
        { formula: "LENB(\"abc\")", value: null },
        { formula: "LENB(\"あa\")", value: null },
        { formula: "LEFTB(\"abcdef\", 3)", value: null },
        { formula: "RIGHTB(\"abcdef\", 2)", value: null },
        { formula: "MIDB(\"abcdef\", 2, 3)", value: null },
        { formula: "FINDB(\"c\", \"abcdef\")", value: null },
        { formula: "SEARCHB(\"CD\", \"abcdef\")", value: null },
        { formula: "REPLACEB(\"abcdef\", 2, 3, \"XY\")", value: null },
      ],
      [
        { formula: "ASC(\"ＡＢＣ１２３\")", value: null }, // "ABC123"
        { formula: "DBCS(\"ABC123\")", value: null }, // "ＡＢＣ１２３"
        { formula: "JIS(\"ABC123\")", value: null }, // "ＡＢＣ１２３"
        { formula: "BAHTTEXT(0)", value: null }, // "ศูนย์บาทถ้วน"
        { formula: "BAHTTEXT(1234)", value: null }, // "หนึ่งพันสองร้อยสามสิบสี่บาทถ้วน"
        { formula: "BAHTTEXT(1.25)", value: null }, // "หนึ่งบาทยี่สิบห้าสตางค์"
      ],
    ]);

    expect(rows[0]![0]).toBe(3);
    expect(rows[0]![1] as number).toBeGreaterThanOrEqual(3); // 3 (DBCS 2+1) or 4 (UTF-8 3+1)
    expect(rows[0]![2]).toBe("abc");
    expect(rows[0]![3]).toBe("ef");
    expect(rows[0]![4]).toBe("bcd");
    expect(rows[0]![5]).toBe(3);
    expect(rows[0]![6]).toBe(3);
    expect(rows[0]![7]).toBe("aXYef");

    expect(rows[1]![0]).toBe("ABC123");
    expect(rows[1]![1]).toBe("ＡＢＣ１２３");
    expect(rows[1]![2]).toBe("ＡＢＣ１２３");
    expect(rows[1]![3]).toBe("ศูนย์บาทถ้วน");
    expect(rows[1]![4]).toBe("หนึ่งพันสองร้อยสามสิบสี่บาทถ้วน");
    expect(rows[1]![5]).toBe("หนึ่งบาทยี่สิบห้าสตางค์");
  });

  test("Info & XML: CELL, INFO, FILTERXML", () => {
    const rows = evalGrid([
      [42, "hello", null],
      [
        { formula: "CELL(\"row\", B1)", value: null }, // 1
        { formula: "CELL(\"col\", B1)", value: null }, // 2
        { formula: "CELL(\"address\", B1)", value: null }, // "$B$1"
        { formula: "CELL(\"type\", A1)", value: null }, // "v"
        { formula: "CELL(\"type\", B1)", value: null }, // "l"
        { formula: "CELL(\"type\", C1)", value: null }, // "b"
        { formula: "CELL(\"contents\", A1)", value: null }, // 42
        { formula: "INFO(\"numfile\")", value: null }, // >= 1
        { formula: "INFO(\"recalc\")", value: null }, // "Automatic"
      ],
      [
        { formula: "FILTERXML(\"<root><item>10</item><item>20</item></root>\", \"//item[1]\")", value: null },
        { formula: "FILTERXML(\"<root><a id='x'>hi</a></root>\", \"//a/@id\")", value: null },
        { formula: "SUM(FILTERXML(\"<r><n>10</n><n>25</n></r>\", \"//n\"))", value: null },
        { formula: "FILTERXML(\"<broken>\", \"//broken\")", value: null },
      ],
    ]);

    expect(rows[1]![0]).toBe(1);
    expect(rows[1]![1]).toBe(2);
    expect(rows[1]![2]).toBe("$B$1");
    expect(rows[1]![3]).toBe("v");
    expect(rows[1]![4]).toBe("l");
    expect(rows[1]![5]).toBe("b");
    expect(rows[1]![6]).toBe(42);
    expect(typeof rows[1]![7]).toBe("number");
    expect(rows[1]![7] as number).toBeGreaterThanOrEqual(1);
    expect(rows[1]![8]).toBe("Automatic");

    expect(rows[2]![0]).toBe(10);
    expect(rows[2]![1]).toBe("x");
    expect(rows[2]![2]).toBe(35);
    expect(rows[2]![3]).toBe("#VALUE!");
  });

  test("Excel 365 Analytics: TRIMRANGE, GROUPBY, PIVOTBY", () => {
    const rows = evalGrid([
      // A1:C7 sales table
      ["Region", "Product", "Sales"],
      ["East", "A", 10],
      ["West", "A", 20],
      ["East", "B", 30],
      ["West", "B", 40],
      ["East", "A", 50],
      [null, null, null],
      // Row 8: formulas
      [
        { formula: "ROWS(TRIMRANGE(A1:C7))", value: null }, // 6 (trims row 7)
        { formula: "COLUMNS(TRIMRANGE(A1:D7))", value: null }, // 3 (trims col D)
        // GROUPBY(A2:A6, C2:C6, SUM, 0, 0) -> East=90, West=60
        { formula: "INDEX(GROUPBY(A2:A6, C2:C6, SUM, 0, 0), 1, 1)", value: null }, // "East"
        { formula: "INDEX(GROUPBY(A2:A6, C2:C6, SUM, 0, 0), 1, 2)", value: null }, // 90
        { formula: "INDEX(GROUPBY(A2:A6, C2:C6, SUM, 0, 0), 2, 1)", value: null }, // "West"
        { formula: "INDEX(GROUPBY(A2:A6, C2:C6, SUM, 0, 0), 2, 2)", value: null }, // 60
        // PIVOTBY(A2:A6, B2:B6, C2:C6, SUM, 0, 0, , 0) -> rows East/West, cols A/B: East/A=60, East/B=30, West/A=20, West/B=40
        { formula: "INDEX(PIVOTBY(A2:A6, B2:B6, C2:C6, SUM, 0, 0, , 0), 2, 2)", value: null }, // East, A = 60
        { formula: "INDEX(PIVOTBY(A2:A6, B2:B6, C2:C6, SUM, 0, 0, , 0), 2, 3)", value: null }, // East, B = 30
        { formula: "INDEX(PIVOTBY(A2:A6, B2:B6, C2:C6, SUM, 0, 0, , 0), 3, 2)", value: null }, // West, A = 20
        { formula: "INDEX(PIVOTBY(A2:A6, B2:B6, C2:C6, SUM, 0, 0, , 0), 3, 3)", value: null }, // West, B = 40
      ],
    ]);

    expect(rows[7]![0]).toBe(6);
    expect(rows[7]![1]).toBe(3);
    expect(rows[7]![2]).toBe("East");
    expect(rows[7]![3]).toBe(90);
    expect(rows[7]![4]).toBe("West");
    expect(rows[7]![5]).toBe(60);
    expect(rows[7]![6]).toBe(60);
    expect(rows[7]![7]).toBe(30);
    expect(rows[7]![8]).toBe(20);
    expect(rows[7]![9]).toBe(40);
  });
});

// ===========================================================================
// EXCEL FORMULA-LANGUAGE SEMANTICS: Space Intersection, Eta-Lambdas, Trim-Refs
// ===========================================================================
describe("Excel Formula-Language Semantics", () => {
  test("Space range intersection operator (overlap, single-cell, and disjoint #NULL!)", () => {
    const rows = evalGrid([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
      [13, 14, 15, 16],
      [17, 18, 19, 20],
      [
        // A1:C5 B2:D4 -> B2:C4 = {6,7; 10,11; 14,15} -> sum = 63
        { formula: "SUM(A1:C5 B2:D4)", value: null },
        // Single-cell intersection: A2:D2 C1:C5 -> C2 = 7
        { formula: "A2:D2 C1:C5", value: null },
        // Chained intersection: A1:D5 B2:D4 C3:D5 -> C3:D4 = {11,12; 15,16} -> sum = 54
        { formula: "SUM(A1:D5 B2:D4 C3:D5)", value: null },
        // Disjoint ranges -> #NULL!
        { formula: "A1:B2 C3:D4", value: null },
        { formula: "SUM(A1:B2 C3:D4)", value: null },
      ],
    ]);

    expect(rows[5]![0]).toBe(63);
    expect(rows[5]![1]).toBe(7);
    expect(rows[5]![2]).toBe(54);
    expect(rows[5]![3]).toBe("#NULL!");
    expect(rows[5]![4]).toBe("#NULL!");
  });

  test("Eta-reduced lambdas in BYROW, BYCOL, MAP, REDUCE, SCAN, GROUPBY, PIVOTBY", () => {
    const rows = evalGrid([
      [1, -2, 3],
      [-4, 5, -6],
      [7, -8, 9],
      [
        { formula: "TEXTJOIN(\",\", TRUE, BYROW(A1:C3, SUM))", value: null }, // 2,-5,8
        { formula: "TEXTJOIN(\",\", TRUE, BYCOL(A1:C3, AVERAGE))", value: null }, // 1.333..., -1.666..., 2
        { formula: "SUM(MAP(A1:C3, ABS))", value: null }, // 1+2+3+4+5+6+7+8+9 = 45
        { formula: "REDUCE(0, A1:C1, SUM)", value: null }, // 2
        { formula: "TEXTJOIN(\",\", TRUE, SCAN(0, {1,2,3,4}, SUM))", value: null }, // "1,3,6,10"
        { formula: "SUM(BYCOL(A1:C3, MAX))", value: null }, // 7 + 5 + 9 = 21
      ],
    ]);

    expect(rows[3]![0]).toBe("2,-5,8");
    const avgParts = String(rows[3]![1]).split(",").map(Number);
    expectClose(avgParts[0], 4 / 3, 1e-7);
    expectClose(avgParts[1], -5 / 3, 1e-7);
    expectClose(avgParts[2], 2, 1e-7);
    expect(rows[3]![2]).toBe(45);
    expect(rows[3]![3]).toBe(2);
    expect(rows[3]![4]).toBe("1,3,6,10");
    expect(rows[3]![5]).toBe(21);
  });

  test("Excel 365 trim-ref syntax (A1:.B20, A1.:B20, A1.:.B20, A:.A)", () => {
    const rows = evalGrid([
      [null, null, null, { formula: "ROWS(A1:.A6)", value: null }], // trims trailing blanks -> rows 1..4 = 4
      [10, 20, null, { formula: "ROWS(A1.:A6)", value: null }], // trims leading blanks -> rows 2..6 = 5
      [30, 40, null, { formula: "ROWS(A1.:.A6)", value: null }], // trims both -> rows 2..4 = 3
      [50, 60, null, { formula: "SUM(A1.:.B6)", value: null }], // 10+20+30+40+50+60 = 210
      [null, null, null, { formula: "ROWS(A:.A)", value: null }], // trims trailing blanks in col A -> rows 1..4 = 4
      [null, null, null, { formula: "ROWS(A.:.B)", value: null }], // trims both in cols A:B -> rows 2..4 = 3
    ]);

    expect(rows[0]![3]).toBe(4);
    expect(rows[1]![3]).toBe(5);
    expect(rows[2]![3]).toBe(3);
    expect(rows[3]![3]).toBe(210);
    expect(rows[4]![3]).toBe(4);
    expect(rows[5]![3]).toBe(3);
  });
});
