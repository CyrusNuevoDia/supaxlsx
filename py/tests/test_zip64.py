from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import supaxlsx


def test_zip64_and_over_65535_rows(tmp_path: Path) -> None:
    row_count = 66_000
    rows = [{"id": i, "tag": f"r{i & 31}"} for i in range(row_count)]
    out_file = tmp_path / "zip64.xlsx"
    supaxlsx.dump(rows, out_file, force_zip64=True, strings="inline")

    if sys.platform != "emscripten":
        res = subprocess.run(
            ["zip", "-T", str(out_file)], capture_output=True, text=True
        )
        assert res.returncode == 0, res.stdout + res.stderr

    parsed = supaxlsx.load(out_file)
    assert len(parsed) == row_count
    assert parsed[0] == {"id": 0, "tag": "r0"}
    assert parsed[-1] == {"id": row_count - 1, "tag": f"r{(row_count - 1) & 31}"}
