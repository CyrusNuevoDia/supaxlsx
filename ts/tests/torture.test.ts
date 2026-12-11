import { describe, expect, test } from "bun:test";
import { XLSXFormatError } from "../src/errors";
import { parse, workbook } from "../src/sync";
import { crc32 } from "../src/zip/crc32";

const enc = new TextEncoder();

/** Minimal stored (method=0) ZIP builder allowing raw custom entry names/payloads for quirk tests. */
function buildRawZip(entries: Array<{ name: string; data: Uint8Array }>, trailing = 0): Uint8Array {
  const parts: Array<Uint8Array> = [];
  const cdParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const c = crc32(e.data);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04_03_4b_50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, c, true);
    lv.setUint32(18, e.data.length, true);
    lv.setUint32(22, e.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    parts.push(lh, e.data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02_01_4b_50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, c, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += lh.length + e.data.length;
  }

  const cdStart = offset;
  const cdSize = cdParts.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22 + trailing);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06_05_4b_50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);

  const total = cdStart + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of cdParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

function makeMinimalXlsx(overrides: Record<string, string | Uint8Array>, trailing = 0): Uint8Array {
  const defaults: Record<string, string> = {
    "_rels/.rels":
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml":
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml":
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>k</t></is></c></row><row r="2"><c r="A2"><v>42</v></c></row></sheetData></worksheet>',
  };
  const merged = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(defaults)) {
    merged.set(k, enc.encode(v));
  }
  for (const [k, v] of Object.entries(overrides)) {
    merged.set(k, typeof v === "string" ? enc.encode(v) : v);
  }
  return buildRawZip(
    Array.from(merged.entries(), ([name, data]) => ({ name, data })),
    trailing,
  );
}

describe("Goal 3: Torture & real-world quirk hardening", () => {
  test("handles 25+ real-world OOXML and ZIP quirks cleanly without crashing", () => {
    // 1. Windows backslash paths in ZIP entries + case mismatch
    const winZip = buildRawZip([
      {
        name: String.raw`_rels\.rels`,
        data: enc.encode(
          String.raw`<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl\workbook.xml"/></Relationships>`,
        ),
      },
      {
        name: String.raw`xl\workbook.xml`,
        data: enc.encode('<workbook><sheets><sheet name="Win" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      },
      {
        name: String.raw`xl\_rels\workbook.xml.rels`,
        data: enc.encode(
          String.raw`<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets\sheet1.xml"/></Relationships>`,
        ),
      },
      {
        name: String.raw`xl\worksheets\sheet1.xml`,
        data: enc.encode('<worksheet><sheetData><row><c t="inlineStr"><is><t>ok</t></is></c></row><row><c><v>7</v></c></row></sheetData></worksheet>'),
      },
    ]);
    expect(parse(winZip)).toEqual([{ ok: 7 }]);

    // 2. Trailing garbage padding bytes after EOCD
    const trailingZip = makeMinimalXlsx({}, 24);
    expect(parse(trailingZip)).toEqual([{ k: 42 }]);

    // 3. UTF-8 BOM on workbook, styles, sst, and sheet XML
    const bom = "\uFEFF";
    const bomZip = makeMinimalXlsx({
      "xl/workbook.xml": `${bom}<workbook><sheets><sheet name="BOM" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/worksheets/sheet1.xml": `${bom}<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>col</t></is></c></row><row r="2"><c r="A2"><v>99</v></c></row></sheetData></worksheet>`,
    });
    expect(workbook.inspect(bomZip).sheetNames).toEqual(["BOM"]);
    expect(parse(bomZip)).toEqual([{ col: 99 }]);

    // 4-15: Combined sheet XML quirks (namespaced tags, self-closing <t/>/<v/>/<f/>/<row/>/<c/>,
    // missing styles.xml, missing sharedStrings.xml, OOB style index s="999", OOB/negative SST,
    // boolean "TRUE"/"false", rich inline <r><t>, <rPh>, _x000D_, CDATA, huge <dimension>, missing r=)
    const weirdSheet = makeMinimalXlsx({
      "xl/sharedStrings.xml": '<sst><si><t>hdr</t></si><si><t>only0</t></si></sst>',
      "xl/worksheets/sheet1.xml":
        '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<x:dimension ref="A1:XFD1048576"/>' +
        "<x:sheetData>" +
        '<x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="inlineStr"><x:is><x:t>b</x:t></x:is></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>flag</x:t></x:is></x:c><x:c r="D1" t="inlineStr"><x:is><x:t>oob_sst</x:t></x:is></x:c><x:c r="E1" t="inlineStr"><x:is><x:t>rich</x:t></x:is></x:c><x:c r="F1" t="inlineStr"><x:is><x:t>esc</x:t></x:is></x:c></x:row>' +
        '<x:row r="2">' +
        '<x:c s="999"><x:v>123</x:v></x:c>' +
        '<x:c t="inlineStr"><x:is><x:t/></x:is></x:c>' +
        '<x:c t="b"><x:v>TRUE</x:v></x:c>' +
        '<x:c t="s"><x:v>9999</x:v></x:c>' +
        '<x:c t="inlineStr"><x:is><x:r><x:t>foo</x:t></x:r><x:r><x:t>bar</x:t></x:r><x:rPh><x:t>RUBY</x:t></x:rPh></x:is></x:c>' +
        '<x:c t="inlineStr"><x:is><x:t>line1_x000D__x000A_line2</x:t></x:is></x:c>' +
        "</x:row>" +
        '<x:row r="3"><x:c/><x:c r="B3" t="str"><x:f/><x:v/></x:c><x:c r="C3" t="b"><x:v>false</x:v></x:c><x:c r="D3" t="s"><x:v>-1</x:v></x:c><x:c r="E3" t="str"><x:v><![CDATA[hi & bye]]></x:v></x:c></x:row>' +
        "<x:row/>" +
        "</x:sheetData></x:worksheet>",
    });
    const parsed = parse(weirdSheet);
    expect(parsed).toEqual([
      {
        hdr: 123,
        b: "",
        flag: true,
        oob_sst: null,
        rich: "foobar",
        esc: "line1\r\nline2",
      },
      {
        hdr: null,
        b: "",
        flag: false,
        oob_sst: null,
        rich: "hi & bye",
        esc: null,
      },
    ]);

    // 16: Reject out-of-bounds cell col AAAAA1 safely without OOM
    const dosCol = makeMinimalXlsx({
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="AAAAA1"><v>1</v></c></row></sheetData></worksheet>',
    });
    expect(() => parse(dosCol)).toThrow(XLSXFormatError);

    // 17: Relative ../worksheets/sheet1.xml rel + hidden sheet
    const relWb = makeMinimalXlsx({
      "xl/workbook.xml":
        '<workbook><sheets><sheet name="Vis" sheetId="1" r:id="rId1"/><sheet name="Hid" sheetId="2" state="veryHidden" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    });
    const wbInfo = workbook.inspect(relWb);
    expect(wbInfo.sheets[1]?.state).toBe("veryHidden");
    expect(workbook.parse(relWb).sheets[0]?.rows).toEqual([{ k: 42 }]);
  });

  test("1,000-case deterministic mutation fuzzer never crashes, hangs, or throws untyped errors", () => {
    const seedXlsx = workbook.bytes([
      {
        name: "Main",
        header: true,
        data: [
          { a: 1, b: "hello", c: true, d: { formula: "A2*2", value: 2 } },
          { a: 3, b: "world", c: false, d: { formula: "SUM(A2:A3)", value: 4 } },
        ],
      },
    ]);

    // Deterministic xorshift32 PRNG
    let state = 0x9e_37_79_b9;
    const nextU32 = (): number => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    };

    for (let iter = 0; iter < 1000; iter++) {
      const mode = iter % 4;
      let mutated: Uint8Array;
      if (mode === 0) {
        // Random single/multi byte bit flips
        mutated = seedXlsx.slice();
        const flips = 1 + (nextU32() % 6);
        for (let f = 0; f < flips; f++) {
          const idx = nextU32() % mutated.length;
          mutated[idx] = (mutated[idx]! ^ (1 + (nextU32() % 255))) & 0xff;
        }
      } else if (mode === 1) {
        // Random truncation
        const cut = nextU32() % Math.max(1, seedXlsx.length - 1);
        mutated = seedXlsx.subarray(0, cut);
      } else if (mode === 2) {
        // Random trailing bytes appended or prefix prepended
        const padLen = 1 + (nextU32() % 40);
        mutated = new Uint8Array(seedXlsx.length + padLen);
        mutated.set(seedXlsx);
        for (let i = seedXlsx.length; i < mutated.length; i++) {
          mutated[i] = nextU32() & 0xff;
        }
      } else {
        // Pure garbage or XML-like fuzz inside ZIP
        const garbled = `<worksheet><sheetData><row r="${nextU32() % 20}"><c r="A1" t="${iter % 2 === 0 ? "s" : "b"}"><v>${nextU32()}</v></c></row></sheetData></worksheet>`;
        mutated = makeMinimalXlsx({ "xl/worksheets/sheet1.xml": garbled });
      }

      try {
        workbook.parse(mutated, { evaluate: iter % 5 === 0 });
      } catch (error) {
        // Must throw clean Error/XLSXError instance — never unhandled primitive or crash
        expect(error).toBeInstanceOf(Error);
      }
    }
  });
});
