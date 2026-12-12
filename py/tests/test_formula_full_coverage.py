from __future__ import annotations

import cmath
import json
import math
import re
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

import pytest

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
    actual: object, expected: float, *, rel: float = 1e-8, abs_tol: float = 1e-9
) -> None:
    assert _as_float(actual) == pytest.approx(expected, rel=rel, abs=abs_tol)


_COMPLEX_SPLIT_RE = re.compile(
    r"^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)?"
    r"([+-]?(?:\d+(?:\.\d*)?|\.\d+)?(?:[eE][+-]?\d+)?)[ij]\s*$"
)


def _parse_complex(v: object) -> complex:
    norm = _norm_val(v)
    if isinstance(norm, (int, float)) and not isinstance(norm, bool):
        return complex(float(norm), 0.0)
    assert isinstance(norm, str), f"Expected complex string or number, got {norm!r}"
    s = norm.strip()
    if s.endswith(("i", "j")):
        m = _COMPLEX_SPLIT_RE.match(s)
        assert m is not None, f"Could not parse Excel complex string: {norm!r}"
        real_part = float(m.group(1)) if m.group(1) else 0.0
        imag_str = m.group(2)
        if imag_str in ("", "+"):
            imag_part = 1.0
        elif imag_str == "-":
            imag_part = -1.0
        else:
            imag_part = float(imag_str)
        return complex(real_part, imag_part)
    return complex(float(s), 0.0)


def _assert_complex_close(
    actual: object, expected: complex, *, rel: float = 1e-7, abs_tol: float = 1e-8
) -> None:
    got = _parse_complex(actual)
    assert got.real == pytest.approx(expected.real, rel=rel, abs=abs_tol), (
        f"Real mismatch: got {got!r}, expected {expected!r} (raw={actual!r})"
    )
    assert got.imag == pytest.approx(expected.imag, rel=rel, abs=abs_tol), (
        f"Imag mismatch: got {got!r}, expected {expected!r} (raw={actual!r})"
    )


def _eval_batch(
    cases: list[tuple[str, str]],
    extra_sheets: list[Sheet] | None = None,
) -> dict[str, object]:
    sheets: list[Sheet] = list(extra_sheets or [])
    sheets.append(
        Sheet(
            name="Out",
            header=False,
            data=[[cid, Formula(expr, None)] for cid, expr in cases],
        )
    )
    wb = supaxlsx.workbook.evaluate(sheets)
    out_rows = next(s["rows"] for s in wb["sheets"] if s["name"] == "Out")
    return {str(row[0]): _norm_val(row[1]) for row in out_rows}


# =============================================================================
# 1. Python Stdlib Mathematical & Complex Oracle Suite
# =============================================================================


def test_oracle_gamma_erf_normal_fisher_and_summary_stats() -> None:
    nd0 = statistics.NormalDist(0.0, 1.0)
    z_sample = [3.0, 6.0, 7.0, 8.0, 6.0, 5.0, 4.0, 2.0, 1.0, 9.0]
    skew_xs = [3.0, 4.0, 5.0, 2.0, 3.0, 4.0, 5.0, 6.0, 4.0, 7.0]
    prob_xs = [0.0, 1.0, 2.0, 3.0]
    prob_ps = [0.2, 0.3, 0.1, 0.4]

    data_rows: list[list[object]] = []
    for i in range(len(z_sample)):
        px: object = prob_xs[i] if i < len(prob_xs) else None
        pp: object = prob_ps[i] if i < len(prob_ps) else None
        data_rows.append([z_sample[i], skew_xs[i], px, pp])

    cases: list[tuple[str, str]] = [
        # GAMMA / GAMMALN / GAMMALN.PRECISE
        ("gamma_half", "GAMMA(0.5)"),
        ("gamma_2_5", "GAMMA(2.5)"),
        ("gamma_5", "GAMMA(5)"),
        ("gamma_neg_half", "GAMMA(-0.5)"),
        ("gamma_zero_err", "GAMMA(0)"),
        ("gamma_neg_int_err", "GAMMA(-2)"),
        ("gammaln_half", "GAMMALN(0.5)"),
        ("gammaln_10", "GAMMALN(10)"),
        ("gammaln_precise_50", "GAMMALN.PRECISE(50)"),
        ("gammaln_err", "GAMMALN(0)"),
        # ERF / ERF.PRECISE / ERFC / ERFC.PRECISE
        ("erf_0", "ERF(0)"),
        ("erf_1", "ERF(1)"),
        ("erf_neg", "ERF(-0.75)"),
        ("erf_bounds", "ERF(0.5,1.5)"),
        ("erf_precise", "ERF.PRECISE(1.25)"),
        ("erfc_0", "ERFC(0)"),
        ("erfc_1", "ERFC(1)"),
        ("erfc_precise_neg", "ERFC.PRECISE(-0.5)"),
        # PHI / GAUSS / FISHER / FISHERINV
        ("phi_0", "PHI(0)"),
        ("phi_1_5", "PHI(1.5)"),
        ("phi_neg2", "PHI(-2)"),
        ("gauss_0", "GAUSS(0)"),
        ("gauss_2", "GAUSS(2)"),
        ("gauss_neg1", "GAUSS(-1)"),
        ("fisher_0_75", "FISHER(0.75)"),
        ("fisher_neg0_4", "FISHER(-0.4)"),
        ("fisher_err", "FISHER(1)"),
        ("fisherinv_0_97", "FISHERINV(0.9729550745276566)"),
        ("fisherinv_neg", "FISHERINV(-0.5)"),
        # CONFIDENCE / CONFIDENCE.NORM
        ("conf_legacy", "CONFIDENCE(0.05,2.5,50)"),
        ("conf_norm", "CONFIDENCE.NORM(0.01,10,100)"),
        ("conf_err", "CONFIDENCE.NORM(0,10,100)"),
        # Z.TEST / ZTEST
        ("ztest_known_sigma", "Z.TEST(Data!A1:A10,4,2.5)"),
        ("ztest_sample_sigma", "Z.TEST(Data!A1:A10,4)"),
        ("ztest_legacy", "ZTEST(Data!A1:A10,4,2.5)"),
        # PROB
        ("prob_single", "PROB(Data!C1:C4,Data!D1:D4,2)"),
        ("prob_range", "PROB(Data!C1:C4,Data!D1:D4,1,3)"),
        # SKEW.P
        ("skew_p", "SKEW.P(Data!B1:B10)"),
        ("skew_p_err", "SKEW.P(Data!B1:B2)"),
    ]

    res = _eval_batch(cases, [Sheet(name="Data", header=False, data=data_rows)])

    _assert_close(res["gamma_half"], math.gamma(0.5))
    _assert_close(res["gamma_2_5"], math.gamma(2.5))
    _assert_close(res["gamma_5"], math.gamma(5.0))
    _assert_close(res["gamma_neg_half"], math.gamma(-0.5))
    assert res["gamma_zero_err"] == "#NUM!"
    assert res["gamma_neg_int_err"] == "#NUM!"
    _assert_close(res["gammaln_half"], math.lgamma(0.5))
    _assert_close(res["gammaln_10"], math.lgamma(10.0))
    _assert_close(res["gammaln_precise_50"], math.lgamma(50.0))
    assert res["gammaln_err"] == "#NUM!"

    _assert_close(res["erf_0"], math.erf(0.0))
    _assert_close(res["erf_1"], math.erf(1.0))
    _assert_close(res["erf_neg"], math.erf(-0.75))
    _assert_close(res["erf_bounds"], math.erf(1.5) - math.erf(0.5))
    _assert_close(res["erf_precise"], math.erf(1.25))
    _assert_close(res["erfc_0"], math.erfc(0.0))
    _assert_close(res["erfc_1"], math.erfc(1.0))
    _assert_close(res["erfc_precise_neg"], math.erfc(-0.5))

    _assert_close(res["phi_0"], nd0.pdf(0.0))
    _assert_close(res["phi_1_5"], nd0.pdf(1.5))
    _assert_close(res["phi_neg2"], nd0.pdf(-2.0))
    _assert_close(res["gauss_0"], nd0.cdf(0.0) - 0.5)
    _assert_close(res["gauss_2"], nd0.cdf(2.0) - 0.5)
    _assert_close(res["gauss_neg1"], nd0.cdf(-1.0) - 0.5)

    _assert_close(res["fisher_0_75"], math.atanh(0.75))
    _assert_close(res["fisher_neg0_4"], math.atanh(-0.4))
    assert res["fisher_err"] == "#NUM!"
    _assert_close(res["fisherinv_0_97"], math.tanh(0.9729550745276566))
    _assert_close(res["fisherinv_neg"], math.tanh(-0.5))

    _assert_close(
        res["conf_legacy"], nd0.inv_cdf(1.0 - 0.05 / 2.0) * 2.5 / math.sqrt(50.0)
    )
    _assert_close(
        res["conf_norm"], nd0.inv_cdf(1.0 - 0.01 / 2.0) * 10.0 / math.sqrt(100.0)
    )
    assert res["conf_err"] == "#NUM!"

    mean_z = statistics.mean(z_sample)
    sd_z = statistics.stdev(z_sample)
    z_known = (mean_z - 4.0) / (2.5 / math.sqrt(len(z_sample)))
    z_samp = (mean_z - 4.0) / (sd_z / math.sqrt(len(z_sample)))
    _assert_close(res["ztest_known_sigma"], 1.0 - nd0.cdf(z_known), rel=1e-7)
    _assert_close(res["ztest_sample_sigma"], 1.0 - nd0.cdf(z_samp), rel=1e-7)
    _assert_close(res["ztest_legacy"], 1.0 - nd0.cdf(z_known), rel=1e-7)

    _assert_close(res["prob_single"], 0.1)
    _assert_close(res["prob_range"], 0.8)

    mu_s = statistics.mean(skew_xs)
    sd_p = statistics.pstdev(skew_xs)
    expected_skew_p = sum(((x - mu_s) / sd_p) ** 3 for x in skew_xs) / len(skew_xs)
    _assert_close(res["skew_p"], expected_skew_p)
    assert res["skew_p_err"] == "#DIV/0!"


def test_oracle_discrete_and_closed_form_continuous_distributions() -> None:
    nd_ln = statistics.NormalDist(3.5, 1.2)
    cases: list[tuple[str, str]] = [
        # BINOM.DIST / BINOMDIST / BINOM.DIST.RANGE / BINOM.INV / CRITBINOM
        ("binom_pmf", "BINOM.DIST(6,10,0.5,FALSE)"),
        ("binom_cdf", "BINOM.DIST(6,10,0.5,TRUE)"),
        ("binom_legacy", "BINOMDIST(6,10,0.5,FALSE)"),
        ("binom_range_single", "BINOM.DIST.RANGE(10,0.4,3)"),
        ("binom_range_span", "BINOM.DIST.RANGE(10,0.4,3,7)"),
        ("binom_inv", "BINOM.INV(10,0.5,0.75)"),
        ("critbinom", "CRITBINOM(10,0.5,0.75)"),
        # NEGBINOM.DIST / NEGBINOMDIST
        ("negbinom_pmf", "NEGBINOM.DIST(10,5,0.25,FALSE)"),
        ("negbinom_cdf", "NEGBINOM.DIST(10,5,0.25,TRUE)"),
        ("negbinom_legacy", "NEGBINOMDIST(10,5,0.25)"),
        # HYPGEOM.DIST / HYPGEOMDIST
        ("hypgeom_pmf", "HYPGEOM.DIST(1,4,8,20,FALSE)"),
        ("hypgeom_cdf", "HYPGEOM.DIST(2,4,8,20,TRUE)"),
        ("hypgeom_legacy", "HYPGEOMDIST(1,4,8,20)"),
        # POISSON.DIST / POISSON
        ("poisson_pmf", "POISSON.DIST(2,5,FALSE)"),
        ("poisson_cdf", "POISSON.DIST(2,5,TRUE)"),
        ("poisson_legacy", "POISSON(2,5,TRUE)"),
        # EXPON.DIST / EXPONDIST
        ("expon_pdf", "EXPON.DIST(0.2,10,FALSE)"),
        ("expon_cdf", "EXPON.DIST(0.2,10,TRUE)"),
        ("expon_legacy", "EXPONDIST(0.2,10,TRUE)"),
        # WEIBULL.DIST / WEIBULL
        ("weibull_pdf", "WEIBULL.DIST(105,20,100,FALSE)"),
        ("weibull_cdf", "WEIBULL.DIST(105,20,100,TRUE)"),
        ("weibull_legacy", "WEIBULL(105,20,100,TRUE)"),
        # LOGNORM.DIST / LOGNORMDIST / LOGNORM.INV / LOGINV
        ("lognorm_cdf", "LOGNORM.DIST(4,3.5,1.2,TRUE)"),
        ("lognorm_pdf", "LOGNORM.DIST(4,3.5,1.2,FALSE)"),
        ("lognorm_legacy", "LOGNORMDIST(4,3.5,1.2)"),
        ("lognorm_inv", "LOGNORM.INV(0.0390835557068005,3.5,1.2)"),
        ("loginv_legacy", "LOGINV(0.0390835557068005,3.5,1.2)"),
    ]
    res = _eval_batch(cases)

    def _binom_pmf(k: int, n: int, p: float) -> float:
        return math.comb(n, k) * (p**k) * ((1.0 - p) ** (n - k))

    _assert_close(res["binom_pmf"], _binom_pmf(6, 10, 0.5))
    _assert_close(res["binom_cdf"], sum(_binom_pmf(k, 10, 0.5) for k in range(7)))
    _assert_close(res["binom_legacy"], _binom_pmf(6, 10, 0.5))
    _assert_close(res["binom_range_single"], _binom_pmf(3, 10, 0.4))
    _assert_close(
        res["binom_range_span"], sum(_binom_pmf(k, 10, 0.4) for k in range(3, 8))
    )
    # Smallest k with BinomCDF(k, 10, 0.5) >= 0.75 is 6 (CDF(5)=0.6230, CDF(6)=0.8281)
    assert _as_float(res["binom_inv"]) == 6.0
    assert _as_float(res["critbinom"]) == 6.0

    def _negbinom_pmf(f: int, s: int, p: float) -> float:
        return math.comb(f + s - 1, s - 1) * (p**s) * ((1.0 - p) ** f)

    _assert_close(res["negbinom_pmf"], _negbinom_pmf(10, 5, 0.25))
    _assert_close(
        res["negbinom_cdf"], sum(_negbinom_pmf(f, 5, 0.25) for f in range(11))
    )
    _assert_close(res["negbinom_legacy"], _negbinom_pmf(10, 5, 0.25))

    def _hyp_pmf(k: int, n: int, big_k: int, big_n: int) -> float:
        return (
            math.comb(big_k, k) * math.comb(big_n - big_k, n - k) / math.comb(big_n, n)
        )

    _assert_close(res["hypgeom_pmf"], _hyp_pmf(1, 4, 8, 20))
    _assert_close(res["hypgeom_cdf"], sum(_hyp_pmf(k, 4, 8, 20) for k in range(3)))
    _assert_close(res["hypgeom_legacy"], _hyp_pmf(1, 4, 8, 20))

    def _pois_pmf(k: int, lam: float) -> float:
        return math.exp(-lam) * (lam**k) / math.factorial(k)

    _assert_close(res["poisson_pmf"], _pois_pmf(2, 5.0))
    _assert_close(res["poisson_cdf"], sum(_pois_pmf(k, 5.0) for k in range(3)))
    _assert_close(res["poisson_legacy"], sum(_pois_pmf(k, 5.0) for k in range(3)))

    _assert_close(res["expon_pdf"], 10.0 * math.exp(-10.0 * 0.2))
    _assert_close(res["expon_cdf"], 1.0 - math.exp(-10.0 * 0.2))
    _assert_close(res["expon_legacy"], 1.0 - math.exp(-10.0 * 0.2))

    w_pdf = (
        (20.0 / 100.0)
        * ((105.0 / 100.0) ** 19.0)
        * math.exp(-((105.0 / 100.0) ** 20.0))
    )
    w_cdf = 1.0 - math.exp(-((105.0 / 100.0) ** 20.0))
    _assert_close(res["weibull_pdf"], w_pdf)
    _assert_close(res["weibull_cdf"], w_cdf)
    _assert_close(res["weibull_legacy"], w_cdf)

    _assert_close(res["lognorm_cdf"], nd_ln.cdf(math.log(4.0)), rel=1e-7)
    _assert_close(res["lognorm_pdf"], nd_ln.pdf(math.log(4.0)) / 4.0, rel=1e-7)
    _assert_close(res["lognorm_legacy"], nd_ln.cdf(math.log(4.0)), rel=1e-7)
    _assert_close(
        res["lognorm_inv"], math.exp(nd_ln.inv_cdf(0.0390835557068005)), rel=1e-5
    )
    _assert_close(
        res["loginv_legacy"], math.exp(nd_ln.inv_cdf(0.0390835557068005)), rel=1e-5
    )


def test_oracle_all_26_complex_functions_vs_cmath() -> None:
    z1 = complex(3.0, 4.0)
    z2 = complex(1.0, -2.0)
    z3 = complex(0.7, 0.5)

    cases: list[tuple[str, str]] = [
        ("complex_i", "COMPLEX(3,4)"),
        ("complex_j", 'COMPLEX(3,-4,"j")'),
        ("complex_bad_suffix", 'COMPLEX(3,4,"k")'),
        ("imreal", 'IMREAL("3+4i")'),
        ("imaginary", 'IMAGINARY("3-4i")'),
        ("imabs", 'IMABS("3+4i")'),
        ("imargument", 'IMARGUMENT("3+4i")'),
        ("imargument_q3", 'IMARGUMENT("-1-1i")'),
        ("imargument_zero", 'IMARGUMENT("0")'),
        ("imconjugate", 'IMCONJUGATE("3+4i")'),
        ("imsum", 'IMSUM("3+4i","1-2i","2")'),
        ("imsub", 'IMSUB("3+4i","1-2i")'),
        ("improduct", 'IMPRODUCT("3+4i","1-2i")'),
        ("imdiv", 'IMDIV("3+4i","1-2i")'),
        ("imdiv_zero", 'IMDIV("3+4i","0")'),
        ("impower_int", 'IMPOWER("3+4i",2)'),
        ("impower_frac", 'IMPOWER("3+4i",0.5)'),
        ("imsqrt", 'IMSQRT("3+4i")'),
        ("imexp", 'IMEXP("1-2i")'),
        ("imln", 'IMLN("3+4i")'),
        ("imln_zero", 'IMLN("0")'),
        ("imlog10", 'IMLOG10("3+4i")'),
        ("imlog2", 'IMLOG2("3+4i")'),
        ("imsin", 'IMSIN("0.7+0.5i")'),
        ("imcos", 'IMCOS("0.7+0.5i")'),
        ("imtan", 'IMTAN("0.7+0.5i")'),
        ("imcot", 'IMCOT("0.7+0.5i")'),
        ("imsec", 'IMSEC("0.7+0.5i")'),
        ("imcsc", 'IMCSC("0.7+0.5i")'),
        ("imsinh", 'IMSINH("0.7+0.5i")'),
        ("imcosh", 'IMCOSH("0.7+0.5i")'),
        ("imsech", 'IMSECH("0.7+0.5i")'),
        ("imcsch", 'IMCSCH("0.7+0.5i")'),
    ]
    res = _eval_batch(cases)

    _assert_complex_close(res["complex_i"], complex(3.0, 4.0))
    assert str(res["complex_j"]).endswith("j")
    _assert_complex_close(res["complex_j"], complex(3.0, -4.0))
    assert res["complex_bad_suffix"] == "#VALUE!"

    _assert_close(res["imreal"], 3.0)
    _assert_close(res["imaginary"], -4.0)
    _assert_close(res["imabs"], abs(z1))
    _assert_close(res["imargument"], cmath.phase(z1))
    _assert_close(res["imargument_q3"], cmath.phase(complex(-1.0, -1.0)))
    assert res["imargument_zero"] == "#DIV/0!"

    _assert_complex_close(res["imconjugate"], z1.conjugate())
    _assert_complex_close(res["imsum"], z1 + z2 + 2.0)
    _assert_complex_close(res["imsub"], z1 - z2)
    _assert_complex_close(res["improduct"], z1 * z2)
    _assert_complex_close(res["imdiv"], z1 / z2)
    assert res["imdiv_zero"] == "#NUM!"
    _assert_complex_close(res["impower_int"], z1**2)
    _assert_complex_close(res["impower_frac"], z1**0.5)
    _assert_complex_close(res["imsqrt"], cmath.sqrt(z1))
    _assert_complex_close(res["imexp"], cmath.exp(z2))
    _assert_complex_close(res["imln"], cmath.log(z1))
    assert res["imln_zero"] == "#NUM!"
    _assert_complex_close(res["imlog10"], cmath.log10(z1))
    _assert_complex_close(res["imlog2"], cmath.log(z1, 2.0))
    _assert_complex_close(res["imsin"], cmath.sin(z3))
    _assert_complex_close(res["imcos"], cmath.cos(z3))
    _assert_complex_close(res["imtan"], cmath.tan(z3))
    _assert_complex_close(res["imcot"], cmath.cos(z3) / cmath.sin(z3))
    _assert_complex_close(res["imsec"], 1.0 / cmath.cos(z3))
    _assert_complex_close(res["imcsc"], 1.0 / cmath.sin(z3))
    _assert_complex_close(res["imsinh"], cmath.sinh(z3))
    _assert_complex_close(res["imcosh"], cmath.cosh(z3))
    _assert_complex_close(res["imsech"], 1.0 / cmath.cosh(z3))
    _assert_complex_close(res["imcsch"], 1.0 / cmath.sinh(z3))


def test_oracle_trig_math_munit_randarray_and_simple_financial() -> None:
    sched_sheet = Sheet(name="Sched", header=False, data=[[0.09], [0.11], [0.10]])
    cases: list[tuple[str, str]] = [
        # Trig / hyperbolic reciprocals
        ("acot_pos", "ACOT(2)"),
        ("acot_zero", "ACOT(0)"),
        ("acot_neg", "ACOT(-2)"),
        ("acoth_pos", "ACOTH(2)"),
        ("acoth_neg", "ACOTH(-3)"),
        ("acoth_err", "ACOTH(0.5)"),
        ("coth_2", "COTH(2)"),
        ("coth_zero", "COTH(0)"),
        ("csch_1_5", "CSCH(1.5)"),
        ("csch_zero", "CSCH(0)"),
        ("sech_0", "SECH(0)"),
        ("sech_2", "SECH(2)"),
        # ECMA.CEILING
        ("ecma_pos", "ECMA.CEILING(4.3,1)"),
        ("ecma_neg_pos_sig", "ECMA.CEILING(-4.3,2)"),
        ("ecma_neg_neg_sig", "ECMA.CEILING(-4.3,-2)"),
        # MUNIT
        ("munit_diag", "INDEX(MUNIT(3),2,2)"),
        ("munit_off", "INDEX(MUNIT(3),1,3)"),
        ("munit_sum", "SUM(MUNIT(4))"),
        # RANDARRAY deterministic properties
        ("rand_rows", "ROWS(RANDARRAY(3,4))"),
        ("rand_cols", "COLUMNS(RANDARRAY(3,4))"),
        ("rand_int_exact", "SUM(RANDARRAY(2,3,5,5,TRUE))"),
        ("rand_bounds_min", "MIN(RANDARRAY(5,5,10,20,FALSE))"),
        ("rand_bounds_max", "MAX(RANDARRAY(5,5,10,20,FALSE))"),
        # Simple financial oracles
        ("pduration", "PDURATION(0.025,2000,2200)"),
        ("rri", "RRI(8,10000,11000)"),
        ("fvschedule", "FVSCHEDULE(1,Sched!A1:A3)"),
        ("ispmt", "ISPMT(0.1/12,1,36,8000000)"),
        ("dollarde", "DOLLARDE(1.02,16)"),
        ("dollarfr", "DOLLARFR(1.125,16)"),
        ("dollar_rt", "DOLLARDE(DOLLARFR(1.375,32),32)"),
    ]
    res = _eval_batch(cases, [sched_sheet])

    _assert_close(res["acot_pos"], math.atan(0.5))
    _assert_close(res["acot_zero"], math.pi / 2.0)
    _assert_close(res["acot_neg"], math.pi + math.atan(-0.5))
    _assert_close(res["acoth_pos"], math.atanh(0.5))
    _assert_close(res["acoth_neg"], math.atanh(-1.0 / 3.0))
    assert res["acoth_err"] == "#NUM!"
    _assert_close(res["coth_2"], 1.0 / math.tanh(2.0))
    assert res["coth_zero"] == "#DIV/0!"
    _assert_close(res["csch_1_5"], 1.0 / math.sinh(1.5))
    assert res["csch_zero"] == "#DIV/0!"
    _assert_close(res["sech_0"], 1.0)
    _assert_close(res["sech_2"], 1.0 / math.cosh(2.0))

    _assert_close(res["ecma_pos"], 5.0)
    _assert_close(res["ecma_neg_pos_sig"], -4.0)
    _assert_close(res["ecma_neg_neg_sig"], -4.0)

    _assert_close(res["munit_diag"], 1.0)
    _assert_close(res["munit_off"], 0.0)
    _assert_close(res["munit_sum"], 4.0)

    assert _as_float(res["rand_rows"]) == 3.0
    assert _as_float(res["rand_cols"]) == 4.0
    assert _as_float(res["rand_int_exact"]) == 30.0
    assert 10.0 <= _as_float(res["rand_bounds_min"]) <= 20.0
    assert 10.0 <= _as_float(res["rand_bounds_max"]) <= 20.0

    _assert_close(
        res["pduration"],
        (math.log(2200.0) - math.log(2000.0)) / math.log(1.025),
    )
    _assert_close(res["rri"], (11000.0 / 10000.0) ** (1.0 / 8.0) - 1.0)
    _assert_close(res["fvschedule"], 1.09 * 1.11 * 1.10)
    _assert_close(res["ispmt"], -8000000.0 * (0.1 / 12.0) * (1.0 - 1.0 / 36.0))
    _assert_close(res["dollarde"], 1.0 + 2.0 / 16.0)
    _assert_close(res["dollarfr"], 1.02)
    _assert_close(res["dollar_rt"], 1.375)


# =============================================================================
# 2. Domain A: Distributions, Hypothesis Tests, Regression & Forecast ETS
# =============================================================================


def test_domain_a_distribution_inverses_and_identities() -> None:
    cases: list[tuple[str, str]] = [
        # Gamma roundtrip + legacy
        ("gamma_rt", "GAMMA.INV(GAMMA.DIST(10,9,2,TRUE),9,2)"),
        ("gamma_pdf_pos", "GAMMA.DIST(10,9,2,FALSE)"),
        ("gamma_legacy_rt", "GAMMAINV(GAMMADIST(10,9,2,TRUE),9,2)"),
        ("gamma_err", "GAMMA.DIST(-1,9,2,TRUE)"),
        # Beta roundtrip (default [0,1] and shifted [A,B]) + legacy
        ("beta_rt_unit", "BETA.INV(BETA.DIST(0.4,8,10,TRUE),8,10)"),
        ("beta_rt_scaled", "BETA.INV(BETA.DIST(2,8,10,TRUE,1,3),8,10,1,3)"),
        ("beta_pdf", "BETA.DIST(2,8,10,FALSE,1,3)"),
        ("beta_legacy_rt", "BETAINV(BETADIST(2,8,10,1,3),8,10,1,3)"),
        ("beta_err", "BETA.DIST(4,8,10,TRUE,1,3)"),
        # Chi-square roundtrips + complement identity + legacy
        ("chisq_rt_lt", "CHISQ.INV(CHISQ.DIST(12.5,10,TRUE),10)"),
        ("chisq_rt_rt", "CHISQ.INV.RT(CHISQ.DIST.RT(12.5,10),10)"),
        ("chisq_comp", "CHISQ.DIST(12.5,10,TRUE)+CHISQ.DIST.RT(12.5,10)"),
        ("chisq_pdf", "CHISQ.DIST(12.5,10,FALSE)"),
        ("chisq_legacy_rt", "CHIINV(CHIDIST(12.5,10),10)"),
        # Student's t roundtrips + 2T = 2*RT + legacy + CONFIDENCE.T
        ("t_rt_lt", "T.INV(T.DIST(1.85,12,TRUE),12)"),
        ("t_rt_2t", "T.INV.2T(T.DIST.2T(1.85,12),12)"),
        ("t_2t_vs_rt", "T.DIST.2T(1.85,12)-2*T.DIST.RT(1.85,12)"),
        ("t_pdf", "T.DIST(1.85,12,FALSE)"),
        ("t_legacy_1t", "TDIST(1.85,12,1)-T.DIST.RT(1.85,12)"),
        ("t_legacy_2t", "TINV(TDIST(1.85,12,2),12)"),
        ("conf_t_id", "CONFIDENCE.T(0.05,2.5,50)-(T.INV.2T(0.05,49)*2.5/SQRT(50))"),
        # F-distribution roundtrips + complement identity + legacy
        ("f_rt_lt", "F.INV(F.DIST(2.5,6,10,TRUE),6,10)"),
        ("f_rt_rt", "F.INV.RT(F.DIST.RT(2.5,6,10),6,10)"),
        ("f_comp", "F.DIST(2.5,6,10,TRUE)+F.DIST.RT(2.5,6,10)"),
        ("f_pdf", "F.DIST(2.5,6,10,FALSE)"),
        ("f_legacy_rt", "FINV(FDIST(2.5,6,10),6,10)"),
    ]
    res = _eval_batch(cases)

    _assert_close(res["gamma_rt"], 10.0, rel=1e-6)
    assert _as_float(res["gamma_pdf_pos"]) > 0.0
    _assert_close(res["gamma_legacy_rt"], 10.0, rel=1e-6)
    assert res["gamma_err"] == "#NUM!"

    _assert_close(res["beta_rt_unit"], 0.4, rel=1e-6)
    _assert_close(res["beta_rt_scaled"], 2.0, rel=1e-6)
    assert _as_float(res["beta_pdf"]) > 0.0
    _assert_close(res["beta_legacy_rt"], 2.0, rel=1e-6)
    assert res["beta_err"] == "#NUM!"

    _assert_close(res["chisq_rt_lt"], 12.5, rel=1e-6)
    _assert_close(res["chisq_rt_rt"], 12.5, rel=1e-6)
    _assert_close(res["chisq_comp"], 1.0, rel=1e-8)
    assert _as_float(res["chisq_pdf"]) > 0.0
    _assert_close(res["chisq_legacy_rt"], 12.5, rel=1e-6)

    _assert_close(res["t_rt_lt"], 1.85, rel=1e-6)
    _assert_close(res["t_rt_2t"], 1.85, rel=1e-6)
    _assert_close(res["t_2t_vs_rt"], 0.0, abs_tol=1e-8)
    assert _as_float(res["t_pdf"]) > 0.0
    _assert_close(res["t_legacy_1t"], 0.0, abs_tol=1e-8)
    _assert_close(res["t_legacy_2t"], 1.85, rel=1e-6)
    _assert_close(res["conf_t_id"], 0.0, abs_tol=1e-8)

    _assert_close(res["f_rt_lt"], 2.5, rel=1e-6)
    _assert_close(res["f_rt_rt"], 2.5, rel=1e-6)
    _assert_close(res["f_comp"], 1.0, rel=1e-8)
    assert _as_float(res["f_pdf"]) > 0.0
    _assert_close(res["f_legacy_rt"], 2.5, rel=1e-6)


def test_domain_a_hypothesis_tests_and_mode_mult() -> None:
    # Chi-square 3x2 contingency table (Excel docs classic example)
    chi_sheet = Sheet(
        name="Chi",
        header=False,
        data=[
            [58, 35, 45.35, 47.65],
            [11, 25, 17.56, 18.44],
            [10, 23, 16.09, 16.91],
        ],
    )
    # Two-sample data for T.TEST and F.TEST + bimodal array for MODE.MULT
    samp_sheet = Sheet(
        name="Samp",
        header=False,
        data=[
            [3, 6, 10],
            [4, 19, 20],
            [5, 3, 10],
            [8, 2, 30],
            [9, 14, 20],
            [1, 4, 40],
            [2, 5, None],
            [4, 17, None],
            [5, 1, None],
        ],
    )
    cases: list[tuple[str, str]] = [
        ("chisq_test", "CHISQ.TEST(Chi!A1:B3,Chi!C1:D3)"),
        ("chitest_legacy", "CHITEST(Chi!A1:B3,Chi!C1:D3)"),
        ("ttest_paired_2t", "T.TEST(Samp!A1:A9,Samp!B1:B9,2,1)"),
        ("ttest_homo_1t", "T.TEST(Samp!A1:A9,Samp!B1:B9,1,2)"),
        ("ttest_welch_2t", "T.TEST(Samp!A1:A9,Samp!B1:B9,2,3)"),
        ("ttest_legacy", "TTEST(Samp!A1:A9,Samp!B1:B9,2,1)"),
        ("ftest", "F.TEST(Samp!A1:A9,Samp!B1:B9)"),
        ("ftest_legacy", "FTEST(Samp!A1:A9,Samp!B1:B9)"),
        ("mode_mult", 'TEXTJOIN(",",TRUE,MODE.MULT(Samp!C1:C6))'),
    ]
    res = _eval_batch(cases, [chi_sheet, samp_sheet])

    _assert_close(res["chisq_test"], 0.000308192017, rel=1e-4)
    _assert_close(res["chitest_legacy"], _as_float(res["chisq_test"]))
    assert 0.0 < _as_float(res["ttest_paired_2t"]) < 1.0
    assert 0.0 < _as_float(res["ttest_homo_1t"]) < 1.0
    assert 0.0 < _as_float(res["ttest_welch_2t"]) < 1.0
    _assert_close(res["ttest_legacy"], _as_float(res["ttest_paired_2t"]))
    assert 0.0 < _as_float(res["ftest"]) < 1.0
    _assert_close(res["ftest_legacy"], _as_float(res["ftest"]))
    assert res["mode_mult"] == "10,20"


def test_domain_a_regression_and_forecast_ets() -> None:
    # Exact linear: y = 3*x + 5; exact exponential: y = 2 * 1.5^x
    reg_sheet = Sheet(
        name="Reg",
        header=False,
        data=[
            [1, 8, 2.0 * (1.5**1)],
            [2, 11, 2.0 * (1.5**2)],
            [3, 14, 2.0 * (1.5**3)],
            [4, 17, 2.0 * (1.5**4)],
            [5, 20, 2.0 * (1.5**5)],
        ],
    )
    # Periodic seasonal time series (period = 4) for FORECAST.ETS
    ets_rows: list[list[object]] = []
    pattern = [10.0, 20.0, 30.0, 15.0]
    for t in range(1, 17):
        ets_rows.append([t, pattern[(t - 1) % 4] + 2.0 * t])
    ets_sheet = Sheet(name="ETS", header=False, data=ets_rows)

    cases: list[tuple[str, str]] = [
        ("linest_slope", "INDEX(LINEST(Reg!B1:B5,Reg!A1:A5,TRUE,TRUE),1,1)"),
        ("linest_intercept", "INDEX(LINEST(Reg!B1:B5,Reg!A1:A5,TRUE,TRUE),1,2)"),
        ("linest_r2", "INDEX(LINEST(Reg!B1:B5,Reg!A1:A5,TRUE,TRUE),3,1)"),
        ("trend_pred", "TREND(Reg!B1:B5,Reg!A1:A5,10)"),
        ("logest_base", "INDEX(LOGEST(Reg!C1:C5,Reg!A1:A5,TRUE,TRUE),1,1)"),
        ("logest_const", "INDEX(LOGEST(Reg!C1:C5,Reg!A1:A5,TRUE,TRUE),1,2)"),
        ("growth_pred", "GROWTH(Reg!C1:C5,Reg!A1:A5,6)"),
        ("ets_forecast", "FORECAST.ETS(17,ETS!B1:B16,ETS!A1:A16,4)"),
        ("ets_confint", "FORECAST.ETS.CONFINT(17,ETS!B1:B16,ETS!A1:A16,0.95,4)"),
        ("ets_seasonality", "FORECAST.ETS.SEASONALITY(ETS!B1:B16,ETS!A1:A16)"),
        ("ets_stat_alpha", "FORECAST.ETS.STAT(ETS!B1:B16,ETS!A1:A16,1,4)"),
        ("ets_stat_rmse", "FORECAST.ETS.STAT(ETS!B1:B16,ETS!A1:A16,8,4)"),
    ]
    res = _eval_batch(cases, [reg_sheet, ets_sheet])

    _assert_close(res["linest_slope"], 3.0)
    _assert_close(res["linest_intercept"], 5.0)
    _assert_close(res["linest_r2"], 1.0)
    _assert_close(res["trend_pred"], 35.0)
    _assert_close(res["logest_base"], 1.5)
    _assert_close(res["logest_const"], 2.0)
    _assert_close(res["growth_pred"], 2.0 * (1.5**6))

    # Next point at t=17 has pattern[0] + 2*17 = 44.0
    _assert_close(res["ets_forecast"], 44.0, rel=0.05, abs_tol=2.0)
    assert _as_float(res["ets_confint"]) >= 0.0
    assert _as_float(res["ets_seasonality"]) == 4.0
    assert 0.0 <= _as_float(res["ets_stat_alpha"]) <= 1.0
    assert _as_float(res["ets_stat_rmse"]) >= 0.0


# =============================================================================
# 3. Domain B: Bessel, Base Conversions & CONVERT (All 13 Categories)
# =============================================================================


def test_domain_b_bessel_and_wronskian_identities() -> None:
    cases: list[tuple[str, str]] = [
        ("j0_0", "BESSELJ(0,0)"),
        ("j0_1", "BESSELJ(1,0)"),
        ("j1_1", "BESSELJ(1,1)"),
        ("i0_0", "BESSELI(0,0)"),
        ("i0_1", "BESSELI(1,0)"),
        ("k0_1", "BESSELK(1,0)"),
        ("y0_1", "BESSELY(1,0)"),
        # Wronskian: J_0(x)*Y_1(x) - J_1(x)*Y_0(x) == -2 / (pi * x)
        (
            "wronskian_jy",
            "BESSELJ(2.5,0)*BESSELY(2.5,1)-BESSELJ(2.5,1)*BESSELY(2.5,0)",
        ),
        # Wronskian: I_0(x)*K_1(x) + I_1(x)*K_0(x) == 1 / x
        (
            "wronskian_ik",
            "BESSELI(2.5,0)*BESSELK(2.5,1)+BESSELI(2.5,1)*BESSELK(2.5,0)",
        ),
        ("besselk_err", "BESSELK(0,0)"),
        ("bessely_err", "BESSELY(-1,0)"),
        ("besselj_neg_n", "BESSELJ(1,-1)"),
    ]
    res = _eval_batch(cases)

    _assert_close(res["j0_0"], 1.0)
    _assert_close(res["j0_1"], 0.7651976865579666, rel=1e-7)
    _assert_close(res["j1_1"], 0.4400505857449335, rel=1e-7)
    _assert_close(res["i0_0"], 1.0)
    _assert_close(res["i0_1"], 1.2660658777520084, rel=1e-7)
    _assert_close(res["k0_1"], 0.42102443824070834, rel=1e-6)
    _assert_close(res["y0_1"], 0.08825696421567696, rel=1e-6)
    _assert_close(res["wronskian_jy"], -2.0 / (math.pi * 2.5), rel=1e-6)
    _assert_close(res["wronskian_ik"], 1.0 / 2.5, rel=1e-6)
    assert res["besselk_err"] == "#NUM!"
    assert res["bessely_err"] == "#NUM!"
    assert res["besselj_neg_n"] == "#NUM!"


def test_domain_b_base_conversions() -> None:
    cases: list[tuple[str, str]] = [
        ("bin2hex_pos", 'BIN2HEX("11111011",4)'),
        ("bin2hex_neg", 'BIN2HEX("1111111111")'),
        ("bin2oct_pos", 'BIN2OCT("1001",3)'),
        ("bin2oct_neg", 'BIN2OCT("1111111111")'),
        ("hex2bin_pos", 'HEX2BIN("F",8)'),
        ("hex2bin_neg", 'HEX2BIN("FFFFFFFFFF")'),
        ("hex2oct_pos", 'HEX2OCT("F",3)'),
        ("hex2oct_neg", 'HEX2OCT("FFFFFFFFFF")'),
        ("oct2bin_pos", 'OCT2BIN("3",3)'),
        ("oct2bin_neg", 'OCT2BIN("7777777777")'),
        ("oct2hex_pos", 'OCT2HEX("100",4)'),
        ("oct2hex_neg", 'OCT2HEX("7777777777")'),
        ("bin2hex_err", 'BIN2HEX("102")'),
        ("hex2bin_ovf", 'HEX2BIN("200")'),
    ]
    res = _eval_batch(cases)

    assert res["bin2hex_pos"] == "00FB"
    assert res["bin2hex_neg"] == "FFFFFFFFFF"
    assert res["bin2oct_pos"] == "011"
    assert res["bin2oct_neg"] == "7777777777"
    assert res["hex2bin_pos"] == "00001111"
    assert res["hex2bin_neg"] == "1111111111"
    assert res["hex2oct_pos"] == "017"
    assert res["hex2oct_neg"] == "7777777777"
    assert res["oct2bin_pos"] == "011"
    assert res["oct2bin_neg"] == "1111111111"
    assert res["oct2hex_pos"] == "0040"
    assert res["oct2hex_neg"] == "FFFFFFFFFF"
    assert res["bin2hex_err"] == "#NUM!"
    assert res["hex2bin_ovf"] == "#NUM!"


def test_domain_b_convert_all_13_categories_and_prefixes() -> None:
    # All 13 Excel unit categories + SI/binary prefixes + roundtrips + #N/A errors
    pairs: list[tuple[str, float, str, str, float]] = [
        ("mass", 1.0, "lbm", "g", 453.59237),
        ("distance", 1.0, "mi", "m", 1609.344),
        ("time", 1.0, "day", "sec", 86400.0),
        ("pressure", 1.0, "atm", "Pa", 101325.0),
        ("force", 1.0, "N", "dyn", 1e5),
        ("energy", 1.0, "Wh", "J", 3600.0),
        ("power", 1.0, "HP", "W", 745.6998715822702),
        ("magnetism", 1.0, "T", "ga", 1e4),
        ("temp_c_f", 100.0, "C", "F", 212.0),
        ("temp_c_k", 0.0, "C", "K", 273.15),
        ("volume", 1.0, "gal", "l", 3.785411784),
        ("area", 1.0, "ha", "m2", 1e4),
        ("info", 1.0, "byte", "bit", 8.0),
        ("speed", 1.0, "m/s", "m/h", 3600.0),
        # SI & binary prefixes
        ("si_km_m", 2.5, "km", "m", 2500.0),
        ("si_mg_g", 500.0, "mg", "g", 0.5),
        ("bin_kibyte", 1.0, "Kibyte", "byte", 1024.0),
        ("bin_mibit", 1.0, "Mibit", "bit", 1048576.0),
    ]
    cases: list[tuple[str, str]] = []
    for cid, val, u1, u2, _ in pairs:
        cases.append((cid, f'CONVERT({val},"{u1}","{u2}")'))
        cases.append(
            (f"{cid}_rt", f'CONVERT(CONVERT({val},"{u1}","{u2}"),"{u2}","{u1}")')
        )
    cases.append(("incompat_err", 'CONVERT(1,"m","g")'))
    cases.append(("unknown_err", 'CONVERT(1,"frobnitz","m")'))

    res = _eval_batch(cases)
    for cid, val, _, _, expected in pairs:
        _assert_close(res[cid], expected, rel=1e-5)
        _assert_close(res[f"{cid}_rt"], val, rel=1e-7)
    assert res["incompat_err"] == "#N/A"
    assert res["unknown_err"] == "#N/A"


# =============================================================================
# 4. Domain C: Bonds, Securities, Coupons & Depreciation
# =============================================================================


def test_domain_c_tbills_discount_and_maturity_securities() -> None:
    cases: list[tuple[str, str]] = [
        # T-Bills
        ("tbillprice", "TBILLPRICE(DATE(2008,3,31),DATE(2008,6,1),0.09)"),
        ("tbillyield", "TBILLYIELD(DATE(2008,3,31),DATE(2008,6,1),98.45)"),
        ("tbilleq", "TBILLEQ(DATE(2008,3,31),DATE(2008,6,1),0.0914)"),
        # Discount securities
        ("disc", "DISC(DATE(2007,1,25),DATE(2007,6,15),97.975,100,2)"),
        ("pricedisc", "PRICEDISC(DATE(2008,2,16),DATE(2008,3,1),0.0525,100,2)"),
        ("yielddisc", "YIELDDISC(DATE(2008,2,16),DATE(2008,3,1),99.795,100,2)"),
        # Interest-at-maturity securities
        ("intrate", "INTRATE(DATE(2008,2,15),DATE(2008,5,15),1000000,1014420,2)"),
        ("received", "RECEIVED(DATE(2008,2,15),DATE(2008,5,15),1000000,0.0575,2)"),
        (
            "pricemat",
            "PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061,0)",
        ),
        (
            "yieldmat_inv",
            "YIELDMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,"
            "PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),"
            "0.061,0.061,0),0)",
        ),
        # Accrued interest
        (
            "accrint",
            "ACCRINT(DATE(2008,2,28),DATE(2008,8,31),DATE(2008,5,1),0.1,1000,2,0)",
        ),
        ("accrintm", "ACCRINTM(DATE(2008,4,1),DATE(2008,6,15),0.1,1000,3)"),
    ]
    res = _eval_batch(cases)

    _assert_close(res["tbillprice"], 98.45, rel=1e-4)
    _assert_close(res["tbillyield"], 0.09141696, rel=1e-5)
    _assert_close(res["tbilleq"], 0.09415149, rel=1e-4)
    _assert_close(res["disc"], 0.05170213, rel=1e-4)
    _assert_close(res["pricedisc"], 99.79583333, rel=1e-5)
    _assert_close(res["yielddisc"], 0.05282257, rel=1e-4)
    _assert_close(res["intrate"], 0.05768, rel=1e-4)
    _assert_close(res["received"], 1014584.6544, rel=1e-4)
    _assert_close(res["pricemat"], 99.98449888, rel=1e-5)
    _assert_close(res["yieldmat_inv"], 0.061, rel=1e-5)
    _assert_close(res["accrint"], 17.5, rel=1e-4)
    _assert_close(res["accrintm"], 20.54794521, rel=1e-5)


def test_domain_c_coupons_bonds_odd_coupons_and_depreciation() -> None:
    cases: list[tuple[str, str]] = [
        # Coupon dates & day counts
        ("coupdaybs", "COUPDAYBS(DATE(2007,1,25),DATE(2008,11,15),2,1)"),
        ("coupdays", "COUPDAYS(DATE(2007,1,25),DATE(2008,11,15),2,1)"),
        ("coupdaysnc", "COUPDAYSNC(DATE(2007,1,25),DATE(2008,11,15),2,1)"),
        ("coupncd", "COUPNCD(DATE(2007,1,25),DATE(2008,11,15),2,1)"),
        ("coupnum", "COUPNUM(DATE(2007,1,25),DATE(2008,11,15),2,1)"),
        ("couppcd", "COUPPCD(DATE(2007,1,25),DATE(2008,11,15),2,1)"),
        # PRICE / YIELD inverse + DURATION / MDURATION identity
        ("price_std", "PRICE(DATE(2008,2,15),DATE(2017,11,15),0.0575,0.065,100,2,0)"),
        (
            "yield_inv",
            "YIELD(DATE(2008,2,15),DATE(2017,11,15),0.0575,"
            "PRICE(DATE(2008,2,15),DATE(2017,11,15),0.0575,0.065,100,2,0),100,2,0)",
        ),
        ("duration", "DURATION(DATE(2018,7,1),DATE(2048,1,1),0.08,0.09,2,1)"),
        ("mduration", "MDURATION(DATE(2018,7,1),DATE(2048,1,1),0.08,0.09,2,1)"),
        # Odd first / last coupon bonds: YIELD is inverse of PRICE
        (
            "oddfprice",
            "ODDFPRICE(DATE(2008,11,11),DATE(2021,3,1),DATE(2008,10,15),"
            "DATE(2009,3,1),0.0785,0.0625,100,2,1)",
        ),
        (
            "oddfyield_inv",
            "ODDFYIELD(DATE(2008,11,11),DATE(2021,3,1),DATE(2008,10,15),"
            "DATE(2009,3,1),0.0785,"
            "ODDFPRICE(DATE(2008,11,11),DATE(2021,3,1),DATE(2008,10,15),"
            "DATE(2009,3,1),0.0785,0.0625,100,2,1),100,2,1)",
        ),
        (
            "oddlprice",
            "ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),"
            "0.0375,0.0405,100,2,0)",
        ),
        (
            "oddlyield_inv",
            "ODDLYIELD(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),"
            "0.0375,"
            "ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),"
            "0.0375,0.0405,100,2,0),100,2,0)",
        ),
        # Depreciation: VDB, AMORDEGRC, AMORLINC
        ("vdb_switch", "VDB(2400,300,10,0,1,2,FALSE)"),
        ("vdb_noswitch", "VDB(2400,300,10,6,10,2,TRUE)"),
        (
            "amordegrc",
            "AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)",
        ),
        (
            "amorlinc",
            "AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)",
        ),
    ]
    res = _eval_batch(cases)

    # COUPDAYBS + COUPDAYSNC == COUPDAYS
    _assert_close(
        _as_float(res["coupdaybs"]) + _as_float(res["coupdaysnc"]),
        _as_float(res["coupdays"]),
        abs_tol=1e-6,
    )
    assert _as_float(res["couppcd"]) < _as_float(res["coupncd"])
    assert _as_float(res["coupnum"]) == 4.0

    _assert_close(res["price_std"], 94.63436162, rel=1e-5)
    _assert_close(res["yield_inv"], 0.065, rel=1e-5)
    _assert_close(
        res["mduration"],
        _as_float(res["duration"]) / (1.0 + 0.09 / 2.0),
        rel=1e-6,
    )

    _assert_close(res["oddfprice"], 113.59771747, rel=1e-4)
    _assert_close(res["oddfyield_inv"], 0.0625, rel=1e-5)
    _assert_close(res["oddlprice"], 99.87828601, rel=1e-4)
    _assert_close(res["oddlyield_inv"], 0.0405, rel=1e-5)

    _assert_close(res["vdb_switch"], 480.0, rel=1e-6)
    assert _as_float(res["vdb_noswitch"]) > 0.0
    _assert_close(res["amordegrc"], 776.0, rel=1e-3)
    _assert_close(res["amorlinc"], 360.0, rel=1e-6)


# =============================================================================
# 5. Domain D: Database, Byte/East-Asian Text, Info, XML & Excel 365
# =============================================================================


def test_domain_d_database_functions() -> None:
    # Classic Excel orchard table + criteria blocks
    db_sheet = Sheet(
        name="DB",
        header=False,
        data=[
            # Row 1-7: Database A1:E7
            ["Tree", "Height", "Age", "Yield", "Profit"],
            ["Apple", 18, 20, 14, 105],
            ["Pear", 12, 12, 10, 96],
            ["Cherry", 13, 14, 9, 105],
            ["Apple", 14, 15, 10, 75],
            ["Pear", 9, 8, 8, 76.8],
            ["Apple", 8, 9, 6, 45],
            # Row 8: blank
            [None, None, None, None, None],
            # Row 9-11: Criteria1 (A9:B11) — Apple with Height > 10 OR Pear
            ["Tree", "Height", None, "Tree", "Height"],
            ["Apple", ">10", None, "App*", ">15"],
            ["Pear", None, None, None, None],
            # Row 12: blank
            [None, None, None, None, None],
            # Row 13-14: Criteria3 (0 matches: Mango); Criteria4 (>1 matches: Apple)
            ["Tree", None, "Tree", None, None],
            ["Mango", None, "Apple", None, None],
        ],
    )
    # Matching rows for Criteria1 (A9:B11):
    # Apple & Height>10: rows 2 (Y=14, P=105), 5 (Y=10, P=75)
    # Pear: rows 3 (Y=10, P=96), 6 (Y=8, P=76.8)
    # Yield values = [14, 10, 10, 8]
    matched_yields = [14.0, 10.0, 10.0, 8.0]

    cases: list[tuple[str, str]] = [
        ("dsum", 'DSUM(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("daverage", 'DAVERAGE(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dcount", 'DCOUNT(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dcounta", 'DCOUNTA(DB!A1:E7,"Tree",DB!A9:B11)'),
        ("dmax", 'DMAX(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dmin", 'DMIN(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dproduct", 'DPRODUCT(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dstdev", 'DSTDEV(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dstdevp", 'DSTDEVP(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dvar", 'DVAR(DB!A1:E7,"Yield",DB!A9:B11)'),
        ("dvarp", 'DVARP(DB!A1:E7,"Yield",DB!A9:B11)'),
        # DGET: exact 1 match (wildcard App* & Height>15 -> row 2, Profit=105)
        ("dget_ok", 'DGET(DB!A1:E7,"Profit",DB!D9:E10)'),
        # DGET: 0 matches -> #VALUE!, >1 matches -> #NUM!
        ("dget_zero", 'DGET(DB!A1:E7,"Profit",DB!A13:A14)'),
        ("dget_multi", 'DGET(DB!A1:E7,"Profit",DB!C13:C14)'),
    ]
    res = _eval_batch(cases, [db_sheet])

    _assert_close(res["dsum"], sum(matched_yields))
    _assert_close(res["daverage"], statistics.mean(matched_yields))
    _assert_close(res["dcount"], 4.0)
    _assert_close(res["dcounta"], 4.0)
    _assert_close(res["dmax"], max(matched_yields))
    _assert_close(res["dmin"], min(matched_yields))
    _assert_close(res["dproduct"], 14.0 * 10.0 * 10.0 * 8.0)
    _assert_close(res["dstdev"], statistics.stdev(matched_yields))
    _assert_close(res["dstdevp"], statistics.pstdev(matched_yields))
    _assert_close(res["dvar"], statistics.variance(matched_yields))
    _assert_close(res["dvarp"], statistics.pvariance(matched_yields))
    _assert_close(res["dget_ok"], 105.0)
    assert res["dget_zero"] == "#VALUE!"
    assert res["dget_multi"] == "#NUM!"


def test_domain_d_byte_text_east_asian_and_bahttext() -> None:
    cases: list[tuple[str, str]] = [
        ("lenb_ascii", 'LENB("hello")'),
        ("lenb_cjk", 'LENB("A中B")'),
        ("leftb_ascii", 'LEFTB("abcdef",3)'),
        ("rightb_ascii", 'RIGHTB("abcdef",3)'),
        ("midb_ascii", 'MIDB("abcdef",2,3)'),
        ("findb_ascii", 'FINDB("cd","abcdef")'),
        ("searchb_ci", 'SEARCHB("CD","abcdef")'),
        ("replaceb_ascii", 'REPLACEB("abcdef",2,3,"XY")'),
        ("asc_fw", 'ASC("ＡＢＣ１２３")'),
        ("dbcs_hw", 'DBCS("ABC123")'),
        ("jis_hw", 'JIS("ABC123")'),
        ("baht_zero", "BAHTTEXT(0)"),
        ("baht_int", "BAHTTEXT(1234)"),
        ("baht_dec", "BAHTTEXT(12.5)"),
        ("baht_neg", "BAHTTEXT(-21)"),
    ]
    res = _eval_batch(cases)

    assert _as_float(res["lenb_ascii"]) == 5.0
    assert _as_float(res["lenb_cjk"]) >= 4.0  # 2-byte DBCS or UTF-8 > char count
    assert res["leftb_ascii"] == "abc"
    assert res["rightb_ascii"] == "def"
    assert res["midb_ascii"] == "bcd"
    assert _as_float(res["findb_ascii"]) == 3.0
    assert _as_float(res["searchb_ci"]) == 3.0
    assert res["replaceb_ascii"] == "aXYef"
    assert res["asc_fw"] == "ABC123"
    assert res["dbcs_hw"] == "ＡＢＣ１２３"
    assert res["jis_hw"] == "ＡＢＣ１２３"
    assert isinstance(res["baht_zero"], str) and "บาท" in res["baht_zero"]
    assert isinstance(res["baht_int"], str) and "บาทถ้วน" in res["baht_int"]
    assert isinstance(res["baht_dec"], str) and "สตางค์" in res["baht_dec"]
    assert isinstance(res["baht_neg"], str) and res["baht_neg"].startswith("ลบ")


def test_domain_d_info_xml_and_excel365_analytics() -> None:
    meta_sheet = Sheet(
        name="Meta",
        header=False,
        data=[
            [42, "hello", None],
            [None, None, None],
            [None, 10, 20],
            [None, 30, 40],
            [None, None, None],
        ],
    )
    sales_sheet = Sheet(
        name="Sales",
        header=False,
        data=[
            ["Region", "Product", "Amount"],
            ["East", "A", 10],
            ["East", "B", 20],
            ["West", "A", 30],
            ["West", "B", 40],
            ["East", "A", 5],
        ],
    )
    xml_str = "<root><item>10</item><item>20</item><item>30</item></root>"
    cases: list[tuple[str, str]] = [
        # CELL / INFO
        ("cell_col", 'CELL("col",Meta!B1)'),
        ("cell_row", 'CELL("row",Meta!B1)'),
        ("cell_type_v", 'CELL("type",Meta!A1)'),
        ("cell_type_l", 'CELL("type",Meta!B1)'),
        ("cell_type_b", 'CELL("type",Meta!C1)'),
        ("cell_contents", 'CELL("contents",Meta!A1)'),
        ("info_recalc", 'INFO("recalc")'),
        ("info_numfile", 'INFO("numfile")'),
        # FILTERXML
        ("xml_first", f'FILTERXML("{xml_str}","//item[1]")'),
        ("xml_sum", f'SUM(VALUE(FILTERXML("{xml_str}","//item")))'),
        ("xml_invalid", 'FILTERXML("<bad","//item")'),
        # TRIMRANGE
        ("trim_both_rows", "ROWS(TRIMRANGE(Meta!A2:C5,3,3))"),
        ("trim_both_cols", "COLUMNS(TRIMRANGE(Meta!A2:C5,3,3))"),
        ("trim_sum", "SUM(TRIMRANGE(Meta!A2:C5,3,3))"),
        # GROUPBY (eta-reduced SUM, no header, no totals)
        (
            "groupby_sum",
            "INDEX(GROUPBY(Sales!A2:A6,Sales!C2:C6,SUM,0,0),1,2)",
        ),
        (
            "groupby_rows",
            "ROWS(GROUPBY(Sales!A2:A6,Sales!C2:C6,SUM,0,0))",
        ),
        # PIVOTBY (eta-reduced SUM, no header, no totals)
        (
            "pivotby_rows",
            "ROWS(PIVOTBY(Sales!A2:A6,Sales!B2:B6,Sales!C2:C6,SUM,0,0,,0))",
        ),
        (
            "pivotby_east_a",
            "INDEX(PIVOTBY(Sales!A2:A6,Sales!B2:B6,Sales!C2:C6,SUM,0,0,,0),2,2)",
        ),
    ]
    res = _eval_batch(cases, [meta_sheet, sales_sheet])

    assert _as_float(res["cell_col"]) == 2.0
    assert _as_float(res["cell_row"]) == 1.0
    assert res["cell_type_v"] == "v"
    assert res["cell_type_l"] == "l"
    assert res["cell_type_b"] == "b"
    assert _as_float(res["cell_contents"]) == 42.0
    assert res["info_recalc"] == "Automatic"
    assert _as_float(res["info_numfile"]) >= 1.0

    assert res["xml_first"] in ("10", 10, 10.0)
    _assert_close(res["xml_sum"], 60.0)
    assert res["xml_invalid"] == "#VALUE!"

    assert _as_float(res["trim_both_rows"]) == 2.0
    assert _as_float(res["trim_both_cols"]) == 2.0
    _assert_close(res["trim_sum"], 100.0)

    # East = 10 + 20 + 5 = 35, West = 30 + 40 = 70 (sorted ascending: East first)
    assert _as_float(res["groupby_rows"]) == 2.0
    _assert_close(res["groupby_sum"], 35.0)
    # PIVOTBY: header row (blank, A, B) + 2 region rows => 3 rows; East/A = 15
    assert _as_float(res["pivotby_rows"]) == 3.0
    _assert_close(res["pivotby_east_a"], 15.0)


# =============================================================================
# 6. Formula Language Semantics: Intersection, Eta-Lambdas & Trim-Refs
# =============================================================================


def test_semantics_space_intersection_eta_lambdas_and_trim_refs() -> None:
    # 5x4 grid for intersection + eta-lambdas
    grid_sheet = Sheet(
        name="Grid",
        header=False,
        data=[
            [1, 2, 3, 4],
            [5, -6, 7, 8],
            [9, 10, -11, 12],
            [13, 14, 15, 16],
            [17, 18, 19, 20],
        ],
    )
    # Sparse sheet with leading & trailing blanks for trim-ref syntax
    trim_sheet = Sheet(
        name="Trim",
        header=False,
        data=[
            [None, None],
            [10, 20],
            [30, 40],
            [None, None],
            [None, None],
        ],
    )
    cases: list[tuple[str, str]] = [
        # 1. Space range intersection: A1:C5 B2:D4 -> B2:C4 = [-6,7; 10,-11; 14,15]
        ("isect_sum", "SUM(Grid!A1:C5 Grid!B2:D4)"),
        ("isect_rows", "ROWS(Grid!A1:C5 Grid!B2:D4)"),
        ("isect_cols", "COLUMNS(Grid!A1:C5 Grid!B2:D4)"),
        ("isect_disjoint", "Grid!A1:B2 Grid!D4:D5"),
        ("isect_disjoint_sum", "SUM(Grid!A1:B2 Grid!D4:D5)"),
        # 2. Eta-reduced lambdas
        ("eta_byrow", 'TEXTJOIN(",",TRUE,BYROW(Grid!A1:C2,SUM))'),
        ("eta_bycol", 'TEXTJOIN(",",TRUE,BYCOL(Grid!A1:C2,AVERAGE))'),
        ("eta_map", "SUM(MAP(Grid!B2:C3,ABS))"),
        ("eta_reduce", "REDUCE(0,Grid!A1:D1,SUM)"),
        ("eta_scan", 'TEXTJOIN(",",TRUE,SCAN(0,Grid!A1:D1,SUM))'),
        # 3. Excel 365 trim-ref syntax (A1:.B100, A1.:B100, A1.:.B100, A:.A)
        ("trimref_trail_rows", "ROWS(Trim!A1:.B100)"),
        ("trimref_lead_rows", "ROWS(Trim!A1.:B5)"),
        ("trimref_both_rows", "ROWS(Trim!A1.:.B100)"),
        ("trimref_both_sum", "SUM(Trim!A1.:.B100)"),
        ("trimref_fullcol_rows", "ROWS(Trim!A:.A)"),
        ("trimref_fullcol_sum", "SUM(Trim!A:.A)"),
    ]
    res = _eval_batch(cases, [grid_sheet, trim_sheet])

    # Intersection B2:C4 sum = -6 + 7 + 10 - 11 + 14 + 15 = 29
    _assert_close(res["isect_sum"], 29.0)
    assert _as_float(res["isect_rows"]) == 3.0
    assert _as_float(res["isect_cols"]) == 2.0
    assert res["isect_disjoint"] == "#NULL!"
    assert res["isect_disjoint_sum"] == "#NULL!"

    # BYROW([1,2,3; 5,-6,7], SUM) -> [6, 6]
    assert res["eta_byrow"] == "6,6"
    # BYCOL([1,2,3; 5,-6,7], AVERAGE) -> [3, -2, 5]
    assert res["eta_bycol"] == "3,-2,5"
    # MAP([-6,7; 10,-11], ABS) sum = 6 + 7 + 10 + 11 = 34
    _assert_close(res["eta_map"], 34.0)
    _assert_close(res["eta_reduce"], 10.0)
    assert res["eta_scan"] == "1,3,6,10"

    # Trim!A1:B5 has blank row 1, data on rows 2-3, blank rows 4-5
    assert _as_float(res["trimref_trail_rows"]) == 3.0
    assert _as_float(res["trimref_lead_rows"]) == 4.0
    assert _as_float(res["trimref_both_rows"]) == 2.0
    _assert_close(res["trimref_both_sum"], 100.0)
    assert _as_float(res["trimref_fullcol_rows"]) == 3.0
    _assert_close(res["trimref_fullcol_sum"], 40.0)


# =============================================================================
# 7. Live TS <-> Rust Differential Parity Suite (200+ Formulas, All 4 Domains)
# =============================================================================


def _build_full_coverage_parity_workbook() -> dict[str, list[list[object]]]:
    stat_sheet: list[list[object]] = [
        [3, 6, 1, 8, 2.0 * (1.5**1), 0, 0.2, 10],
        [4, 19, 2, 11, 2.0 * (1.5**2), 1, 0.3, 20],
        [5, 3, 3, 14, 2.0 * (1.5**3), 2, 0.1, 10],
        [8, 2, 4, 17, 2.0 * (1.5**4), 3, 0.4, 30],
        [9, 14, 5, 20, 2.0 * (1.5**5), None, None, 20],
        [1, 4, None, None, None, None, None, 40],
        [2, 5, None, None, None, None, None, None],
        [4, 17, None, None, None, None, None, None],
        [5, 1, None, None, None, None, None, None],
    ]
    chi_sheet: list[list[object]] = [
        [58, 35, 45.35, 47.65],
        [11, 25, 17.56, 18.44],
        [10, 23, 16.09, 16.91],
    ]
    ets_sheet: list[list[object]] = [
        [t, [10.0, 20.0, 30.0, 15.0][(t - 1) % 4] + 2.0 * t] for t in range(1, 17)
    ]
    sched_sheet: list[list[object]] = [[0.09], [0.11], [0.10]]
    db_sheet: list[list[object]] = [
        ["Tree", "Height", "Age", "Yield", "Profit"],
        ["Apple", 18, 20, 14, 105],
        ["Pear", 12, 12, 10, 96],
        ["Cherry", 13, 14, 9, 105],
        ["Apple", 14, 15, 10, 75],
        ["Pear", 9, 8, 8, 76.8],
        ["Apple", 8, 9, 6, 45],
        [None, None, None, None, None],
        ["Tree", "Height", None, "Tree", "Height"],
        ["Apple", ">10", None, "App*", ">15"],
        ["Pear", None, None, None, None],
        [None, None, None, None, None],
        ["Tree", None, "Tree", None, None],
        ["Mango", None, "Apple", None, None],
    ]
    sales_sheet: list[list[object]] = [
        ["Region", "Product", "Amount"],
        ["East", "A", 10],
        ["East", "B", 20],
        ["West", "A", 30],
        ["West", "B", 40],
        ["East", "A", 5],
    ]
    grid_sheet: list[list[object]] = [
        [1, 2, 3, 4],
        [5, -6, 7, 8],
        [9, 10, -11, 12],
        [13, 14, 15, 16],
        [17, 18, 19, 20],
    ]
    trim_sheet: list[list[object]] = [
        [None, None, None],
        [None, 10, 20],
        [None, 30, 40],
        [None, None, None],
        [None, None, None],
    ]

    xml_str = "<root><item>10</item><item>20</item><item>30</item></root>"

    tests: list[list[object]] = [
        ["id", "result"],
        # --- Domain A: Distributions, Hypothesis Tests, Regression & ETS (76) ---
        ["a_gamma", "=GAMMA(2.5)"],
        ["a_gamma_err", "=GAMMA(-1)"],
        ["a_gammaln", "=GAMMALN(10)"],
        ["a_gammaln_prec", "=GAMMALN.PRECISE(25)"],
        ["a_gamma_dist_cdf", "=GAMMA.DIST(10,9,2,TRUE)"],
        ["a_gamma_dist_pdf", "=GAMMA.DIST(10,9,2,FALSE)"],
        ["a_gammadist", "=GAMMADIST(10,9,2,TRUE)"],
        ["a_gamma_inv", "=GAMMA.INV(0.068094,9,2)"],
        ["a_gammainv", "=GAMMAINV(0.068094,9,2)"],
        ["a_beta_dist_cdf", "=BETA.DIST(2,8,10,TRUE,1,3)"],
        ["a_beta_dist_pdf", "=BETA.DIST(2,8,10,FALSE,1,3)"],
        ["a_betadist", "=BETADIST(2,8,10,1,3)"],
        ["a_beta_inv", "=BETA.INV(0.685470581,8,10,1,3)"],
        ["a_betainv", "=BETAINV(0.685470581,8,10,1,3)"],
        ["a_chisq_dist_cdf", "=CHISQ.DIST(12.5,10,TRUE)"],
        ["a_chisq_dist_pdf", "=CHISQ.DIST(12.5,10,FALSE)"],
        ["a_chisq_dist_rt", "=CHISQ.DIST.RT(12.5,10)"],
        ["a_chidist", "=CHIDIST(12.5,10)"],
        ["a_chisq_inv", "=CHISQ.INV(0.75,10)"],
        ["a_chisq_inv_rt", "=CHISQ.INV.RT(0.25,10)"],
        ["a_chiinv", "=CHIINV(0.25,10)"],
        ["a_chisq_test", "=CHISQ.TEST(Chi!A1:B3,Chi!C1:D3)"],
        ["a_chitest", "=CHITEST(Chi!A1:B3,Chi!C1:D3)"],
        ["a_t_dist_cdf", "=T.DIST(1.85,12,TRUE)"],
        ["a_t_dist_pdf", "=T.DIST(1.85,12,FALSE)"],
        ["a_t_dist_2t", "=T.DIST.2T(1.85,12)"],
        ["a_t_dist_rt", "=T.DIST.RT(1.85,12)"],
        ["a_tdist", "=TDIST(1.85,12,2)"],
        ["a_t_inv", "=T.INV(0.95,12)"],
        ["a_t_inv_2t", "=T.INV.2T(0.05,12)"],
        ["a_tinv", "=TINV(0.05,12)"],
        ["a_t_test_p", "=T.TEST(Stat!A1:A9,Stat!B1:B9,2,1)"],
        ["a_t_test_h", "=T.TEST(Stat!A1:A9,Stat!B1:B9,1,2)"],
        ["a_t_test_w", "=T.TEST(Stat!A1:A9,Stat!B1:B9,2,3)"],
        ["a_ttest", "=TTEST(Stat!A1:A9,Stat!B1:B9,2,1)"],
        ["a_f_dist_cdf", "=F.DIST(2.5,6,10,TRUE)"],
        ["a_f_dist_pdf", "=F.DIST(2.5,6,10,FALSE)"],
        ["a_f_dist_rt", "=F.DIST.RT(2.5,6,10)"],
        ["a_fdist", "=FDIST(2.5,6,10)"],
        ["a_f_inv", "=F.INV(0.9,6,10)"],
        ["a_f_inv_rt", "=F.INV.RT(0.1,6,10)"],
        ["a_finv", "=FINV(0.1,6,10)"],
        ["a_f_test", "=F.TEST(Stat!A1:A9,Stat!B1:B9)"],
        ["a_ftest", "=FTEST(Stat!A1:A9,Stat!B1:B9)"],
        ["a_binom_dist", "=BINOM.DIST(6,10,0.5,FALSE)"],
        ["a_binomdist", "=BINOMDIST(6,10,0.5,TRUE)"],
        ["a_binom_range", "=BINOM.DIST.RANGE(10,0.4,3,7)"],
        ["a_binom_inv", "=BINOM.INV(10,0.5,0.75)"],
        ["a_critbinom", "=CRITBINOM(10,0.5,0.75)"],
        ["a_negbinom_dist", "=NEGBINOM.DIST(10,5,0.25,FALSE)"],
        ["a_negbinomdist", "=NEGBINOMDIST(10,5,0.25)"],
        ["a_hypgeom_dist", "=HYPGEOM.DIST(1,4,8,20,FALSE)"],
        ["a_hypgeomdist", "=HYPGEOMDIST(1,4,8,20)"],
        ["a_poisson_dist", "=POISSON.DIST(2,5,FALSE)"],
        ["a_poisson", "=POISSON(2,5,TRUE)"],
        ["a_expon_dist", "=EXPON.DIST(0.2,10,FALSE)"],
        ["a_expondist", "=EXPONDIST(0.2,10,TRUE)"],
        ["a_weibull_dist", "=WEIBULL.DIST(105,20,100,FALSE)"],
        ["a_weibull", "=WEIBULL(105,20,100,TRUE)"],
        ["a_lognorm_dist", "=LOGNORM.DIST(4,3.5,1.2,TRUE)"],
        ["a_lognormdist", "=LOGNORMDIST(4,3.5,1.2)"],
        ["a_lognorm_inv", "=LOGNORM.INV(0.0390835557,3.5,1.2)"],
        ["a_loginv", "=LOGINV(0.0390835557,3.5,1.2)"],
        ["a_phi", "=PHI(1.5)"],
        ["a_gauss", "=GAUSS(2)"],
        ["a_confidence", "=CONFIDENCE(0.05,2.5,50)"],
        ["a_conf_norm", "=CONFIDENCE.NORM(0.05,2.5,50)"],
        ["a_conf_t", "=CONFIDENCE.T(0.05,2.5,50)"],
        ["a_fisher", "=FISHER(0.75)"],
        ["a_fisherinv", "=FISHERINV(0.9729550745)"],
        ["a_z_test", "=Z.TEST(Stat!A1:A9,4,2.5)"],
        ["a_ztest", "=ZTEST(Stat!A1:A9,4)"],
        ["a_prob", "=PROB(Stat!F1:F4,Stat!G1:G4,1,3)"],
        ["a_skew_p", "=SKEW.P(Stat!A1:A9)"],
        ["a_mode_mult", '=TEXTJOIN(",",TRUE,MODE.MULT(Stat!H1:H6))'],
        ["a_linest", "=INDEX(LINEST(Stat!D1:D5,Stat!C1:C5,TRUE,TRUE),1,1)"],
        ["a_logest", "=INDEX(LOGEST(Stat!E1:E5,Stat!C1:C5,TRUE,TRUE),1,1)"],
        ["a_trend", "=TREND(Stat!D1:D5,Stat!C1:C5,10)"],
        ["a_growth", "=GROWTH(Stat!E1:E5,Stat!C1:C5,6)"],
        ["a_ets", "=FORECAST.ETS(17,ETS!B1:B16,ETS!A1:A16,4)"],
        ["a_ets_confint", "=FORECAST.ETS.CONFINT(17,ETS!B1:B16,ETS!A1:A16,0.95,4)"],
        ["a_ets_seas", "=FORECAST.ETS.SEASONALITY(ETS!B1:B16,ETS!A1:A16)"],
        ["a_ets_stat", "=FORECAST.ETS.STAT(ETS!B1:B16,ETS!A1:A16,1,4)"],
        # --- Domain B: Engineering (46) ---
        ["b_complex", "=COMPLEX(3,4)"],
        ["b_imabs", '=IMABS("3+4i")'],
        ["b_imaginary", '=IMAGINARY("3-4i")'],
        ["b_imargument", '=IMARGUMENT("3+4i")'],
        ["b_imconjugate", '=IMCONJUGATE("3+4i")'],
        ["b_imcos", '=IMREAL(IMCOS("0.7+0.5i"))'],
        ["b_imcosh", '=IMREAL(IMCOSH("0.7+0.5i"))'],
        ["b_imcot", '=IMREAL(IMCOT("0.7+0.5i"))'],
        ["b_imcsc", '=IMREAL(IMCSC("0.7+0.5i"))'],
        ["b_imcsch", '=IMREAL(IMCSCH("0.7+0.5i"))'],
        ["b_imdiv", '=IMDIV("3+4i","1-2i")'],
        ["b_imexp", '=IMREAL(IMEXP("1-2i"))'],
        ["b_imln", '=IMREAL(IMLN("3+4i"))'],
        ["b_imlog10", '=IMREAL(IMLOG10("3+4i"))'],
        ["b_imlog2", '=IMREAL(IMLOG2("3+4i"))'],
        ["b_impower", '=IMREAL(IMPOWER("3+4i",2))'],
        ["b_improduct", '=IMPRODUCT("3+4i","1-2i")'],
        ["b_imreal", '=IMREAL("3+4i")'],
        ["b_imsec", '=IMREAL(IMSEC("0.7+0.5i"))'],
        ["b_imsech", '=IMREAL(IMSECH("0.7+0.5i"))'],
        ["b_imsin", '=IMREAL(IMSIN("0.7+0.5i"))'],
        ["b_imsinh", '=IMREAL(IMSINH("0.7+0.5i"))'],
        ["b_imsqrt", '=IMREAL(IMSQRT("3+4i"))'],
        ["b_imsub", '=IMSUB("3+4i","1-2i")'],
        ["b_imsum", '=IMSUM("3+4i","1-2i")'],
        ["b_imtan", '=IMREAL(IMTAN("0.7+0.5i"))'],
        ["b_besseli", "=BESSELI(1.5,1)"],
        ["b_besselj", "=BESSELJ(1.9,2)"],
        ["b_besselk", "=BESSELK(1.5,1)"],
        ["b_bessely", "=BESSELY(2.5,1)"],
        ["b_erf", "=ERF(0.75)"],
        ["b_erf_2", "=ERF(0.5,1.5)"],
        ["b_erf_prec", "=ERF.PRECISE(1.25)"],
        ["b_erfc", "=ERFC(1)"],
        ["b_erfc_prec", "=ERFC.PRECISE(-0.5)"],
        ["b_bin2hex", '=BIN2HEX("11111011",4)'],
        ["b_bin2oct", '=BIN2OCT("1111111111")'],
        ["b_hex2bin", '=HEX2BIN("F",8)'],
        ["b_hex2oct", '=HEX2OCT("FFFFFFFFFF")'],
        ["b_oct2bin", '=OCT2BIN("3",3)'],
        ["b_oct2hex", '=OCT2HEX("7777777777")'],
        ["b_conv_temp", '=CONVERT(100,"C","F")'],
        ["b_conv_si", '=CONVERT(2.5,"km","m")'],
        ["b_conv_bin", '=CONVERT(1,"Kibyte","byte")'],
        ["b_conv_speed", '=CONVERT(60,"mph","m/s")'],
        ["b_conv_err", '=CONVERT(1,"m","g")'],
        # --- Domain C: Bonds, Securities, Coupons & Depreciation (35) ---
        ["c_tbilleq", "=TBILLEQ(DATE(2008,3,31),DATE(2008,6,1),0.0914)"],
        ["c_tbillprice", "=TBILLPRICE(DATE(2008,3,31),DATE(2008,6,1),0.09)"],
        ["c_tbillyield", "=TBILLYIELD(DATE(2008,3,31),DATE(2008,6,1),98.45)"],
        ["c_disc", "=DISC(DATE(2007,1,25),DATE(2007,6,15),97.975,100,2)"],
        ["c_intrate", "=INTRATE(DATE(2008,2,15),DATE(2008,5,15),1000000,1014420,2)"],
        ["c_received", "=RECEIVED(DATE(2008,2,15),DATE(2008,5,15),1000000,0.0575,2)"],
        ["c_pricedisc", "=PRICEDISC(DATE(2008,2,16),DATE(2008,3,1),0.0525,100,2)"],
        ["c_yielddisc", "=YIELDDISC(DATE(2008,2,16),DATE(2008,3,1),99.795,100,2)"],
        [
            "c_pricemat",
            "=PRICEMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,0.061,0)",
        ],
        [
            "c_yieldmat",
            "=YIELDMAT(DATE(2008,2,15),DATE(2008,4,13),DATE(2007,11,11),0.061,99.9845,0)",
        ],
        [
            "c_accrint",
            "=ACCRINT(DATE(2008,2,28),DATE(2008,8,31),DATE(2008,5,1),0.1,1000,2,0)",
        ],
        ["c_accrintm", "=ACCRINTM(DATE(2008,4,1),DATE(2008,6,15),0.1,1000,3)"],
        ["c_dollarde", "=DOLLARDE(1.02,16)"],
        ["c_dollarfr", "=DOLLARFR(1.125,16)"],
        ["c_fvschedule", "=FVSCHEDULE(1,Sched!A1:A3)"],
        ["c_ispmt", "=ISPMT(0.1/12,1,36,8000000)"],
        ["c_pduration", "=PDURATION(0.025,2000,2200)"],
        ["c_rri", "=RRI(8,10000,11000)"],
        ["c_vdb", "=VDB(2400,300,10,0,1,2,FALSE)"],
        [
            "c_amordegrc",
            "=AMORDEGRC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)",
        ],
        [
            "c_amorlinc",
            "=AMORLINC(2400,DATE(2008,8,19),DATE(2008,12,31),300,1,0.15,1)",
        ],
        ["c_coupdaybs", "=COUPDAYBS(DATE(2007,1,25),DATE(2008,11,15),2,1)"],
        ["c_coupdays", "=COUPDAYS(DATE(2007,1,25),DATE(2008,11,15),2,1)"],
        ["c_coupdaysnc", "=COUPDAYSNC(DATE(2007,1,25),DATE(2008,11,15),2,1)"],
        ["c_coupncd", "=COUPNCD(DATE(2007,1,25),DATE(2008,11,15),2,1)"],
        ["c_coupnum", "=COUPNUM(DATE(2007,1,25),DATE(2008,11,15),2,1)"],
        ["c_couppcd", "=COUPPCD(DATE(2007,1,25),DATE(2008,11,15),2,1)"],
        ["c_price", "=PRICE(DATE(2008,2,15),DATE(2017,11,15),0.0575,0.065,100,2,0)"],
        ["c_yield", "=YIELD(DATE(2008,2,15),DATE(2017,11,15),0.0575,95.04287,100,2,0)"],
        ["c_duration", "=DURATION(DATE(2018,7,1),DATE(2048,1,1),0.08,0.09,2,1)"],
        ["c_mduration", "=MDURATION(DATE(2018,7,1),DATE(2048,1,1),0.08,0.09,2,1)"],
        [
            "c_oddfprice",
            "=ODDFPRICE(DATE(2008,11,11),DATE(2021,3,1),DATE(2008,10,15),"
            "DATE(2009,3,1),0.0785,0.0625,100,2,1)",
        ],
        [
            "c_oddfyield",
            "=ODDFYIELD(DATE(2008,11,11),DATE(2021,3,1),DATE(2008,10,15),"
            "DATE(2009,3,1),0.0785,113.597717,100,2,1)",
        ],
        [
            "c_oddlprice",
            "=ODDLPRICE(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),"
            "0.0375,0.0405,100,2,0)",
        ],
        [
            "c_oddlyield",
            "=ODDLYIELD(DATE(2008,2,7),DATE(2008,6,15),DATE(2007,10,15),"
            "0.0375,99.878286,100,2,0)",
        ],
        # --- Domain D: Database, Trig/Math, Byte Text, Info/XML, 365 (39) ---
        ["d_daverage", '=DAVERAGE(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dcount", '=DCOUNT(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dcounta", '=DCOUNTA(DB!A1:E7,"Tree",DB!A9:B11)'],
        ["d_dget_ok", '=DGET(DB!A1:E7,"Profit",DB!D9:E10)'],
        ["d_dget_zero", '=DGET(DB!A1:E7,"Profit",DB!A13:A14)'],
        ["d_dget_multi", '=DGET(DB!A1:E7,"Profit",DB!C13:C14)'],
        ["d_dmax", '=DMAX(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dmin", '=DMIN(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dproduct", '=DPRODUCT(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dstdev", '=DSTDEV(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dstdevp", '=DSTDEVP(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dsum", '=DSUM(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dvar", '=DVAR(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_dvarp", '=DVARP(DB!A1:E7,"Yield",DB!A9:B11)'],
        ["d_acot", "=ACOT(-2)"],
        ["d_acoth", "=ACOTH(2)"],
        ["d_coth", "=COTH(2)"],
        ["d_csch", "=CSCH(1.5)"],
        ["d_sech", "=SECH(2)"],
        ["d_munit", '=TEXTJOIN(",",TRUE,MUNIT(3))'],
        ["d_randarray_det", "=SUM(RANDARRAY(2,3,5,5,TRUE))"],
        ["d_ecma_ceil", "=ECMA.CEILING(-4.3,2)"],
        ["d_lenb", '=LENB("A中B")'],
        ["d_leftb", '=LEFTB("abcdef",3)'],
        ["d_rightb", '=RIGHTB("abcdef",3)'],
        ["d_midb", '=MIDB("abcdef",2,3)'],
        ["d_findb", '=FINDB("cd","abcdef")'],
        ["d_searchb", '=SEARCHB("CD","abcdef")'],
        ["d_replaceb", '=REPLACEB("abcdef",2,3,"XY")'],
        ["d_asc", '=ASC("ＡＢＣ１２３")'],
        ["d_dbcs", '=DBCS("ABC123")'],
        ["d_jis", '=JIS("ABC123")'],
        ["d_bahttext", "=BAHTTEXT(1234.5)"],
        ["d_cell_col", '=CELL("col",Grid!C2)'],
        ["d_info_recalc", '=INFO("recalc")'],
        ["d_filterxml", f'=FILTERXML("{xml_str}","//item[2]")'],
        ["d_trimrange", "=SUM(TRIMRANGE(Trim!A1:C5,3,3))"],
        ["d_groupby", '=TEXTJOIN(",",TRUE,GROUPBY(Sales!A2:A6,Sales!C2:C6,SUM,0,0))'],
        [
            "d_pivotby",
            '=TEXTJOIN(",",TRUE,PIVOTBY(Sales!A2:A6,Sales!B2:B6,Sales!C2:C6,SUM,0,0,,0))',
        ],
        # --- Formula Language Semantics: Intersection, Eta-Lambdas, Trim-Refs (11) ---
        ["s_isect_sum", "=SUM(Grid!A1:C5 Grid!B2:D4)"],
        ["s_isect_disjoint", "=Grid!A1:B2 Grid!D4:D5"],
        ["s_eta_byrow", '=TEXTJOIN(",",TRUE,BYROW(Grid!A1:C2,SUM))'],
        ["s_eta_bycol", '=TEXTJOIN(",",TRUE,BYCOL(Grid!A1:C2,AVERAGE))'],
        ["s_eta_map", "=SUM(MAP(Grid!B2:C3,ABS))"],
        ["s_eta_reduce", "=REDUCE(0,Grid!A1:D1,SUM)"],
        ["s_eta_scan", '=TEXTJOIN(",",TRUE,SCAN(0,Grid!A1:D1,SUM))'],
        ["s_trimref_trail", "=ROWS(Trim!A1:.C100)"],
        ["s_trimref_lead", "=ROWS(Trim!A1.:C5)"],
        ["s_trimref_both", "=SUM(Trim!A1.:.C100)"],
        ["s_trimref_col", "=SUM(Trim!B:.B)"],
    ]

    return {
        "Stat": stat_sheet,
        "Chi": chi_sheet,
        "ETS": ets_sheet,
        "Sched": sched_sheet,
        "DB": db_sheet,
        "Sales": sales_sheet,
        "Grid": grid_sheet,
        "Trim": trim_sheet,
        "Tests": tests,
    }


def test_ts_rust_full_coverage_parity() -> None:
    if sys.platform == "emscripten" or shutil.which("bun") is None:
        pytest.skip("TS <-> Rust differential parity requires native Python + bun")

    sheets_map = _build_full_coverage_parity_workbook()
    assert len(sheets_map["Tests"]) - 1 >= 200

    # 1. Evaluate in Rust/Python (and verify FormulaEngine.get_cell matches)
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
    eng = FormulaEngine(py_sheets)
    assert _norm_val(eng.get_cell("Tests", 1, 1)) == _norm_val(py_tests[1][1])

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
