from __future__ import annotations

import datetime
import json
import math
import os
import statistics
import subprocess
import time
import urllib.parse
import zipfile
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path

import openpyxl
import pytest
from python_calamine import CalamineWorkbook

import supaxlsx
from supaxlsx import ErrorValue, Formula, FormulaEngine, Sheet

REPO_ROOT = Path(__file__).resolve().parents[2]


def _norm_val(v: object) -> object:
    if isinstance(v, ErrorValue):
        return v.value
    if isinstance(v, Formula):
        return _norm_val(v.value)
    return v


def _as_float(v: object) -> float:
    norm = _norm_val(v)
    assert isinstance(norm, (int, float)) and not isinstance(norm, bool), (
        f"Expected numeric value, got {norm!r}"
    )
    return float(norm)


def _assert_close(
    actual: object, expected: float, *, rel: float = 1e-9, abs_tol: float = 1e-9
) -> None:
    assert _as_float(actual) == pytest.approx(expected, rel=rel, abs=abs_tol)


def _eval_single(formula: str) -> object:
    wb = supaxlsx.workbook.evaluate(
        [Sheet(name="S", header=False, data=[[Formula(formula, None)]])]
    )
    return _norm_val(wb["sheets"][0]["rows"][0][0])


# =============================================================================
# 1. Independent Python Stdlib Mathematical Oracle Tests
# =============================================================================


def test_oracle_statistics_and_catastrophic_cancellation() -> None:
    xs = [2.0, 4.0, 4.0, 4.0, 5.0, 5.0, 7.0, 9.0]
    ys = [3.0, 5.0, 6.0, 7.0, 8.0, 10.0, 11.0, 14.0]
    big_x = [1e9 + 1.0, 1e9 + 2.0, 1e9 + 3.0]
    big_y = [2e9 + 2.0, 2e9 + 4.0, 2e9 + 7.0]

    data_rows: list[list[object]] = []
    for i in range(len(xs)):
        bx: object = big_x[i] if i < len(big_x) else None
        by: object = big_y[i] if i < len(big_y) else None
        data_rows.append([xs[i], ys[i], bx, by])

    formulas = [
        ("stdev_s", "STDEV.S(Data!A1:A8)"),
        ("stdev_p", "STDEV.P(Data!A1:A8)"),
        ("var_s", "VAR.S(Data!A1:A8)"),
        ("var_p", "VAR.P(Data!A1:A8)"),
        ("correl", "CORREL(Data!A1:A8,Data!B1:B8)"),
        ("cov_s", "COVARIANCE.S(Data!A1:A8,Data!B1:B8)"),
        ("cov_p", "COVARIANCE.P(Data!A1:A8,Data!B1:B8)"),
        ("slope", "SLOPE(Data!B1:B8,Data!A1:A8)"),
        ("intercept", "INTERCEPT(Data!B1:B8,Data!A1:A8)"),
        ("rsq", "RSQ(Data!B1:B8,Data!A1:A8)"),
        # Catastrophic cancellation: naive E[X^2] - E[X]^2 loses precision on 1e9+k
        ("cancel_stdev_s", "STDEV.S(Data!C1:C3)"),
        ("cancel_stdev_p", "STDEV.P(Data!C1:C3)"),
        ("cancel_var_s", "VAR.S(Data!C1:C3)"),
        ("cancel_var_p", "VAR.P(Data!C1:C3)"),
        ("cancel_cov_s", "COVARIANCE.S(Data!C1:C3,Data!D1:D3)"),
        ("cancel_correl", "CORREL(Data!C1:C3,Data!D1:D3)"),
        ("cancel_slope", "SLOPE(Data!D1:D3,Data!C1:C3)"),
    ]

    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(name="Data", header=False, data=data_rows),
            Sheet(
                name="Out",
                header=False,
                data=[[name, Formula(expr, None)] for name, expr in formulas],
            ),
        ]
    )
    results = {row[0]: _norm_val(row[1]) for row in wb["sheets"][1]["rows"]}

    reg = statistics.linear_regression(xs, ys)
    cov_s = statistics.covariance(xs, ys)
    cov_p = cov_s * (len(xs) - 1) / len(xs)
    corr = statistics.correlation(xs, ys)

    _assert_close(results["stdev_s"], statistics.stdev(xs))
    _assert_close(results["stdev_p"], statistics.pstdev(xs))
    _assert_close(results["var_s"], statistics.variance(xs))
    _assert_close(results["var_p"], statistics.pvariance(xs))
    _assert_close(results["correl"], corr)
    _assert_close(results["cov_s"], cov_s)
    _assert_close(results["cov_p"], cov_p)
    _assert_close(results["slope"], reg.slope)
    _assert_close(results["intercept"], reg.intercept)
    _assert_close(results["rsq"], corr**2)

    # Catastrophic cancellation must preserve 1e-9 accuracy (two-pass / Welford)
    _assert_close(results["cancel_stdev_s"], 1.0, rel=1e-9, abs_tol=1e-9)
    _assert_close(
        results["cancel_stdev_p"], statistics.pstdev(big_x), rel=1e-9, abs_tol=1e-9
    )
    _assert_close(results["cancel_var_s"], 1.0, rel=1e-9, abs_tol=1e-9)
    _assert_close(results["cancel_var_p"], 2.0 / 3.0, rel=1e-9, abs_tol=1e-9)
    _assert_close(
        results["cancel_cov_s"],
        statistics.covariance([1.0, 2.0, 3.0], [2.0, 4.0, 7.0]),
        rel=1e-9,
        abs_tol=1e-9,
    )
    _assert_close(
        results["cancel_correl"],
        statistics.correlation([1.0, 2.0, 3.0], [2.0, 4.0, 7.0]),
        rel=1e-9,
        abs_tol=1e-9,
    )
    _assert_close(
        results["cancel_slope"],
        statistics.linear_regression([1.0, 2.0, 3.0], [2.0, 4.0, 7.0]).slope,
        rel=1e-9,
        abs_tol=1e-9,
    )


def test_oracle_normal_distribution_extreme_z() -> None:
    z_scores = [-5.0, -3.0, -1.5, 0.0, 1.5, 3.0, 5.0]
    mu = 100.0
    sigma = 15.0
    nd0 = statistics.NormalDist(0.0, 1.0)
    nd = statistics.NormalDist(mu, sigma)

    rows: list[list[object]] = []
    for z in z_scores:
        x = mu + z * sigma
        p = nd0.cdf(z)
        rows.append(
            [
                z,
                Formula(f"NORM.S.DIST({z},TRUE)", None),
                Formula(f"NORM.S.DIST({z},FALSE)", None),
                Formula(f"NORM.DIST({x},{mu},{sigma},TRUE)", None),
                Formula(f"NORM.DIST({x},{mu},{sigma},FALSE)", None),
                Formula(f"NORM.S.INV({p!r})", None),
                Formula(f"NORM.INV({p!r},{mu},{sigma})", None),
            ]
        )

    # Domain error checks
    err_rows: list[list[object]] = [
        ["s_inv_0", Formula("NORM.S.INV(0)", None)],
        ["s_inv_1", Formula("NORM.S.INV(1)", None)],
        ["inv_neg_sd", Formula("NORM.INV(0.5,0,-1)", None)],
        ["dist_zero_sd", Formula("NORM.DIST(0,0,0,TRUE)", None)],
    ]

    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(name="Norm", header=False, data=rows),
            Sheet(name="Err", header=False, data=err_rows),
        ]
    )
    out_rows = wb["sheets"][0]["rows"]
    for z, row in zip(z_scores, out_rows, strict=True):
        x = mu + z * sigma
        p = nd0.cdf(z)
        _assert_close(row[1], nd0.cdf(z), rel=1e-7, abs_tol=1e-11)
        _assert_close(row[2], nd0.pdf(z), rel=1e-9, abs_tol=1e-12)
        _assert_close(row[3], nd.cdf(x), rel=1e-7, abs_tol=1e-11)
        _assert_close(row[4], nd.pdf(x), rel=1e-9, abs_tol=1e-12)
        _assert_close(row[5], nd0.inv_cdf(p), rel=1e-6, abs_tol=1e-6)
        _assert_close(row[6], nd.inv_cdf(p), rel=1e-6, abs_tol=1e-5)

    errs = {r[0]: _norm_val(r[1]) for r in wb["sheets"][1]["rows"]}
    for k, v in errs.items():
        assert v == "#NUM!", f"Expected #NUM! for {k}, got {v!r}"


def test_oracle_trig_hyperbolic_and_combinatorics() -> None:
    cases: list[tuple[str, str, float | str]] = []

    for x in (-1.0, -0.5, 0.0, 0.5, 1.0):
        cases.append((f"asin_{x}", f"ASIN({x})", math.asin(x)))
        cases.append((f"acos_{x}", f"ACOS({x})", math.acos(x)))
    for x in (-10.0, -1.0, 0.0, 1.0, 10.0):
        cases.append((f"atan_{x}", f"ATAN({x})", math.atan(x)))
    # Excel ATAN2(x_num, y_num) == math.atan2(y_num, x_num)
    for x_num, y_num in ((1, 1), (-1, 1), (-1, -1), (1, -1), (0, 1), (1, 0), (-1, 0)):
        cases.append(
            (
                f"atan2_{x_num}_{y_num}",
                f"ATAN2({x_num},{y_num})",
                math.atan2(y_num, x_num),
            )
        )
    cases.append(("atan2_0_0", "ATAN2(0,0)", "#DIV/0!"))

    for x in (-2.5, -0.5, 0.0, 0.5, 2.5):
        cases.append((f"sinh_{x}", f"SINH({x})", math.sinh(x)))
        cases.append((f"cosh_{x}", f"COSH({x})", math.cosh(x)))
        cases.append((f"tanh_{x}", f"TANH({x})", math.tanh(x)))
    for x in (-5.0, 0.0, 5.0):
        cases.append((f"asinh_{x}", f"ASINH({x})", math.asinh(x)))
    for x in (1.0, 1.5, 10.0):
        cases.append((f"acosh_{x}", f"ACOSH({x})", math.acosh(x)))
    cases.append(("acosh_err", "ACOSH(0.5)", "#NUM!"))
    for x in (-0.9, -0.25, 0.0, 0.25, 0.9):
        cases.append((f"atanh_{x}", f"ATANH({x})", math.atanh(x)))
    cases.append(("atanh_err", "ATANH(1)", "#NUM!"))

    for args in ((48, 18), (0, 5), (270, 192), (17, 13), (24, 36, 60)):
        arg_str = ",".join(str(a) for a in args)
        cases.append((f"gcd_{arg_str}", f"GCD({arg_str})", float(math.gcd(*args))))
    for args in ((4, 6), (21, 6), (0, 5), (12, 18, 30)):
        arg_str = ",".join(str(a) for a in args)
        cases.append((f"lcm_{arg_str}", f"LCM({arg_str})", float(math.lcm(*args))))

    for n, k in ((10, 3), (20, 10), (5, 0), (5, 5), (52, 5)):
        cases.append((f"combin_{n}_{k}", f"COMBIN({n},{k})", float(math.comb(n, k))))
    cases.append(("combin_err", "COMBIN(3,5)", "#NUM!"))

    for n, k in ((10, 3), (12, 4), (5, 0), (5, 5)):
        cases.append((f"permut_{n}_{k}", f"PERMUT({n},{k})", float(math.perm(n, k))))
    cases.append(("permut_err", "PERMUT(3,5)", "#NUM!"))

    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="Math",
                header=False,
                data=[[cid, Formula(expr, None)] for cid, expr, _ in cases],
            )
        ]
    )
    for (cid, _, expected), row in zip(cases, wb["sheets"][0]["rows"], strict=True):
        got = _norm_val(row[1])
        if isinstance(expected, str):
            assert got == expected, f"{cid}: expected {expected!r}, got {got!r}"
        else:
            _assert_close(got, expected, rel=1e-9, abs_tol=1e-12)


def test_oracle_isoweeknum_across_calendar_years() -> None:
    dates = [
        datetime.date(2015, 1, 1),
        datetime.date(2015, 12, 31),
        datetime.date(2016, 1, 1),
        datetime.date(2016, 2, 29),
        datetime.date(2016, 12, 31),
        datetime.date(2017, 1, 1),
        datetime.date(2018, 12, 31),
        datetime.date(2019, 12, 30),
        datetime.date(2019, 12, 31),
        datetime.date(2020, 1, 1),
        datetime.date(2020, 2, 29),
        datetime.date(2020, 12, 31),
        datetime.date(2021, 1, 1),
        datetime.date(2021, 1, 4),
        datetime.date(2022, 1, 1),
        datetime.date(2023, 1, 1),
        datetime.date(2024, 2, 29),
        datetime.date(2024, 12, 30),
        datetime.date(2024, 12, 31),
        datetime.date(2025, 1, 1),
        datetime.date(2026, 12, 31),
    ]
    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="ISO",
                header=False,
                data=[
                    [
                        d.isoformat(),
                        Formula(f"ISOWEEKNUM(DATE({d.year},{d.month},{d.day}))", None),
                    ]
                    for d in dates
                ],
            )
        ]
    )
    for d, row in zip(dates, wb["sheets"][0]["rows"], strict=True):
        expected_week = d.isocalendar().week
        assert _norm_val(row[1]) == expected_week, (
            f"ISOWEEKNUM({d.isoformat()}): expected {expected_week}, got {row[1]!r}"
        )


def test_oracle_encodeurl() -> None:
    samples = [
        "hello world",
        "a-b_c.d~e",
        "https://example.com/path?a=1&b=2#frag",
        "100% pure + simple/test",
        "café naïve 日本語",
        "",
    ]
    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="URL",
                header=False,
                data=[
                    [s, Formula(f"ENCODEURL(A{i + 1})", None)]
                    for i, s in enumerate(samples)
                ],
            )
        ]
    )
    for s, row in zip(samples, wb["sheets"][0]["rows"], strict=True):
        expected = urllib.parse.quote(s, safe="-_.~")
        assert _norm_val(row[1]) == expected, (
            f"ENCODEURL({s!r}): expected {expected!r}, got {row[1]!r}"
        )


def test_oracle_regex_and_redos_safety() -> None:
    cases: list[tuple[str, str, object]] = [
        ("test_match", 'REGEXTEST("Order #4821", "[0-9]{4}")', True),
        ("test_nomatch", 'REGEXTEST("Order #48", "[0-9]{4}")', False),
        ("test_case_sens", 'REGEXTEST("Hello", "hello", 0)', False),
        ("test_case_insens", 'REGEXTEST("Hello", "hello", 1)', True),
        ("test_invalid", 'REGEXTEST("abc", "[unclosed")', "#VALUE!"),
        ("extract_mode0", 'REGEXEXTRACT("a12 b34 c56", "[0-9]+", 0)', "12"),
        (
            "extract_mode1",
            'TEXTJOIN(",", TRUE, REGEXEXTRACT("a12 b34 c56", "[0-9]+", 1))',
            "12,34,56",
        ),
        (
            "extract_mode2",
            'TEXTJOIN("|", TRUE, REGEXEXTRACT("2025-07-19", '
            '"([0-9]{4})-([0-9]{2})-([0-9]{2})", 2))',
            "2025|07|19",
        ),
        ("extract_nomatch", 'REGEXEXTRACT("abcdef", "[0-9]+")', "#N/A"),
        ("extract_invalid", 'REGEXEXTRACT("abc", "(unclosed")', "#VALUE!"),
        ("extract_case_insens", 'REGEXEXTRACT("FooBar", "bar", 0, 1)', "Bar"),
        ("replace_all", 'REGEXREPLACE("a1 b2 c3", "[0-9]", "X", 0)', "aX bX cX"),
        ("replace_pos1", 'REGEXREPLACE("a1 b2 c3", "[0-9]", "X", 1)', "aX b2 c3"),
        ("replace_pos2", 'REGEXREPLACE("a1 b2 c3", "[0-9]", "X", 2)', "a1 bX c3"),
        ("replace_neg1", 'REGEXREPLACE("a1 b2 c3", "[0-9]", "X", -1)', "a1 b2 cX"),
        ("replace_neg2", 'REGEXREPLACE("a1 b2 c3", "[0-9]", "X", -2)', "a1 bX c3"),
        (
            "replace_backref",
            'REGEXREPLACE("2025-07-19", '
            '"([0-9]{4})-([0-9]{2})-([0-9]{2})", "$2/$3/$1")',
            "07/19/2025",
        ),
        (
            "replace_case_insens",
            'REGEXREPLACE("Cat cat CAT", "cat", "dog", 0, 1)',
            "dog dog dog",
        ),
        ("replace_invalid", 'REGEXREPLACE("abc", "[bad", "x")', "#VALUE!"),
    ]

    wb = supaxlsx.workbook.evaluate(
        [
            Sheet(
                name="Regex",
                header=False,
                data=[[cid, Formula(expr, None)] for cid, expr, _ in cases],
            )
        ]
    )
    for (cid, _, expected), row in zip(cases, wb["sheets"][0]["rows"], strict=True):
        got = _norm_val(row[1])
        assert got == expected, f"{cid}: expected {expected!r}, got {got!r}"

    # ReDoS safety guard: catastrophic backtracking pattern must finish in < 0.5s
    t0 = time.perf_counter()
    redos_res = _eval_single('REGEXTEST("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+)+$")')
    elapsed = time.perf_counter() - t0
    assert redos_res is False
    assert elapsed < 0.5, f"ReDoS pattern took {elapsed:.3f}s (limit < 0.5s)"


# =============================================================================
# 2. 120+ Hard Edge-Case TS <-> Rust Differential Parity Battery
# =============================================================================


def _build_hard_parity_workbook() -> dict[str, list[list[object]]]:
    data_sheet: list[list[object]] = [
        # A: nums, B: nums2, C: mixed (STDEVA/VARA), D: err_col, E: ties, F: bins
        [10, 12, 10, 10, 50, 15],
        [20, 25, True, "=1/0", 30, 35],
        [30, 28, "text", 30, 30, 55],
        [40, 42, False, 40, 20, None],
        [50, 55, 50, 50, 10, None],
        [60, 61, None, 60, 30, None],
        [70, 74, None, 70, None, None],
        [80, 82, None, 80, None, None],
    ]

    # Cashflows for XIRR/XNPV/MIRR
    fin_sheet: list[list[object]] = [
        ["=DATE(2024,1,1)", -10000, -5000],
        ["=DATE(2024,3,15)", 2750, 1500],
        ["=DATE(2024,8,1)", 4250, 2000],
        ["=DATE(2024,12,31)", 3250, 2500],
        ["=DATE(2025,4,1)", 2750, 1200],
    ]

    # 4x4 invertible (A1:D4), 4x4 singular (F1:I4), 2x3 (A6:C7), 3x2 (E6:F8)
    mat_sheet: list[list[object]] = [
        [2, 1, 0, 0, None, 1, 2, 3, 4],
        [1, 3, 1, 0, None, 2, 4, 6, 8],
        [0, 1, 4, 1, None, 3, 6, 9, 12],
        [0, 0, 1, 5, None, 4, 8, 12, 16],
        [None, None, None, None, None, None, None, None, None],
        [1, 2, 3, None, 7, 8, None, None, None],
        [4, 5, 6, None, 9, 10, None, None, None],
        [None, None, None, None, 11, 12, None, None, None],
    ]

    # Holidays sheet for NETWORKDAYS.INTL / WORKDAY.INTL (includes a Fri, Sat, Mon)
    hol_sheet: list[list[object]] = [
        ["=DATE(2024,1,1)"],  # Monday
        ["=DATE(2024,1,6)"],  # Saturday (weekend under standard mask)
        ["=DATE(2024,1,12)"],  # Friday (weekend under Fri-Sat mask)
    ]

    # Reference sheet for FORMULATEXT / ISFORMULA / implicit intersection
    ref_sheet: list[list[object]] = [
        [100, "=A1*2", 10, 20, 30],
        [200, "=@A1:A4", None, "=@C1:E1", None],
        [300, "=@A1:A4*10", None, None, None],
        [400, None, None, None, None],
        [None, "=@A1:A4", None, None, None],
    ]

    tests: list[list[object]] = [
        ["id", "result"],
        # --- Error propagation (8) ---
        ["err_stdev_prop", "=STDEV.S(Data!D1:D8)"],
        ["err_norm_prop", "=NORM.DIST(1/0,0,1,TRUE)"],
        ["err_xnpv_prop", "=XNPV(0.1,Data!D1:D5,Fin!A1:A5)"],
        ["err_bitand_prop", "=BITAND(1/0,3)"],
        ["err_regex_prop", '=REGEXTEST(1/0,"a")'],
        ["err_numval_prop", '=NUMBERVALUE(1/0,".",",")'],
        ["err_iferror_catch", '=IFERROR(1/0,"CAUGHT")'],
        ["err_agg_propagate", "=AGGREGATE(9,4,Data!D1:D8)"],
        # --- Financial (18) ---
        ["fin_xnpv_pos", "=XNPV(0.09,Fin!B1:B5,Fin!A1:A5)"],
        ["fin_xnpv_bad_rate", "=XNPV(-1.2,Fin!B1:B5,Fin!A1:A5)"],
        ["fin_xirr_std", "=XIRR(Fin!B1:B5,Fin!A1:A5)"],
        ["fin_xirr_second", "=XIRR(Fin!C1:C5,Fin!A1:A5)"],
        ["fin_xirr_no_sign_change", "=XIRR(Data!A1:A5,Fin!A1:A5)"],
        ["fin_mirr_std", "=MIRR(Fin!B1:B5,0.1,0.12)"],
        ["fin_mirr_all_pos", "=MIRR(Data!A1:A5,0.1,0.12)"],
        ["fin_ipmt_p1", "=IPMT(0.06/12,1,36,10000)"],
        ["fin_ipmt_p18_t1", "=IPMT(0.06/12,18,36,10000,0,1)"],
        ["fin_ppmt_p1", "=PPMT(0.06/12,1,36,10000)"],
        ["fin_ppmt_p18_t1", "=PPMT(0.06/12,18,36,10000,0,1)"],
        ["fin_cumipmt_t0", "=CUMIPMT(0.09/12,360,125000,1,12,0)"],
        ["fin_cumipmt_t1", "=CUMIPMT(0.09/12,360,125000,1,12,1)"],
        ["fin_cumprinc_t0", "=CUMPRINC(0.09/12,360,125000,1,12,0)"],
        ["fin_cumprinc_t1", "=CUMPRINC(0.09/12,360,125000,1,12,1)"],
        ["fin_db_partial", "=DB(1000000,100000,6,1,7)"],
        ["fin_ddb_custom", "=DDB(2400,300,10,2,1.5)"],
        ["fin_sln_syd", "=SLN(30000,7500,10)+SYD(30000,7500,10,1)"],
        # --- Date & Calendar (24) ---
        ["dt_yearfrac_b0", "=YEARFRAC(DATE(2020,1,31),DATE(2020,8,31),0)"],
        ["dt_yearfrac_b1", "=YEARFRAC(DATE(2020,1,31),DATE(2020,8,31),1)"],
        ["dt_yearfrac_b2", "=YEARFRAC(DATE(2020,1,31),DATE(2020,8,31),2)"],
        ["dt_yearfrac_b3", "=YEARFRAC(DATE(2020,1,31),DATE(2020,8,31),3)"],
        ["dt_yearfrac_b4", "=YEARFRAC(DATE(2020,1,31),DATE(2020,8,31),4)"],
        ["dt_yearfrac_leap_b1", "=YEARFRAC(DATE(2019,2,28),DATE(2020,2,29),1)"],
        ["dt_days360_feb29_us", "=DAYS360(DATE(2020,2,29),DATE(2020,3,31),FALSE)"],
        ["dt_days360_feb29_eu", "=DAYS360(DATE(2020,2,29),DATE(2020,3,31),TRUE)"],
        ["dt_days360_feb28_us", "=DAYS360(DATE(2021,2,28),DATE(2021,3,31),FALSE)"],
        [
            "dt_days360_jan31_feb28_us",
            "=DAYS360(DATE(2021,1,31),DATE(2021,2,28),FALSE)",
        ],
        ["dt_days360_jan31_feb28_eu", "=DAYS360(DATE(2021,1,31),DATE(2021,2,28),TRUE)"],
        ["dt_weeknum_1", "=WEEKNUM(DATE(2021,1,1),1)"],
        ["dt_weeknum_2", "=WEEKNUM(DATE(2021,1,1),2)"],
        ["dt_weeknum_11", "=WEEKNUM(DATE(2021,1,1),11)"],
        ["dt_weeknum_12", "=WEEKNUM(DATE(2021,1,1),12)"],
        ["dt_weeknum_13", "=WEEKNUM(DATE(2021,1,1),13)"],
        ["dt_weeknum_14", "=WEEKNUM(DATE(2021,1,1),14)"],
        ["dt_weeknum_15", "=WEEKNUM(DATE(2021,1,1),15)"],
        ["dt_weeknum_16", "=WEEKNUM(DATE(2021,1,1),16)"],
        ["dt_weeknum_17", "=WEEKNUM(DATE(2021,1,1),17)"],
        ["dt_weeknum_21", "=WEEKNUM(DATE(2021,1,1),21)"],
        [
            "dt_netdays_intl_all_wknd",
            '=NETWORKDAYS.INTL(DATE(2024,1,1),DATE(2024,1,15),"1111111")',
        ],
        [
            "dt_netdays_intl_custom",
            '=NETWORKDAYS.INTL(DATE(2024,1,1),DATE(2024,1,15),"0000110",Hol!A1:A3)',
        ],
        [
            "dt_netdays_intl_num7",
            "=NETWORKDAYS.INTL(DATE(2024,1,1),DATE(2024,1,15),7,Hol!A1:A3)",
        ],
        [
            "dt_workday_intl_all_wknd",
            '=WORKDAY.INTL(DATE(2024,1,1),5,"1111111")',
        ],
        [
            "dt_workday_intl_custom",
            '=WORKDAY.INTL(DATE(2024,1,1),5,"0000110",Hol!A1:A3)',
        ],
        [
            "dt_workday_intl_neg",
            '=WORKDAY.INTL(DATE(2024,1,15),-5,"0000110",Hol!A1:A3)',
        ],
        # --- Statistical (24) ---
        ["stat_stdeva", "=STDEVA(Data!C1:C5)"],
        ["stat_stdevpa", "=STDEVPA(Data!C1:C5)"],
        ["stat_vara", "=VARA(Data!C1:C5)"],
        ["stat_varpa", "=VARPA(Data!C1:C5)"],
        ["stat_pct_inc_0", "=PERCENTILE.INC(Data!A1:A8,0)"],
        ["stat_pct_inc_25", "=PERCENTILE.INC(Data!A1:A8,0.25)"],
        ["stat_pct_inc_err", "=PERCENTILE.INC(Data!A1:A8,1.1)"],
        ["stat_pct_exc_25", "=PERCENTILE.EXC(Data!A1:A8,0.25)"],
        ["stat_pct_exc_0_err", "=PERCENTILE.EXC(Data!A1:A8,0)"],
        ["stat_pct_exc_small_err", "=PERCENTILE.EXC(Data!A1:A5,0.05)"],
        ["stat_quart_inc_1", "=QUARTILE.INC(Data!A1:A8,1)"],
        ["stat_quart_inc_4", "=QUARTILE.INC(Data!A1:A8,4)"],
        ["stat_quart_exc_2", "=QUARTILE.EXC(Data!A1:A8,2)"],
        ["stat_quart_exc_0_err", "=QUARTILE.EXC(Data!A1:A8,0)"],
        ["stat_pctrank_inc_exact", "=PERCENTRANK.INC(Data!A1:A8,30)"],
        ["stat_pctrank_inc_interp", "=PERCENTRANK.INC(Data!A1:A8,35)"],
        ["stat_pctrank_exc_exact", "=PERCENTRANK.EXC(Data!A1:A8,30)"],
        ["stat_pctrank_oob", "=PERCENTRANK.INC(Data!A1:A8,999)"],
        ["stat_rank_eq_tie_desc", "=RANK.EQ(30,Data!E1:E6,0)"],
        ["stat_rank_avg_tie_desc", "=RANK.AVG(30,Data!E1:E6,0)"],
        ["stat_rank_avg_tie_asc", "=RANK.AVG(30,Data!E1:E6,1)"],
        ["stat_skew_ok", "=SKEW(Data!B1:B8)"],
        ["stat_skew_small_err", "=SKEW(Data!A1:A2)"],
        ["stat_kurt_ok", "=KURT(Data!B1:B8)"],
        ["stat_kurt_small_err", "=KURT(Data!A1:A3)"],
        [
            "stat_frequency",
            '=TEXTJOIN(",",TRUE,FREQUENCY(Data!A1:A8,Data!F1:F3))',
        ],
        # --- Matrix / Linear Algebra (7) ---
        ["mat_mmult_11", "=INDEX(MMULT(Mat!A6:C7,Mat!E6:F8),1,1)"],
        ["mat_mmult_22", "=INDEX(MMULT(Mat!A6:C7,Mat!E6:F8),2,2)"],
        ["mat_mmult_mismatch", "=MMULT(Mat!A6:C7,Mat!A6:C7)"],
        ["mat_mdeterm_4x4", "=MDETERM(Mat!A1:D4)"],
        ["mat_mdeterm_singular", "=MDETERM(Mat!F1:I4)"],
        ["mat_minverse_id_diag", "=INDEX(MMULT(Mat!A1:D4,MINVERSE(Mat!A1:D4)),1,1)"],
        ["mat_minverse_id_off", "=INDEX(MMULT(Mat!A1:D4,MINVERSE(Mat!A1:D4)),1,4)"],
        ["mat_minverse_singular", "=MINVERSE(Mat!F1:I4)"],
        # --- AGGREGATE fn 1..19 ignoring errors (option 6) (19) ---
        ["agg_1_avg", "=AGGREGATE(1,6,Data!D1:D8)"],
        ["agg_2_count", "=AGGREGATE(2,6,Data!D1:D8)"],
        ["agg_3_counta", "=AGGREGATE(3,6,Data!D1:D8)"],
        ["agg_4_max", "=AGGREGATE(4,6,Data!D1:D8)"],
        ["agg_5_min", "=AGGREGATE(5,6,Data!D1:D8)"],
        ["agg_6_prod", "=AGGREGATE(6,6,Data!D1:D5)"],
        ["agg_7_stdevs", "=AGGREGATE(7,6,Data!D1:D8)"],
        ["agg_8_stdevp", "=AGGREGATE(8,6,Data!D1:D8)"],
        ["agg_9_sum", "=AGGREGATE(9,6,Data!D1:D8)"],
        ["agg_10_vars", "=AGGREGATE(10,6,Data!D1:D8)"],
        ["agg_11_varp", "=AGGREGATE(11,6,Data!D1:D8)"],
        ["agg_12_median", "=AGGREGATE(12,6,Data!D1:D8)"],
        ["agg_13_mode", "=AGGREGATE(13,6,Data!E1:E6)"],
        ["agg_14_large", "=AGGREGATE(14,6,Data!D1:D8,2)"],
        ["agg_15_small", "=AGGREGATE(15,6,Data!D1:D8,2)"],
        ["agg_16_pct_inc", "=AGGREGATE(16,6,Data!D1:D8,0.5)"],
        ["agg_17_quart_inc", "=AGGREGATE(17,6,Data!D1:D8,1)"],
        ["agg_18_pct_exc", "=AGGREGATE(18,6,Data!D1:D8,0.5)"],
        ["agg_19_quart_exc", "=AGGREGATE(19,6,Data!D1:D8,2)"],
        # --- Engineering / Base / Roman / 48-bit Bitwise (18) ---
        ["eng_bin2dec_neg1", '=BIN2DEC("1111111111")'],
        ["eng_bin2dec_min", '=BIN2DEC("1000000000")'],
        ["eng_hex2dec_neg1", '=HEX2DEC("FFFFFFFFFF")'],
        ["eng_oct2dec_neg1", '=OCT2DEC("7777777777")'],
        ["eng_dec2bin_neg1", "=DEC2BIN(-1)"],
        ["eng_dec2hex_neg1", "=DEC2HEX(-1)"],
        ["eng_dec2oct_neg1", "=DEC2OCT(-1)"],
        ["eng_dec2hex_pad", "=DEC2HEX(255,4)"],
        ["eng_base_16", "=BASE(255,16,4)"],
        ["eng_base_36", "=BASE(1000,36)"],
        ["eng_decimal_36", '=DECIMAL("RS",36)'],
        ["eng_roman_std", "=ROMAN(1999)"],
        ["eng_roman_concise", "=ROMAN(499,4)"],
        ["eng_arabic_neg", '=ARABIC("-MCMXCIX")'],
        ["eng_bitand_48", "=BITAND(281474976710655,255)"],
        ["eng_bitor_xor", "=BITXOR(BITOR(12,10),6)"],
        ["eng_bitlshift_neg", "=BITLSHIFT(16,-2)"],
        ["eng_bitrshift_neg", "=BITRSHIFT(4,-2)"],
        ["eng_bitlshift_ovf", "=BITLSHIFT(1,48)"],
        # --- Dynamic Array & 365 (5) ---
        ["arr_wraprows", '=TEXTJOIN(",",FALSE,WRAPROWS(Data!A1:A5,2,"X"))'],
        ["arr_wrapcols", '=TEXTJOIN(",",FALSE,WRAPCOLS(Data!A1:A5,2,"X"))'],
        ["arr_expand", '=TEXTJOIN(",",FALSE,EXPAND(Data!A1:A2,2,2,0))'],
        ["arr_percentof", "=PERCENTOF(Data!A1:A2,Data!A1:A8)"],
        ["arr_percentof_scalar", "=PERCENTOF(Data!A1,Data!A1:A5)"],
        # --- Regex (6) ---
        ["rx_test_ci", '=REGEXTEST("SupaXLSX","xlsx",1)'],
        ["rx_extract_0", '=REGEXEXTRACT("v12.34.56","[0-9]+",0)'],
        ["rx_extract_1", '=TEXTJOIN("-",TRUE,REGEXEXTRACT("v12.34.56","[0-9]+",1))'],
        [
            "rx_extract_2",
            '=TEXTJOIN(":",TRUE,REGEXEXTRACT("key=val","([a-z]+)=([a-z]+)",2))',
        ],
        ["rx_replace_neg", '=REGEXREPLACE("a1 b2 c3","[0-9]","Z",-1)'],
        ["rx_replace_err", '=REGEXREPLACE("abc","[bad","Z")'],
        # --- Info / Text / Formatting (14) ---
        ["txt_address_abs", '=ADDRESS(2,3,1,TRUE,"My Sheet")'],
        ["txt_address_r1c1", "=ADDRESS(2,3,4,FALSE)"],
        ["txt_formulatext_ok", "=FORMULATEXT(Ref!B1)"],
        ["txt_formulatext_na", "=FORMULATEXT(Ref!A1)"],
        ["txt_isformula_t", "=ISFORMULA(Ref!B1)"],
        ["txt_isformula_f", "=ISFORMULA(Ref!A1)"],
        ["txt_numbervalue_eu", '=NUMBERVALUE("1.234,56",",",".")'],
        ["txt_numbervalue_pct", '=NUMBERVALUE("25%%")'],
        ["txt_dollar_pos", "=DOLLAR(1234.567,2)"],
        ["txt_dollar_neg", "=DOLLAR(-1234.567,0)"],
        ["txt_fixed_commas", "=FIXED(1234.567,1,FALSE)"],
        ["txt_fixed_nocomma", "=FIXED(1234.567,2,TRUE)"],
        ["txt_unichar_unicode", '=UNICODE(UNICHAR(128512))&":"&UNICHAR(65)'],
        ["txt_valuetotext_strict", '=VALUETOTEXT("hi",1)'],
        ["txt_arraytotext_strict", "=ARRAYTOTEXT(Data!A1:A3,1)"],
        # --- Implicit @ intersection (4) ---
        ["at_row_hit", "=Ref!B2"],
        ["at_col_hit", "=Ref!D2"],
        ["at_row_arith", "=Ref!B3"],
        ["at_row_miss", "=Ref!B5"],
    ]

    return {
        "Data": data_sheet,
        "Fin": fin_sheet,
        "Mat": mat_sheet,
        "Hol": hol_sheet,
        "Ref": ref_sheet,
        "Tests": tests,
    }


def test_120_plus_hard_edge_case_ts_rust_differential_parity() -> None:
    sheets_map = _build_hard_parity_workbook()
    assert len(sheets_map["Tests"]) - 1 >= 120

    # 1. Evaluate in Rust/Python
    py_sheets = [
        Sheet(
            name=name,
            header=False,
            data=[
                [
                    Formula(cell[1:], None)
                    if isinstance(cell, str) and cell.startswith("=")
                    else cell
                    for cell in row
                ]
                for row in rows
            ],
        )
        for name, rows in sheets_map.items()
    ]
    py_wb = supaxlsx.workbook.evaluate(py_sheets)
    py_tests = next(s["rows"] for s in py_wb["sheets"] if s["name"] == "Tests")

    # 2. Evaluate identical workbook in TypeScript engine via Bun
    ts_script = """
    import { workbook } from "./src/sync.ts";
    const raw = await new Response(Bun.stdin.stream()).text();
    const sheetsMap = JSON.parse(raw);
    const supaSheets = Object.entries(sheetsMap).map(([name, rows]) => ({
      name,
      header: false,
      data: rows.map((row) =>
        row.map((cell) =>
          typeof cell === "string" && cell.startsWith("=")
            ? { formula: cell.slice(1), value: null }
            : cell,
        ),
      ),
    }));
    const wb = workbook.evaluate(supaSheets);
    const tRows = wb.sheets.find((s) => s.name === "Tests").rows;
    const out = tRows.slice(1).map(([id, val]) => [
      id,
      val && typeof val === "object" && "value" in val ? val.value : val,
    ]);
    process.stdout.write(JSON.stringify(out));
    """
    proc = subprocess.run(
        ["bun", "-e", ts_script],
        cwd=REPO_ROOT / "ts",
        input=json.dumps(sheets_map),
        check=True,
        capture_output=True,
        text=True,
    )
    ts_pairs = json.loads(proc.stdout)
    assert len(ts_pairs) == len(py_tests) - 1

    for (tid, ts_val), py_row in zip(ts_pairs, py_tests[1:], strict=True):
        assert py_row[0] == tid
        py_val = _norm_val(py_row[1])
        if isinstance(py_val, bool) or isinstance(ts_val, bool):
            assert py_val is ts_val, (
                f"Bool mismatch on {tid}: py={py_val!r} ts={ts_val!r}"
            )
        elif isinstance(py_val, (int, float)) and isinstance(ts_val, (int, float)):
            tol = max(1e-9, abs(float(ts_val)) * 1e-8)
            assert abs(float(py_val) - float(ts_val)) <= tol, (
                f"Float mismatch on {tid}: py={py_val!r} ts={ts_val!r}"
            )
        else:
            assert py_val == ts_val, (
                f"Value mismatch on {tid}: py={py_val!r} ts={ts_val!r}"
            )


# =============================================================================
# 3. Structured Excel Table OOXML Torture
# =============================================================================


def _build_two_table_xlsx() -> bytes:
    bio = BytesIO()
    ct = "application/vnd.openxmlformats-"
    rt = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
    ss_ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"

    with zipfile.ZipFile(bio, "w") as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            f'<Default Extension="rels" ContentType="{ct}package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.sheet.main+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.worksheet+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet2.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.worksheet+xml"/>'
            f'<Override PartName="/xl/tables/table1.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.table+xml"/>'
            f'<Override PartName="/xl/tables/table2.xml" ContentType="{ct}'
            'officedocument.spreadsheetml.table+xml"/>'
            "</Types>",
        )
        zf.writestr(
            "_rels/.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/officeDocument" '
            'Target="xl/workbook.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/worksheet" '
            'Target="worksheets/sheet1.xml"/>'
            f'<Relationship Id="rId2" Type="{rt}/worksheet" '
            'Target="worksheets/sheet2.xml"/>'
            "</Relationships>",
        )
        zf.writestr(
            "xl/workbook.xml",
            f'<?xml version="1.0"?><workbook xmlns="{ss_ns}" xmlns:r="{rt}">'
            "<sheets>"
            '<sheet name="Sales" sheetId="1" r:id="rId1"/>'
            '<sheet name="Taxes" sheetId="2" r:id="rId2"/>'
            "</sheets></workbook>",
        )
        zf.writestr(
            "xl/worksheets/_rels/sheet1.xml.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/table" '
            'Target="../tables/table1.xml"/></Relationships>',
        )
        zf.writestr(
            "xl/worksheets/_rels/sheet2.xml.rels",
            f'<?xml version="1.0"?><Relationships xmlns="{rel_ns}">'
            f'<Relationship Id="rId1" Type="{rt}/table" '
            'Target="../tables/table2.xml"/></Relationships>',
        )
        # Table 1: SalesTable with totalsRowCount="1" and spaced column "Unit Price"
        zf.writestr(
            "xl/tables/table1.xml",
            f'<?xml version="1.0"?><table xmlns="{ss_ns}" id="1" name="SalesTable" '
            'displayName="SalesTable" ref="A1:D5" '
            'headerRowCount="1" totalsRowCount="1">'
            '<tableColumns count="4">'
            '<tableColumn id="1" name="Item"/>'
            '<tableColumn id="2" name="Qty"/>'
            '<tableColumn id="3" name="Unit Price"/>'
            '<tableColumn id="4" name="Total"/>'
            "</tableColumns></table>",
        )
        # Table 2: TaxTable with totalsRowCount="0"
        zf.writestr(
            "xl/tables/table2.xml",
            f'<?xml version="1.0"?><table xmlns="{ss_ns}" id="2" name="TaxTable" '
            'displayName="TaxTable" ref="A1:C4" headerRowCount="1" totalsRowCount="0">'
            '<tableColumns count="3">'
            '<tableColumn id="1" name="Code"/>'
            '<tableColumn id="2" name="Rate"/>'
            '<tableColumn id="3" name="TaxAmt"/>'
            "</tableColumns></table>",
        )
        # Sheet 1: Sales
        zf.writestr(
            "xl/worksheets/sheet1.xml",
            f'<?xml version="1.0"?><worksheet xmlns="{ss_ns}" xmlns:r="{rt}">'
            "<sheetData>"
            '<row r="1">'
            '<c r="A1" t="inlineStr"><is><t>Item</t></is></c>'
            '<c r="B1" t="inlineStr"><is><t>Qty</t></is></c>'
            '<c r="C1" t="inlineStr"><is><t>Unit Price</t></is></c>'
            '<c r="D1" t="inlineStr"><is><t>Total</t></is></c>'
            '<c r="F1"><f>SUM(salestable[total])</f></c>'
            "</row>"
            '<row r="2">'
            '<c r="A2" t="inlineStr"><is><t>Widget</t></is></c>'
            '<c r="B2"><v>4</v></c>'
            '<c r="C2"><v>2.5</v></c>'
            '<c r="D2"><f>[@Qty]*[@[Unit Price]]</f></c>'
            '<c r="F2"><f>SalesTable[[#Headers],[Unit Price]]</f></c>'
            "</row>"
            '<row r="3">'
            '<c r="A3" t="inlineStr"><is><t>Gadget</t></is></c>'
            '<c r="B3"><v>5</v></c>'
            '<c r="C3"><v>3</v></c>'
            '<c r="D3"><f>[@Qty]*[@[Unit Price]]</f></c>'
            '<c r="E3"><f>SalesTable[[#This Row],[Unit Price]]</f></c>'
            '<c r="F3"><f>SUM(SalesTable[[#Data],[Total]])</f></c>'
            "</row>"
            '<row r="4">'
            '<c r="A4" t="inlineStr"><is><t>Gizmo</t></is></c>'
            '<c r="B4"><v>2</v></c>'
            '<c r="C4"><v>10</v></c>'
            '<c r="D4"><f>[@Qty]*[@[Unit Price]]</f></c>'
            '<c r="F4"><f>SalesTable[[#Totals],[Total]]</f></c>'
            "</row>"
            '<row r="5">'
            '<c r="A5" t="inlineStr"><is><t>Grand Total</t></is></c>'
            '<c r="B5"><f>SUM(SalesTable[Qty])</f></c>'
            '<c r="D5"><f>SUM(SalesTable[Total])</f></c>'
            '<c r="E5"><f>COUNTA(SalesTable[[#All],[Item]])</f></c>'
            '<c r="F5"><f>SUM(SalesTable[[Qty]:[Total]])</f></c>'
            "</row>"
            "</sheetData>"
            '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
            "</worksheet>",
        )
        # Sheet 2: Taxes (cross-sheet structured refs + TaxTable with no totals row)
        zf.writestr(
            "xl/worksheets/sheet2.xml",
            f'<?xml version="1.0"?><worksheet xmlns="{ss_ns}" xmlns:r="{rt}">'
            "<sheetData>"
            '<row r="1">'
            '<c r="A1" t="inlineStr"><is><t>Code</t></is></c>'
            '<c r="B1" t="inlineStr"><is><t>Rate</t></is></c>'
            '<c r="C1" t="inlineStr"><is><t>TaxAmt</t></is></c>'
            '<c r="E1"><f>SUM(SalesTable[Total])</f></c>'
            "</row>"
            '<row r="2">'
            '<c r="A2" t="inlineStr"><is><t>STD</t></is></c>'
            '<c r="B2"><v>0.1</v></c>'
            '<c r="C2"><f>SUM(SalesTable[Total])*[@Rate]</f></c>'
            "</row>"
            '<row r="3">'
            '<c r="A3" t="inlineStr"><is><t>RED</t></is></c>'
            '<c r="B3"><v>0.05</v></c>'
            '<c r="C3"><f>SUM(SalesTable[Total])*[@Rate]</f></c>'
            '<c r="E3"><f>SUM(TaxTable[Rate])</f></c>'
            "</row>"
            '<row r="4">'
            '<c r="A4" t="inlineStr"><is><t>ZERO</t></is></c>'
            '<c r="B4"><v>0</v></c>'
            '<c r="C4"><f>SUM(SalesTable[Total])*[@Rate]</f></c>'
            '<c r="E4"><f>COUNTA(TaxTable[[#All],[Code]])</f></c>'
            "</row>"
            "</sheetData>"
            '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
            "</worksheet>",
        )

    return bio.getvalue()


def test_structured_excel_tables_ooxml_torture_and_writeback() -> None:
    xlsx_bytes = _build_two_table_xlsx()
    eng = FormulaEngine(xlsx_bytes)

    # Initial evaluation on Sales:
    # Row 2: 4 * 2.5 = 10.0; Row 3: 5 * 3 = 15.0; Row 4: 2 * 10 = 20.0 -> Total = 45.0
    _assert_close(eng.get_cell("Sales", 1, 3), 10.0)
    _assert_close(eng.get_cell("Sales", 2, 3), 15.0)
    _assert_close(eng.get_cell("Sales", 3, 3), 20.0)
    _assert_close(eng.get_cell("Sales", 4, 1), 11.0)  # SUM(SalesTable[Qty])
    _assert_close(eng.get_cell("Sales", 4, 3), 45.0)  # SUM(SalesTable[Total])
    _assert_close(
        eng.get_cell("Sales", 0, 5), 45.0
    )  # case-insensitive salestable[total]
    assert eng.get_cell("Sales", 1, 5) == "Unit Price"  # #Headers
    _assert_close(eng.get_cell("Sales", 2, 4), 3.0)  # #This Row
    _assert_close(eng.get_cell("Sales", 2, 5), 45.0)  # #Data
    _assert_close(eng.get_cell("Sales", 3, 5), 45.0)  # #Totals
    _assert_close(
        eng.get_cell("Sales", 4, 4), 5.0
    )  # #All (1 header + 3 data + 1 total)
    # Multi-column slice [[Qty]:[Total]] = Qty(11) + Unit Price(15.5) + Total(45) = 71.5
    _assert_close(eng.get_cell("Sales", 4, 5), 71.5)

    # Cross-sheet structured references on Taxes
    _assert_close(eng.get_cell("Taxes", 0, 4), 45.0)  # SUM(SalesTable[Total])
    _assert_close(eng.get_cell("Taxes", 1, 2), 4.5)  # 45.0 * 0.1
    _assert_close(eng.get_cell("Taxes", 2, 2), 2.25)  # 45.0 * 0.05
    _assert_close(eng.get_cell("Taxes", 2, 4), 0.15)  # SUM(TaxTable[Rate])
    _assert_close(eng.get_cell("Taxes", 3, 4), 4.0)  # COUNTA(TaxTable[[#All],[Code]])

    # Incremental propagation: Widget Qty 4 -> 10 (+6 * 2.5 = +15 -> Total 60)
    eng.set_cell("Sales", 1, 1, 10)
    _assert_close(eng.get_cell("Sales", 1, 3), 25.0)
    _assert_close(eng.get_cell("Sales", 4, 1), 17.0)
    _assert_close(eng.get_cell("Sales", 4, 3), 60.0)
    _assert_close(eng.get_cell("Sales", 0, 5), 60.0)
    _assert_close(eng.get_cell("Sales", 3, 5), 60.0)
    # Multi-column slice updates: Qty(17) + Unit Price(15.5) + Total(60) = 92.5
    _assert_close(eng.get_cell("Sales", 4, 5), 92.5)
    # Cross-sheet Taxes sheet updates automatically
    _assert_close(eng.get_cell("Taxes", 0, 4), 60.0)
    _assert_close(eng.get_cell("Taxes", 1, 2), 6.0)
    _assert_close(eng.get_cell("Taxes", 2, 2), 3.0)

    # Cached <v> write-back verified by openpyxl (data_only=True) and calamine
    rebuilt = eng.to_bytes()
    assert zipfile.ZipFile(BytesIO(rebuilt)).testzip() is None

    ox = openpyxl.load_workbook(BytesIO(rebuilt), data_only=True)
    ws_sales = ox["Sales"]
    ws_taxes = ox["Taxes"]
    _assert_close(ws_sales["D2"].value, 25.0)
    _assert_close(ws_sales["D5"].value, 60.0)
    _assert_close(ws_sales["F1"].value, 60.0)
    _assert_close(ws_sales["F5"].value, 92.5)
    assert ws_sales["F2"].value == "Unit Price"
    _assert_close(ws_taxes["E1"].value, 60.0)
    _assert_close(ws_taxes["C2"].value, 6.0)
    _assert_close(ws_taxes["C3"].value, 3.0)

    cal = CalamineWorkbook.from_object(BytesIO(rebuilt))
    cal_sales = cal.get_sheet_by_name("Sales").to_python()
    cal_taxes = cal.get_sheet_by_name("Taxes").to_python()
    _assert_close(cal_sales[1][3], 25.0)
    _assert_close(cal_sales[4][3], 60.0)
    _assert_close(cal_sales[0][5], 60.0)
    _assert_close(cal_sales[4][5], 92.5)
    assert cal_sales[1][5] == "Unit Price"
    _assert_close(cal_taxes[0][4], 60.0)
    _assert_close(cal_taxes[1][2], 6.0)
    _assert_close(cal_taxes[2][2], 3.0)


# =============================================================================
# 4. Concurrent Free-Threaded & Scale Stress Test (2,000-row multi-sheet DAG)
# =============================================================================


def _build_2k_stress_sheets() -> list[Sheet]:
    n_rows = 2000
    market_rows: list[list[object]] = [
        ["txn_id", "x", "y", "cashflow", "valid_id", "let_score"]
    ]
    for i in range(n_rows):
        r = i + 2
        txn_id = f"BAD-{i:04d}" if i % 100 == 0 else f"TXN-{i:04d}"
        x_val = float((i % 97) + 1)
        y_val = 2.5 * x_val + float((i % 13) - 6)
        cf_val: object = Formula("1/0", None) if i % 200 == 0 else float((i % 50) + 10)
        market_rows.append(
            [
                txn_id,
                x_val,
                y_val,
                cf_val,
                Formula(f'REGEXTEST(A{r},"^TXN-[0-9]{{4}}$")', None),
                Formula(f"LET(sq,LAMBDA(v,v*v),sq(B{r})+C{r})", None),
            ]
        )

    cf_rows: list[list[object]] = [
        ["Rate", 0.08],
        [Formula("DATE(2024,1,1)", None), -10000.0],
        [Formula("DATE(2024,4,1)", None), 2600.0],
        [Formula("DATE(2024,7,1)", None), 3100.0],
        [Formula("DATE(2024,10,1)", None), 3300.0],
        [Formula("DATE(2025,1,1)", None), 3600.0],
    ]

    summary_rows: list[list[object]] = [
        ["xnpv", Formula("XNPV(Cashflows!B1,Cashflows!B2:B6,Cashflows!A2:A6)", None)],
        ["xirr", Formula("XIRR(Cashflows!B2:B6,Cashflows!A2:A6)", None)],
        ["stdev_s", Formula(f"STDEV.S(Market!B2:B{n_rows + 1})", None)],
        ["pct95", Formula(f"PERCENTILE.INC(Market!C2:C{n_rows + 1},0.95)", None)],
        [
            "correl",
            Formula(f"CORREL(Market!B2:B{n_rows + 1},Market!C2:C{n_rows + 1})", None),
        ],
        [
            "slope",
            Formula(f"SLOPE(Market!C2:C{n_rows + 1},Market!B2:B{n_rows + 1})", None),
        ],
        ["agg_sum_no_err", Formula(f"AGGREGATE(9,6,Market!D2:D{n_rows + 1})", None)],
        ["valid_regex_cnt", Formula(f"COUNTIF(Market!E2:E{n_rows + 1},TRUE)", None)],
        ["let_score_sum", Formula(f"SUM(Market!F2:F{n_rows + 1})", None)],
        ["wraprows_sum", Formula("SUM(WRAPROWS(Market!B2:B13,3,0))", None)],
    ]

    return [
        Sheet(name="Market", header=False, data=market_rows),
        Sheet(name="Cashflows", header=False, data=cf_rows),
        Sheet(name="Summary", header=False, data=summary_rows),
    ]


def test_concurrent_free_threaded_2k_dag_and_incremental_stress() -> None:
    sheets = _build_2k_stress_sheets()

    def _run_worker(_: int) -> dict[str, object]:
        wb = supaxlsx.workbook.evaluate(sheets)
        summary = next(s["rows"] for s in wb["sheets"] if s["name"] == "Summary")
        return {str(row[0]): _norm_val(row[1]) for row in summary}

    with ThreadPoolExecutor(max_workers=4) as pool:
        thread_results = list(pool.map(_run_worker, range(4)))

    baseline = thread_results[0]
    for tidx, res in enumerate(thread_results[1:], start=1):
        assert res == baseline, (
            f"Thread {tidx} diverged from thread 0: {res} != {baseline}"
        )

    # Sanity-check key oracle values on the 2,000-row dataset
    xs = [float((i % 97) + 1) for i in range(2000)]
    ys = [2.5 * x + float((i % 13) - 6) for i, x in enumerate(xs)]
    expected_agg_sum = sum(float((i % 50) + 10) for i in range(2000) if i % 200 != 0)
    expected_let_sum = sum(x * x + y for x, y in zip(xs, ys, strict=True))

    _assert_close(baseline["stdev_s"], statistics.stdev(xs), rel=1e-9)
    _assert_close(baseline["correl"], statistics.correlation(xs, ys), rel=1e-9)
    _assert_close(
        baseline["slope"],
        statistics.linear_regression(xs, ys).slope,
        rel=1e-9,
    )
    _assert_close(baseline["agg_sum_no_err"], expected_agg_sum, rel=1e-9)
    _assert_close(baseline["valid_regex_cnt"], 1980.0)
    _assert_close(baseline["let_score_sum"], expected_let_sum, rel=1e-9)
    _assert_close(baseline["wraprows_sum"], sum(xs[:12]), rel=1e-9)
    assert isinstance(baseline["xnpv"], (int, float)) and float(baseline["xnpv"]) > 0.0
    assert (
        isinstance(baseline["xirr"], (int, float))
        and 0.1 < float(baseline["xirr"]) < 1.0
    )

    # Incremental set_cell propagation & latency budget
    eng = FormulaEngine(sheets)
    old_xnpv = _as_float(eng.get_cell("Summary", 0, 1))
    old_let_sum = _as_float(eng.get_cell("Summary", 8, 1))
    old_wrap_sum = _as_float(eng.get_cell("Summary", 9, 1))

    budget_s = 0.1 if os.environ.get("CI") else 0.02

    # 1) Change discount rate -> XNPV drops when discount rate rises
    t0 = time.perf_counter()
    eng.set_cell("Cashflows", 0, 1, 0.15)
    dt_rate = time.perf_counter() - t0
    new_xnpv = _as_float(eng.get_cell("Summary", 0, 1))
    assert new_xnpv < old_xnpv
    assert dt_rate < budget_s, (
        f"Rate set_cell took {dt_rate:.4f}s (budget < {budget_s}s)"
    )

    # 2) Change Market!B2 from 1.0 -> 11.0 (+10 -> sq increases by 121 - 1 = 120)
    t1 = time.perf_counter()
    eng.set_cell("Market", 1, 1, 11.0)
    dt_cell = time.perf_counter() - t1
    _assert_close(eng.get_cell("Summary", 8, 1), old_let_sum + 120.0, rel=1e-9)
    _assert_close(eng.get_cell("Summary", 9, 1), old_wrap_sum + 10.0, rel=1e-9)
    assert dt_cell < budget_s, (
        f"Market set_cell took {dt_cell:.4f}s (budget < {budget_s}s)"
    )
