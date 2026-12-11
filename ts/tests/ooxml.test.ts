import { describe, expect, test } from "bun:test";
import { parse, workbook } from "../src/sync";
import { isDateFormatCode, serialToDate } from "../src/ooxml/dates";
import { ZipStreamWriter } from "../src/zip/writer";

const enc = new TextEncoder();

function buildCustomXlsx(entries: Record<string, string>): Uint8Array {
  const zip = new ZipStreamWriter({ compressionLevel: 1 });
  for (const [name, content] of Object.entries(entries)) {
    zip.writeEntry(name, enc.encode(content));
  }
  return zip.finish();
}

describe("ECMA-376 OOXML conformance", () => {
  test("custom numFmt date classifier ignores quoted literals, escapes, and color/locale brackets", () => {
    expect(isDateFormatCode("yyyy-mm-dd")).toBe(true);
    expect(isDateFormatCode(String.raw`[$-409]mmmm\ d,\ yyyy;@`)).toBe(true);
    expect(isDateFormatCode("[h]:mm:ss")).toBe(true);
    expect(isDateFormatCode("[Red]d-mmm-yy")).toBe(true);

    expect(isDateFormatCode("General")).toBe(false);
    expect(isDateFormatCode("0.00E+00")).toBe(false);
    expect(isDateFormatCode('#,##0.00;[Red](#,##0.00)')).toBe(false);
    expect(isDateFormatCode('0.00" days"')).toBe(false);
    expect(isDateFormatCode(String.raw`0\m`)).toBe(false);
    expect(isDateFormatCode("@")).toBe(false);
  });

  test("handles 1900 Lotus leap-year serial 60 quirk and 1904 epoch", () => {
    expect(serialToDate(59, false).toISOString()).toBe("1900-02-28T00:00:00.000Z");
    expect(serialToDate(60, false).toISOString()).toBe("1900-02-28T00:00:00.000Z");
    expect(serialToDate(61, false).toISOString()).toBe("1900-03-01T00:00:00.000Z");
    expect(serialToDate(1, true).toISOString()).toBe("1904-01-02T00:00:00.000Z");
  });

  test("handles namespace prefixes, absolute /xl/... rels, hidden sheets, omitted r=, rich text, <rPh>, _xHHHH_, and shared formulas", () => {
    const buf = buildCustomXlsx({
      "_rels/.rels":
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/xl/workbook.xml"/></Relationships>',
      "xl/workbook.xml":
        '<?xml version="1.0"?><x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><x:sheets><x:sheet name="Hidden" sheetId="1" state="hidden" r:id="rId1"/><x:sheet name="Main" sheetId="2" state="veryHidden" r:id="rId2"/></x:sheets></x:workbook>',
      "xl/_rels/workbook.xml.rels":
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/SHEET2.XML"/></Relationships>',
      "xl/styles.xml":
        '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="0.00&quot; d&quot;"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="165" applyNumberFormat="1"/></cellXfs></styleSheet>',
      "xl/sharedStrings.xml":
        '<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><r><t xml:space="preserve">Tokyo </t></r><r><t>Tower</t></r><rPh sb="0" eb="5"><t>とうきょう</t></rPh></si><si><t>_x005F_x000D_ and _x000A_</t></si></sst>',
      "xl/worksheets/sheet1.xml":
        '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row><c t="inlineStr"><is><t>k</t></is></c></row><row><c t="n"><v>42</v></c></row></sheetData></worksheet>',
      "xl/worksheets/sheet2.xml":
        '<?xml version="1.0"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
        '<x:row><x:c t="inlineStr"><x:is><x:t>text</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>date</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>num</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>f</x:t></x:is></x:c></x:row>' +
        '<x:row><x:c t="s"><x:v>0</x:v></x:c><x:c s="1"><x:v>45658</x:v></x:c><x:c s="2"><x:v>12.5</x:v></x:c><x:c><x:f t="shared" ref="D2:D3" si="0">C2*10</x:f><x:v>125</x:v></x:c></x:row>' +
        '<x:row><x:c t="s"><x:v>1</x:v></x:c><x:c t="d"><x:v>2025-06-01T00:00:00Z</x:v></x:c><x:c t="str"><x:v>ok</x:v></x:c><x:c><x:f t="shared" si="0"/><x:v>99</x:v></x:c></x:row>' +
        "</x:sheetData></x:worksheet>",
    });

    const info = workbook.inspect(buf);
    expect(info.sheets.map((s) => [s.name, s.state])).toEqual([
      ["Hidden", "hidden"],
      ["Main", "veryHidden"],
    ]);

    const s1 = parse(buf, { sheet: "Hidden" });
    expect(s1).toEqual([{ k: 42 }]);

    const s2 = parse(buf, { sheet: "Main", formulas: true });
    expect(s2).toEqual([
      {
        text: "Tokyo Tower",
        date: new Date(Date.UTC(2025, 0, 1)),
        num: 12.5,
        f: { formula: "C2*10", value: 125 },
      },
      {
        text: "_x000D_ and \n",
        date: new Date(Date.UTC(2025, 5, 1)),
        num: "ok",
        f: { formula: "C3*10", value: 99 },
      },
    ]);
  });
});
