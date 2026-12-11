from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import supaxlsx
from supaxlsx import Sheet


def test_concurrent_loads_dumps_and_stream() -> None:
    wb_bytes = supaxlsx.workbook.dumps(
        [
            Sheet(
                name=f"S{s}",
                data=[
                    {"id": i, "name": f"u_{s}_{i}", "v": i * 0.5} for i in range(500)
                ],
            )
            for s in range(4)
        ]
    )

    def worker(idx: int) -> int:
        rows = supaxlsx.loads(wb_bytes, sheet=idx % 4)
        wb = supaxlsx.workbook.loads(wb_bytes)
        streamed = list(supaxlsx.stream.loads(wb_bytes, sheet=idx % 4))
        assert len(rows) == 500
        assert len(wb["sheets"]) == 4
        assert streamed == rows
        return len(rows)

    with ThreadPoolExecutor(max_workers=8) as ex:
        results = list(ex.map(worker, range(16)))
    assert results == [500] * 16
