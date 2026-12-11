from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import supaxlsx
from supaxlsx import Formula, Sheet


def test_python_cli_end_to_end(tmp_path: Path) -> None:
    src_xlsx = tmp_path / "raw.xlsx"
    supaxlsx.workbook.dump(
        [
            Sheet(
                name="Calc",
                header=False,
                data=[
                    ["item", "qty", "price", "total"],
                    ["pen", 3, 2.5, Formula("B2*C2", None)],
                    ["book", 2, 10, Formula("B3*C3", None)],
                ],
            )
        ],
        src_xlsx,
    )

    def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-m", "supaxlsx.cli", *args],
            capture_output=True,
            text=True,
        )

    # 1. inspect --json
    r_ins = run_cli("inspect", str(src_xlsx), "--json")
    assert r_ins.returncode == 0
    assert json.loads(r_ins.stdout)["sheet_names"] == ["Calc"]

    # 2. validate
    r_val = run_cli("validate", str(src_xlsx), "--json")
    assert r_val.returncode == 0
    assert json.loads(r_val.stdout)["valid"] is True

    bad_path = tmp_path / "bad.xlsx"
    bad_path.write_bytes(b"not-a-zip")
    assert run_cli("validate", str(bad_path)).returncode == 1

    # 3. eval
    eval_xlsx = tmp_path / "eval.xlsx"
    r_eval = run_cli("eval", str(src_xlsx), "-o", str(eval_xlsx))
    assert r_eval.returncode == 0
    assert supaxlsx.load(eval_xlsx) == [
        {"item": "pen", "qty": 3, "price": 2.5, "total": 7.5},
        {"item": "book", "qty": 2, "price": 10, "total": 20},
    ]

    # 4. convert xlsx -> csv / jsonl, and csv -> xlsx
    csv_out = tmp_path / "out.csv"
    assert run_cli("convert", str(src_xlsx), str(csv_out), "--eval").returncode == 0
    assert "pen,3,2.5,7.5" in csv_out.read_text(encoding="utf-8")

    jsonl_out = tmp_path / "out.jsonl"
    assert run_cli("convert", str(eval_xlsx), str(jsonl_out)).returncode == 0
    assert len(jsonl_out.read_text(encoding="utf-8").strip().splitlines()) == 2

    round_xlsx = tmp_path / "from_csv.xlsx"
    assert run_cli("convert", str(csv_out), str(round_xlsx)).returncode == 0
    assert supaxlsx.load(round_xlsx) == [
        {"item": "pen", "qty": 3, "price": 2.5, "total": 7.5},
        {"item": "book", "qty": 2, "price": 10, "total": 20},
    ]

    # 5. Negative --sheet -1, date1904 convert preservation, malformed XML validation
    neg_csv = tmp_path / "neg.csv"
    assert (
        run_cli("convert", str(eval_xlsx), str(neg_csv), "--sheet", "-1").returncode
        == 0
    )
    assert "book,2,10,20" in neg_csv.read_text(encoding="utf-8")

    d1904_in = tmp_path / "d1904_in.xlsx"
    d1904_out = tmp_path / "d1904_out.xlsx"
    supaxlsx.dump([{"a": 1}], d1904_in, date1904=True)
    assert run_cli("convert", str(d1904_in), str(d1904_out)).returncode == 0
    assert supaxlsx.workbook.inspect(d1904_out)["date1904"] is True

    import zipfile

    bad_xml_xlsx = tmp_path / "bad_xml.xlsx"
    with (
        zipfile.ZipFile(eval_xlsx, "r") as zin,
        zipfile.ZipFile(bad_xml_xlsx, "w") as zout,
    ):
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "xl/styles.xml":
                data = b"<unclosed>"
            zout.writestr(item, data)
    res_bad_xml = run_cli("validate", str(bad_xml_xlsx), "--json")
    assert res_bad_xml.returncode == 1
    assert json.loads(res_bad_xml.stdout)["valid"] is False
