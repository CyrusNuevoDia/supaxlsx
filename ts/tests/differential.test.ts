import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import ExcelJS from "exceljs";
import XLSX from "xlsx";
import { bytes, parse, stream, workbook } from "../src/sync";
import { ZipReader } from "../src/zip/reader";

function assertOOXMLStructure(buf: Uint8Array, label: string): void {
  const zip = new ZipReader(buf);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const readXml = (name: string): string => {
    const raw = zip.readEntry(name);
    if (!raw) {
      throw new Error(`${label}: missing required OOXML part ${name}`);
    }
    return decoder.decode(raw);
  };

  const ct = readXml("[Content_Types].xml");
  expect(ct).toContain("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml");
  expect(ct).toContain("application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml");

  const rootRels = readXml("_rels/.rels");
  expect(rootRels).toContain("xl/workbook.xml");

  const wbXml = readXml("xl/workbook.xml");
  expect(wbXml).toContain("<sheets>");

  const wbRels = readXml("xl/_rels/workbook.xml.rels");
  const targetRe = /Target="([^"]+)"/g;
  for (;;) {
    const m = targetRe.exec(wbRels);
    if (!m) {break;}
    const relTarget = m[1]!;
    const norm = relTarget.startsWith("/") ? relTarget.slice(1) : `xl/${relTarget}`;
    if (!zip.getEntry(norm)) {
      throw new Error(`${label}: workbook.xml.rels broken target ${relTarget} -> ${norm}`);
    }
    expect(() => readXml(norm)).not.toThrow();
  }

  readXml("xl/styles.xml");
}

function verifyZipIntegrity(buf: Uint8Array, label: string): void {
  assertOOXMLStructure(buf, label);
  const dir = mkdtempSync(path.join(os.tmpdir(), "supaxlsx-zip-"));
  const filePath = path.join(dir, `${label}.xlsx`);
  try {
    writeFileSync(filePath, buf);
    const proc = Bun.spawnSync(["zip", "-T", filePath], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(
        `zip -T failed for ${label}: ${proc.stdout.toString()} ${proc.stderr.toString()}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("multi-oracle differential tests (SheetJS + ExcelJS + zip -T)", () => {
  test("reads SheetJS-generated multi-sheet workbook with types, dates, formulas, and sparse cells identically", () => {
    const wb = XLSX.utils.book_new();
    const d1 = new Date(Date.UTC(2025, 2, 10));
    const d2 = new Date(Date.UTC(2024, 11, 25));

    const aoa: Array<Array<unknown>> = [
      ["id", "name", "amount", "flag", "dt", "sparse"],
      [1, "Alpha & <Beta>", 123.45, true, d1, "ok"],
      [2, "  padded  ", -0.5, false, d2, null],
      [3, "Emoji 🚀 日本語", 0, true, d1, "end"],
    ];
    const ws1 = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
    ws1["G1"] = { t: "s", v: "calc" };
    ws1["G2"] = { t: "n", f: "C2*2", v: 246.9 };
    ws1["G3"] = { t: "n", f: "C3*2", v: -1 };
    ws1["G4"] = { t: "s", f: 'B4&"!"', v: "Emoji 🚀 日本語!" };
    ws1["!ref"] = "A1:G4";
    XLSX.utils.book_append_sheet(wb, ws1, "SheetOne");

    const ws2 = XLSX.utils.aoa_to_sheet([
      ["k", "v"],
      ["x", 10],
      ["y", 20],
    ]);
    XLSX.utils.book_append_sheet(wb, ws2, "Second");

    const rawBytes = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Uint8Array;
    const sheetJSRows1 = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws1, { defval: null });
    const supaRows1 = parse(rawBytes, { sheet: "SheetOne" });
    expect(supaRows1.length).toBe(sheetJSRows1.length);

    for (let r = 0; r < supaRows1.length; r++) {
      const sRow = supaRows1[r]!;
      const oRow = sheetJSRows1[r]!;
      for (const key of Object.keys(oRow)) {
        const sv = sRow[key];
        const ov = oRow[key];
        if (ov instanceof Date) {
          expect(sv).toBeInstanceOf(Date);
          // Compare UTC calendar date (SheetJS encodes local vs UTC subtly depending on TZ)
          expect(Math.abs((sv as Date).getTime() - ov.getTime())).toBeLessThanOrEqual(86_400_000);
        } else {
          expect((sv ?? null) as unknown).toEqual(ov ?? null);
        }
      }
    }

    const formulaRows = parse(rawBytes, { sheet: "SheetOne", formulas: true });
    expect(formulaRows[0]?.calc).toEqual({ formula: "C2*2", value: 246.9 });
    expect(formulaRows[2]?.calc).toEqual({ formula: 'B4&"!"', value: "Emoji 🚀 日本語!" });

    expect(parse(rawBytes, { sheet: "Second" })).toEqual([
      { k: "x", v: 10 },
      { k: "y", v: 20 },
    ]);
  });

  test("reads ExcelJS-generated workbook with rich text, styled dates, merges, and hyperlinks", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Ledger");
    ws.addRow(["Item", "Rich", "Amount", "When", "Link"]);
    const dt = new Date(Date.UTC(2026, 0, 15));
    ws.addRow([
      "Widget",
      {
        richText: [
          { text: "Hello " },
          { font: { bold: true }, text: "World" },
        ],
      },
      199.95,
      dt,
      { text: "Docs", hyperlink: "https://example.org/docs" },
    ]);
    ws.getCell("D2").numFmt = "yyyy-mm-dd";
    ws.mergeCells("A3:B3");
    ws.getCell("A3").value = "MergedNote";
    ws.views = [{ state: "frozen", ySplit: 1 }];

    const rawBuf = new Uint8Array(await wb.xlsx.writeBuffer());
    const parsed = workbook.parse(rawBuf, { includeMetadata: true });
    expect(parsed.sheets.length).toBe(1);
    const rows = parsed.sheets[0]!.rows as Array<Record<string, unknown>>;
    expect(rows[0]).toEqual({
      Item: "Widget",
      Rich: "Hello World",
      Amount: 199.95,
      When: dt,
      Link: "Docs",
    });
    expect(rows[1]?.Item).toBe("MergedNote");
    expect(parsed.sheets[0]!.metadata?.merges[0]?.ref).toBe("A3:B3");
    expect(parsed.sheets[0]!.metadata?.freezePane?.row).toBe(1);
    expect(parsed.sheets[0]!.metadata?.hyperlinks[0]?.target).toBe("https://example.org/docs");
  });

  test("supaxlsx-written workbooks (shared, inline, styled, multi-sheet, zip64, stream) pass zip -T and round-trip in SheetJS & ExcelJS", async () => {
    const dt = new Date(Date.UTC(2025, 7, 20));
    const data = [
      {
        name: "Alpha & <One>",
        count: 42,
        ratio: 12.345,
        ok: true,
        when: dt,
        note: { value: "Styled", style: { font: { bold: true }, fill: { color: "#DBEAFE" } } },
      },
      {
        name: "Beta 🚀",
        count: -7,
        ratio: 0.001,
        ok: false,
        when: new Date(Date.UTC(2020, 1, 29)),
        note: "plain",
      },
    ];

    const variants: Array<[string, Uint8Array]> = [
      ["shared", bytes(data, { strings: "shared" })],
      ["inline", bytes(data, { strings: "inline" })],
      ["zip64", bytes(data, { forceZip64: true })],
      [
        "multisheet",
        workbook.bytes([
          {
            name: "First",
            data,
            freezePane: { row: 1, col: 0 },
            autoFilter: "A1:F3",
          },
          {
            name: "FormulasAndMeta",
            data: [
              ["item", "qty", "price", "total"],
              ["Widget 🚀", 3, 12.5, { formula: "B2*C2", value: 37.5 }],
              ["Gadget 日本語", 2, 5.0, { formula: "B3*C3", value: 10.0 }],
            ],
            colWidths: [20, 12, 12, 14],
            merges: ["A4:D4"],
          },
        ]),
      ],
    ];

    const streamChunks: Array<Uint8Array> = [];
    for await (const chunk of stream.bytes(data)) {
      streamChunks.push(chunk);
    }
    variants.push(["stream", Buffer.concat(streamChunks)]);

    for (const [label, buf] of variants) {
      verifyZipIntegrity(buf, label);

      // Verify SheetJS reads back identically (SheetJS OSS 0.20.3 lacks ZIP64 EOCD support)
      if (label !== "zip64") {
        const sWb = XLSX.read(buf, { type: "buffer", cellDates: true });
        const sRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sWb.Sheets[sWb.SheetNames[0]!]!);
        expect(sRows.length).toBe(2);
        expect(sRows[0]?.name).toBe("Alpha & <One>");
        expect(sRows[0]?.count).toBe(42);
        expect(sRows[0]?.ok).toBe(true);
        expect(sRows[1]?.name).toBe("Beta 🚀");
        expect(sRows[1]?.count).toBe(-7);
      }

      // Verify ExcelJS reads back cleanly
      const eWb = new ExcelJS.Workbook();
      await eWb.xlsx.load(Buffer.from(buf) as unknown as Parameters<ExcelJS.Workbook["xlsx"]["load"]>[0]);
      const eWs = eWb.worksheets[0]!;
      expect(eWs.getCell("A2").value).toBe("Alpha & <One>");
      expect(eWs.getCell("B2").value).toBe(42);
      expect(eWs.getCell("D2").value).toBe(true);
      expect(eWs.getCell("A3").value).toBe("Beta 🚀");
      expect(workbook.inspect(buf).sheets.length).toBeGreaterThanOrEqual(1);
    }
  });
});
