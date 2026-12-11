import { describe, expect, test } from "bun:test";
import { bytes, parse, stream, workbook } from "../src/sync";
import {
  parse as parseAsync,
  stream as streamAsync,
  terminatePool,
  workbook as workbookAsync,
} from "../src/parallel/threads";

describe("supaxlsx core API", () => {
  test("round-trips objects, arrays, numbers, booleans, dates, errors, and formulas", () => {
    const dt = new Date(Date.UTC(2025, 4, 15));
    const rows = [
      {
        id: 1,
        name: "Ada Lovelace",
        score: 98.5,
        active: true,
        joined: dt,
        err: { type: "error" as const, value: "#N/A" as const },
        calc: { formula: "C2*2", value: 197 },
      },
      {
        id: 2,
        name: "Grace Hopper",
        score: -42.25,
        active: false,
        joined: new Date(Date.UTC(1992, 0, 1)),
        err: null,
        calc: { formula: "C3*2", value: -84.5 },
      },
    ];

    const buf = bytes(rows, { sheetName: "Engineers" });
    const info = workbook.inspect(buf);
    expect(info.sheetNames).toEqual(["Engineers"]);
    expect(info.date1904).toBe(false);
    expect(info.sheets[0]?.state).toBe("visible");

    const parsedDefault = parse(buf);
    expect(parsedDefault).toEqual([
      {
        id: 1,
        name: "Ada Lovelace",
        score: 98.5,
        active: true,
        joined: dt,
        err: { type: "error", value: "#N/A" },
        calc: 197,
      },
      {
        id: 2,
        name: "Grace Hopper",
        score: -42.25,
        active: false,
        joined: new Date(Date.UTC(1992, 0, 1)),
        err: null,
        calc: -84.5,
      },
    ]);

    const parsedWithFormulas = parse(buf, { formulas: true });
    expect(parsedWithFormulas[0]?.calc).toEqual({ formula: "C2*2", value: 197 });

    const parsedIso = parse(buf, { dates: "iso" });
    expect(parsedIso[0]?.joined).toBe(dt.toISOString());
  });

  test("handles multi-sheet workbooks, metadata, styles, skip, limit, and header options", () => {
    const buf = workbook.bytes(
      [
        {
          name: "Summary",
          data: [
            ["Item", "Total", "Link"],
            [
              {
                value: "Revenue",
                style: {
                  font: { bold: true, color: "#1E40AF", size: 12 },
                  fill: { color: "#EFF6FF" },
                  border: { bottom: { style: "thin", color: "#93C5FD" } },
                  alignment: { horizontal: "left", wrapText: true },
                },
              },
              { value: 12_500.5, style: { numFmt: "$#,##0.00" } },
              { value: "Dashboard", hyperlink: "https://example.com/dash" },
            ],
            ["Total", { formula: "SUM(B2:B2)", value: 12_500.5 }, null],
          ],
          colWidths: [20, 15, 25],
          freezePane: { row: 1, col: 0 },
          autoFilter: "A1:C2",
          merges: ["A4:B4"],
        },
        {
          name: "Data",
          data: [
            { k: "a", v: 10 },
            { k: "b", v: 20 },
            { k: "c", v: 30 },
            { k: "d", v: 40 },
          ],
        },
      ],
      { compressionLevel: 1 },
    );

    const wb = workbook.parse(buf, { includeMetadata: true, header: false });
    expect(wb.sheets.length).toBe(2);
    expect(wb.sheets[0]?.name).toBe("Summary");
    expect(wb.sheets[0]?.metadata?.colWidths).toEqual([{ min: 1, max: 1, width: 20, customWidth: true }, { min: 2, max: 2, width: 15, customWidth: true }, { min: 3, max: 3, width: 25, customWidth: true }]);
    expect(wb.sheets[0]?.metadata?.freezePane).toEqual({ row: 1, col: 0 });
    expect(wb.sheets[0]?.metadata?.autoFilter).toBe("A1:C2");
    expect(wb.sheets[0]?.metadata?.merges[0]?.ref).toBe("A4:B4");
    expect(wb.sheets[0]?.metadata?.hyperlinks[0]?.target).toBe("https://example.com/dash");

    const sliced = parse(buf, { sheet: "Data", skip: 1, limit: 2, columns: ["v"] });
    expect(sliced).toEqual([{ v: 20 }, { v: 30 }]);

    const explicitHeaders = parse(buf, {
      sheet: 1,
      header: ["key", "value"],
      skip: 1,
      limit: 2,
    });
    expect(explicitHeaders).toEqual([
      { key: "a", value: 10 },
      { key: "b", value: 20 },
    ]);
  });

  test("round-trips inline strings mode and date1904 mode", async () => {
    const dt = new Date(Date.UTC(2024, 1, 29));
    const buf = bytes(
      [{ msg: "  leading and trailing  ", when: dt }],
      { strings: "inline", date1904: true },
    );
    const info = workbook.inspect(buf);
    expect(info.date1904).toBe(true);
    expect(parse(buf)).toEqual([{ msg: "  leading and trailing  ", when: dt }]);

    const streamed: Array<unknown> = [];
    for await (const row of stream.parse(buf)) {
      streamed.push(row);
    }
    expect(streamed).toEqual([{ msg: "  leading and trailing  ", when: dt }]);
  });

  test("workbook.bytes round-trips workbook.parse directly and top-level bytes never sniffs sheet descriptors", () => {
    // Regression: rows with `name` and `data` columns must encode as a single sheet, never as sheet descriptors
    const tricky = bytes([
      { name: "Alice", data: 123 },
      { name: "Bob", data: 456 },
    ]);
    expect(parse(tricky)).toEqual([
      { name: "Alice", data: 123 },
      { name: "Bob", data: 456 },
    ]);

    // Direct workbook.parse -> workbook.bytes round-trip preserving date1904 and sheets
    const orig = workbook.bytes(
      [
        { name: "Alpha", data: [{ id: 1, label: "x" }] },
        { name: "Beta", data: [{ id: 2, label: "y" }] },
      ],
      { date1904: true },
    );
    const parsedWb = workbook.parse(orig);
    const reencoded = workbook.bytes(parsedWb);
    expect(workbook.inspect(reencoded).date1904).toBe(true);
    expect(workbook.parse(reencoded)).toEqual(parsedWb);
  });

  test("streaming Z_SYNC_FLUSH bytes, libuv stream.bytes, and zero-copy workbook.parse tape round-trip", async () => {
    // Empty sheet & 1-row & wide 120-col with UTF-8/XML entities
    expect(parse(bytes([]))).toEqual([]);
    expect(parse(bytes([{ a: "héllo & <world>" }]))).toEqual([{ a: "héllo & <world>" }]);

    const wideRow: Record<string, number | string> = {};
    for (let c = 0; c < 120; c++) {
      wideRow[`col_${c}`] = c % 5 === 0 ? `v_${c}&<>` : c * 1.5;
    }
    const wideBuf = bytes([wideRow, wideRow]);
    expect(parse(wideBuf)).toEqual([wideRow, wideRow]);

    // Multi-sheet > 1 MiB workbook exercising worker CellTape with dates, bools, SST, skip, limit, projection
    const dt = new Date(Date.UTC(2025, 4, 15));
    const bigRows = Array.from({ length: 12_000 }, (_, i) => ({
      id: i,
      label: `lbl_${i & 31}`,
      flag: i % 2 === 0,
      when: dt,
      score: i * 0.5,
      note: i % 3 === 0 ? null : `n_${i}`,
    }));
    const wbBuf = workbook.bytes([
      { name: "SheetA", data: bigRows },
      { name: "SheetB", data: bigRows },
    ]);
    expect(wbBuf.length).toBeGreaterThan(256 * 1024);

    const parsedWb = await workbookAsync.parse(wbBuf, {
      skip: 5,
      limit: 3,
      columns: ["id", "when", "flag", "note"],
    });
    expect(parsedWb.sheets.length).toBe(2);
    expect(parsedWb.sheets[0]?.rows).toEqual([
      { id: 5, when: dt, flag: false, note: "n_5" },
      { id: 6, when: dt, flag: true, note: null },
      { id: 7, when: dt, flag: false, note: "n_7" },
    ]);
    expect(parsedWb.sheets[1]?.rows).toEqual(parsedWb.sheets[0]?.rows);

    // Async parse streaming inflate on large single sheet
    const singleAsync = await parseAsync(wbBuf, { sheet: 0, limit: 2 });
    expect(singleAsync).toEqual(bigRows.slice(0, 2));

    // libuv async pigz stream.bytes with buffer recycling
    const chunks: Array<Uint8Array> = [];
    for await (const chunk of streamAsync.bytes(bigRows.slice(0, 4000))) {
      chunks.push(chunk);
    }
    let total = 0;
    for (const c of chunks) {total += c.length;}
    const joined = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      joined.set(c, off);
      off += c.length;
    }
    expect(parse(joined).length).toBe(4000);
    await terminatePool();
  });
});
