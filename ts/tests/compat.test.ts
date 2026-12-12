import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import RealXLSX from "xlsx";
import { Workbook as CompatWorkbook } from "../src/compat/exceljs";
import CompatXLSX from "../src/compat/xlsx";

describe("Goal 3: Drop-in compatibility layers (SheetJS & ExcelJS)", () => {
  test("supaxlsx/compat/xlsx matches SheetJS workflows", () => {
    const rows = [
      { sku: "A1", qty: 3, price: 12.5, active: true },
      { sku: "B2", qty: 7, price: 4.0, active: false },
    ];

    const realWb = RealXLSX.utils.book_new();
    const realWs = RealXLSX.utils.json_to_sheet(rows);
    RealXLSX.utils.book_append_sheet(realWb, realWs, "Items");
    RealXLSX.utils.book_append_sheet(
      realWb,
      RealXLSX.utils.aoa_to_sheet([
        ["Key", "Val"],
        ["tax", 0.08],
      ]),
      "Meta",
    );
    const realBuf = RealXLSX.write(realWb, { type: "buffer", bookType: "xlsx" }) as Uint8Array;

    const compatWb = CompatXLSX.utils.book_new();
    CompatXLSX.utils.book_append_sheet(compatWb, CompatXLSX.utils.json_to_sheet(rows), "Items");
    CompatXLSX.utils.book_append_sheet(
      compatWb,
      CompatXLSX.utils.aoa_to_sheet([
        ["Key", "Val"],
        ["tax", 0.08],
      ]),
      "Meta",
    );
    const compatBuf = CompatXLSX.write(compatWb, { type: "buffer" }) as Uint8Array;

    // Read real SheetJS buffer with compat, and compat buffer with real SheetJS!
    const fromReal = CompatXLSX.read(realBuf, { type: "buffer" });
    const fromCompat = RealXLSX.read(compatBuf, { type: "buffer" });
    expect(fromReal.SheetNames).toEqual(fromCompat.SheetNames);
    expect(CompatXLSX.utils.sheet_to_json(fromReal.Sheets.Items!)).toEqual(
      RealXLSX.utils.sheet_to_json(fromCompat.Sheets.Items!),
    );
    expect(CompatXLSX.utils.sheet_to_json(fromReal.Sheets.Meta!, { header: 1 })).toEqual(
      RealXLSX.utils.sheet_to_json(fromCompat.Sheets.Meta!, { header: 1 }),
    );
    expect(CompatXLSX.utils.decode_range("B2:D5")).toEqual({
      s: { r: 1, c: 1 },
      e: { r: 4, c: 3 },
    });
    expect(CompatXLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: 2, c: 2 } })).toBe("A1:C3");
  });

  test("supaxlsx/compat/exceljs matches ExcelJS Workbook/Worksheet/Row/Cell workflows", async () => {
    const compatWb = new CompatWorkbook();
    const ws = compatWb.addWorksheet("Ledger");
    ws.addRow(["Account", "Amount"]);
    ws.addRow(["Sales", 1500]);
    ws.addRow(["Costs", 420]);
    ws.addRow(["Net", { formula: "B2-B3", result: 1080 }]);

    const buf = await compatWb.xlsx.writeBuffer({ evaluate: true });

    // Load with upstream ExcelJS
    const realWb = new ExcelJS.Workbook();
    await realWb.xlsx.load(new Uint8Array(buf).buffer);
    const realWs = realWb.getWorksheet("Ledger")!;
    expect(realWs.getCell("B4").value).toEqual({ formula: "B2-B3", result: 1080 });

    // Load upstream ExcelJS buffer with compat
    const realOut = new Uint8Array(await realWb.xlsx.writeBuffer());
    const reloaded = await new CompatWorkbook().xlsx.load(realOut);
    const rWs = reloaded.getWorksheet("Ledger")!;
    expect(rWs.rowCount).toBe(4);
    expect(rWs.columnCount).toBe(2);
    expect(rWs.getCell("A2").value).toBe("Sales");
    expect(rWs.getCell(4, 2).result).toBe(1080);

    const collected: Array<unknown> = [];
    rWs.eachRow((row, rowNum) => {
      collected.push([rowNum, row.getCell(1).value, row.getCell(2).result]);
    });
    expect(collected).toEqual([
      [1, "Account", "Amount"],
      [2, "Sales", 1500],
      [3, "Costs", 420],
      [4, "Net", 1080],
    ]);
  });
});
