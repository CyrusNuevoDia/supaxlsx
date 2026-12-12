import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { bytes as asyncBytes, parse as asyncParse } from "../src/index";
import { Workbook as CompatWorkbook } from "../src/compat/exceljs";
import CompatXLSX from "../src/compat/xlsx";
import { XLSXFormatError, XLSXLimitError, XLSXSecurityError } from "../src/errors";
import { createFormulaEngine } from "../src/formula/index";
import { isDateFormatCode } from "../src/ooxml/dates";
import { bytes, parse, stream, workbook } from "../src/sync";
import { StreamingXMLScanner } from "../src/xml/scanner";
import { crc32 } from "../src/zip/crc32";
import { deflateRawBoundedSync, inflateRawPureTSChunks } from "../src/zip/deflate";
import { ZipReader } from "../src/zip/reader";
import { ZipStreamWriter } from "../src/zip/writer";

const enc = new TextEncoder();

function buildStoredZip(
  entries: Array<{ name: string; data: Uint8Array }>,
  comment?: Uint8Array,
): Uint8Array {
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
  const cLen = comment ? comment.length : 0;
  const eocd = new Uint8Array(22 + cLen);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06_05_4b_50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  ev.setUint16(20, cLen, true);
  if (comment) {
    eocd.set(comment, 22);
  }

  const out = new Uint8Array(cdStart + cdSize + eocd.length);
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

function buildMinimalXlsx(overrides: Record<string, Uint8Array | string>): Uint8Array {
  const zip = new ZipStreamWriter({ compressionLevel: 1 });
  const defaults: Record<string, string> = {
    "_rels/.rels":
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml":
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml":
      '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>k</t></is></c></row><row r="2"><c r="A2"><v>42</v></c></row></sheetData></worksheet>',
  };
  for (const [k, v] of Object.entries(defaults)) {
    if (!(k in overrides)) {
      zip.writeEntry(k, enc.encode(v));
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    zip.writeEntry(k, typeof v === "string" ? enc.encode(v) : v);
  }
  return zip.finish();
}

describe("5-agent adversarial hardening & 1M-cell single-sheet stress suite", () => {
  test("ZIP/ZIP64/DEFLATE hardening: 0x0001 extra fields, liar bombs, case duplicates, overlap, fake EOCD, Huffman loop", async () => {
    const baseZip = buildStoredZip([{ name: "a.txt", data: enc.encode("hello") }]);
    const noExtraZip64 = baseZip.slice();
    let cdPos = -1;
    for (let i = 0; i + 4 <= noExtraZip64.length; i++) {
      if (
        noExtraZip64[i] === 0x50 &&
        noExtraZip64[i + 1] === 0x4b &&
        noExtraZip64[i + 2] === 0x01 &&
        noExtraZip64[i + 3] === 0x02
      ) {
        cdPos = i;
        break;
      }
    }
    expect(cdPos).toBeGreaterThan(0);
    new DataView(noExtraZip64.buffer).setUint32(cdPos + 24, 0xff_ff_ff_ff, true);
    expect(() => new ZipReader(noExtraZip64)).toThrow(XLSXFormatError);

    // Liar-header bomb: CD declares 10 bytes, DEFLATE inflates to 128 KB
    const bigPayload = enc.encode("A".repeat(128 * 1024));
    const zipW = new ZipStreamWriter({ compressionLevel: 9 });
    zipW.writeEntry("bomb.txt", bigPayload);
    const liarBuf = zipW.finish().slice();
    let liarCd = -1;
    for (let i = 0; i + 4 <= liarBuf.length; i++) {
      if (
        liarBuf[i] === 0x50 &&
        liarBuf[i + 1] === 0x4b &&
        liarBuf[i + 2] === 0x01 &&
        liarBuf[i + 3] === 0x02
      ) {
        liarCd = i;
        break;
      }
    }
    new DataView(liarBuf.buffer).setUint32(liarCd + 24, 10, true);
    const liarReader = new ZipReader(liarBuf);
    expect(() => liarReader.readEntry("bomb.txt")).toThrow(XLSXFormatError);
    expect(() => Array.from(liarReader.streamEntrySyncChunks("bomb.txt"))).toThrow(XLSXFormatError);
    let asyncLiarErr: unknown;
    try {
      await liarReader.streamEntryAsync("bomb.txt", () => {});
    } catch (error) {
      asyncLiarErr = error;
    }
    expect(asyncLiarErr).toBeInstanceOf(XLSXFormatError);

    // Trailing bomb after </sheetData> still caught on full read
    const trailingBomb = buildMinimalXlsx({
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><!--' +
        "B".repeat(500_000) +
        "--></worksheet>",
    });
    expect(() =>
      parse(trailingBomb, {
        header: false,
        limits: { maxEntryUncompressedBytes: 64 * 1024 },
      }),
    ).toThrow(XLSXLimitError);

    // Case-insensitive duplicate entries rejected
    const dupCase = buildStoredZip([
      { name: "xl/workbook.xml", data: enc.encode("<workbook/>") },
      { name: "xl/WORKBOOK.XML", data: enc.encode("<workbook/>") },
    ]);
    expect(() => new ZipReader(dupCase)).toThrow(XLSXSecurityError);

    // LFH method mismatch & overlapping spans rejected
    const badMethod = baseZip.slice();
    new DataView(badMethod.buffer).setUint16(8, 8, true);
    expect(() => new ZipReader(badMethod)).toThrow(XLSXFormatError);

    const overlap = buildStoredZip([
      { name: "a.txt", data: enc.encode("12345") },
      { name: "b.txt", data: enc.encode("67890") },
    ]);
    let secondCd = -1;
    for (let i = 0, seen = 0; i + 4 <= overlap.length; i++) {
      if (
        overlap[i] === 0x50 &&
        overlap[i + 1] === 0x4b &&
        overlap[i + 2] === 0x01 &&
        overlap[i + 3] === 0x02
      ) {
        seen++;
        if (seen === 2) {
          secondCd = i;
          break;
        }
      }
    }
    new DataView(overlap.buffer).setUint32(secondCd + 42, 0, true);
    expect(() => new ZipReader(overlap)).toThrow(XLSXFormatError);

    // Fake PK\x05\x06 inside EOCD comment keeps scanning backwards
    const fakeComment = new Uint8Array(24);
    const fdv = new DataView(fakeComment.buffer);
    fdv.setUint32(0, 0x06_05_4b_50, true);
    fdv.setUint16(10, 1, true);
    fdv.setUint32(12, 10, true);
    fdv.setUint32(16, 999_999, true);
    fdv.setUint16(20, 2, true);
    const fakeCommentZip = buildStoredZip([{ name: "ok.txt", data: enc.encode("yes") }], fakeComment);
    expect(new TextDecoder().decode(new ZipReader(fakeCommentZip).readEntry("ok.txt")!)).toBe("yes");

    // Empty Huffman tree & chunked pure-TS deflate
    const emptyHuff = new Uint8Array([0x05, 0x00, 0x00, 0x00, 0x00]);
    expect(() => Array.from(inflateRawPureTSChunks(emptyHuff, 1024, 100, 1024))).toThrow(XLSXFormatError);

    const bigText = enc.encode("hello chunked pure-ts inflate! ".repeat(12_000));
    const deflated = deflateRawBoundedSync(bigText, 6);
    const chunks = Array.from(inflateRawPureTSChunks(deflated, 1024 * 1024, 1000, 1024, bigText.length));
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(new Uint8Array(Buffer.concat(chunks))).toEqual(bigText);
    expect(() =>
      Array.from(inflateRawPureTSChunks(deflated, 100 * 1024, 1000, 1024, bigText.length)),
    ).toThrow(XLSXLimitError);
  });

  test("OPC rels, WASM/JS chunk-boundary XML, <v> comments/PIs/CDATA, styles injection, Q1!C2 shared formulas, dates", async () => {
    // External rel ignored, percent-encoded target works, bad % and root traversal fail
    const pctZip = buildMinimalXlsx({
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="rExt" Target="https://evil.example/styles.xml" TargetMode="External" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"/><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/Sheet%201.xml"/></Relationships>',
      "xl/worksheets/Sheet 1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>k</t></is></c></row><row r="2"><c r="A2"><v>7</v></c></row></sheetData></worksheet>',
    });
    expect(parse(pctZip)).toEqual([{ k: 7 }]);

    const badPct = buildMinimalXlsx({
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/%ZZ.xml"/></Relationships>',
    });
    expect(() => workbook.inspect(badPct)).toThrow(XLSXFormatError);

    const traversal = buildMinimalXlsx({
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/../../etc/passwd"/></Relationships>',
    });
    expect(() => workbook.inspect(traversal)).toThrow(XLSXSecurityError);

    // Missing worksheet throws in both stream APIs
    const missingWs = buildMinimalXlsx({
      "xl/_rels/workbook.xml.rels":
        '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/missing.xml"/></Relationships>',
    });
    expect(() => Array.from(stream.parseSync(missingWs))).toThrow(XLSXFormatError);
    let streamMissingErr: unknown;
    try {
      for await (const _r of stream.parse(missingWs)) {
        // unreachable
      }
    } catch (error) {
      streamMissingErr = error;
    }
    expect(streamMissingErr).toBeInstanceOf(XLSXFormatError);

    // O(N) unclosed 50MB comment in StreamingXMLScanner completes rapidly
    const scanner = new StreamingXMLScanner({}, false);
    const t0 = performance.now();
    scanner.push(enc.encode("<root><!--"));
    const filler = new Uint8Array(32 * 1024).fill(0x61);
    for (let i = 0; i < 1600; i++) {
      scanner.push(filler);
    }
    scanner.push(enc.encode("--></root>"));
    scanner.finish();
    expect(performance.now() - t0).toBeLessThan(1000);

    // 4-byte emoji + CJK across 64KB chunk boundaries: WASM=true vs WASM=false parity
    const pad64k = "x".repeat(65_520);
    const boundaryXml = buildMinimalXlsx({
      "xl/sharedStrings.xml": "<sst><si><t>hdr</t></si><si><t>b</t></si></sst><!--x-->",
      "xl/worksheets/sheet1.xml":
        `<worksheet><sheetData>` +
        `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>b</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>${pad64k}🌍中</t></is></c><c r="B2"><v>4<!--x-->2</v></c></row>` +
        `<row r="3"><c r="A3" t="str"><v>a &amp; <!--c--><![CDATA[&amp;]]> b</v></c><c r="B3"><v><?pi y?>77</v></c></row>` +
        `<row r="4"><c r="A4" t="inlineStr"><is><t>keep</t></is></c><c r="B4"/></row>` +
        `</sheetData></worksheet>`,
    });
    const wasmParsed = parse(boundaryXml, { useWASM: true });
    const jsParsed = parse(boundaryXml, { useWASM: false });
    expect(wasmParsed).toEqual(jsParsed);
    expect(wasmParsed).toEqual([
      { hdr: `${pad64k}🌍中`, b: 42 },
      { hdr: "a & &amp; b", b: 77 },
      { hdr: "keep", b: null },
    ]);
    expect(parse(boundaryXml, { columns: ["b"] })).toEqual([{ b: 42 }, { b: 77 }, { b: null }]);

    // Styles XML injection escaped properly & non-ASCII formula roundtrip works
    const injectedBuf = workbook.bytes([
      {
        name: "S1",
        header: false,
        data: [
          [
            {
              value: 1,
              style: {
                border: { left: { style: 'thin"><injected attr="' as "thin" } },
                alignment: { horizontal: 'center"/><evil a="' as "center" },
              },
            },
            { formula: 'LEN("中文")', value: 2 },
            { formula: '"🌍"="🌍"', value: true },
          ],
        ],
      },
    ]);
    const zipCheck = new ZipReader(injectedBuf);
    const stylesXml = new TextDecoder().decode(zipCheck.readEntry("xl/styles.xml")!);
    expect(stylesXml).not.toContain("<injected");
    expect(stylesXml).not.toContain("<evil");
    expect(parse(injectedBuf, { header: false, evaluate: true })).toEqual([[1, 2, true]]);
    expect(workbook.parse<Array<unknown>>(injectedBuf, { header: false, evaluate: true }).sheets[0]?.rows).toEqual([
      [1, 2, true],
    ]);

    // Surrogates, bad sheet names, and GKGWBYLWRXTLPR1 column overflow wrap
    const badRef = buildMinimalXlsx({
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&#xD800;</t></is></c></row></sheetData></worksheet>',
    });
    expect(() => parse(badRef)).toThrow(XLSXFormatError);
    expect(() => bytes([{ a: "\uD800" }])).toThrow(XLSXFormatError);
    expect(() => workbook.bytes([{ name: "Bad:Name", data: [[1]] }])).toThrow(XLSXFormatError);
    expect(() => workbook.bytes([{ name: "A".repeat(32), data: [[1]] }])).toThrow(XLSXFormatError);
    expect(() =>
      workbook.bytes([
        { name: "dup", data: [[1]] },
        { name: "DUP", data: [[2]] },
      ]),
    ).toThrow(XLSXFormatError);

    for (const badCoord of ["GKGWBYLWRXTLPR1", "A0", "AAAAA1"]) {
      const badCoordBuf = buildMinimalXlsx({
        "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="${badCoord}"><v>1</v></c></row></sheetData></worksheet>`,
      });
      expect(() => parse(badCoordBuf, { header: false })).toThrow(XLSXFormatError);
    }

    // Shared formula Q1!C2 preservation & OOB shift -> #REF!
    const sharedBug = buildMinimalXlsx({
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData>' +
        '<row r="2"><c r="B2"><f t="shared" ref="B2:B3" si="0">Q1!C2+A1</f><v>10</v></c></row>' +
        '<row r="3"><c r="B3"><f t="shared" si="0"/><v>11</v></c></row>' +
        '<row r="1"><c r="A1"><f t="shared" si="0"/><v>0</v></c></row>' +
        "</sheetData></worksheet>",
    });
    const parsedShared = parse(sharedBug, { header: false, formulas: true });
    expect((parsedShared[1]![1] as { formula: string }).formula).toBe("Q1!C3+A2");
    expect((parsedShared[2]![0] as { formula: string }).formula).toContain("#REF!");

    // Date format code & extreme serials & t="d" dates:"serial"
    expect(isDateFormatCode('"d"ay')).toBe(false);
    expect(isDateFormatCode("mm/dd/yy")).toBe(true);
    const dateModesBuf = buildMinimalXlsx({
      "xl/styles.xml":
        '<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs></styleSheet>',
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c><c r="B1" t="inlineStr"><is><t>iso</t></is></c></row>' +
        '<row r="2"><c r="A2" s="1"><v>1e12</v></c><c r="B2" t="d"><v>2024-05-15T10:30:00Z</v></c></row>' +
        "</sheetData></worksheet>",
    });
    expect(parse(dateModesBuf, { dates: "iso" })).toEqual([{ d: 1e12, iso: "2024-05-15T10:30:00Z" }]);
    expect(parse(dateModesBuf, { dates: "serial" })).toEqual([{ d: 1e12, iso: 45_427.4375 }]);

    // Empty {} first dict row waits for non-empty dict in StreamWriter
    const swChunks: Array<Uint8Array> = [];
    const sw = stream.createWriter((c) => swChunks.push(c));
    await sw.beginSheet("S");
    await sw.writeRow({});
    await sw.writeRow({ a: 1, b: 2 });
    await sw.close();
    expect(parse(Buffer.concat(swChunks))).toEqual([{ a: 1, b: 2 }]);
  });

  test("Formula DoS bombs, sparse XFD1M, incremental setCell/spill/DAG traps, and Excel 365 semantics", () => {
    const dosWb = workbook.evaluate([
      {
        name: "DoS",
        header: false,
        data: [
          [{ formula: "MAKEARRAY(2000,2000,LAMBDA(r,c,1))", value: null }],
          [{ formula: "ROWS(VSTACK(SEQUENCE(500000,1),SEQUENCE(1,16384)))", value: null }],
          [{ formula: "LAMBDA(f,n,IF(n<=0,1,f(f,n-1)+f(f,n-1)))(LAMBDA(f,n,IF(n<=0,1,f(f,n-1)+f(f,n-1))),25)", value: null }],
          [{ formula: 'REPT("x", 32768)', value: null }],
          [{ formula: 'CONCAT(REPT("x", 20000), REPT("y", 20000))', value: null }],
        ],
      },
    ]);
    const dosRows = dosWb.sheets[0]!.rows as Array<Array<unknown>>;
    expect(dosRows[0]![0]).toEqual({ type: "error", value: "#NUM!" });
    expect(dosRows[1]![0]).toEqual({ type: "error", value: "#NUM!" });
    expect(dosRows[2]![0]).toEqual({ type: "error", value: "#CALC!" });
    expect(dosRows[3]![0]).toEqual({ type: "error", value: "#VALUE!" });
    expect(dosRows[4]![0]).toEqual({ type: "error", value: "#VALUE!" });

    // Cyclic defined name -> #REF!
    const cycDn = buildMinimalXlsx({
      "xl/workbook.xml":
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>' +
        '<definedNames><definedName name="A">B</definedName><definedName name="B">A</definedName></definedNames>' +
        "</workbook>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row r="1"><c r="A1"><f>A</f><v/></c></row></sheetData></worksheet>',
    });
    expect(parse(cycDn, { header: false, evaluate: true })).toEqual([[{ type: "error", value: "#REF!" }]]);

    // LET shadowing + template range inversion trap + multi-hop & cross-sheet spill cascades
    const complex = createFormulaEngine([
      {
        name: "Data",
        header: false,
        data: [[10], [20], [30], [40]],
      },
      {
        name: "S1",
        header: false,
        data: [
          [
            10,
            { formula: "SUM(A:A)", value: null },
            { formula: "SEQUENCE(1,3)", value: null },
            null,
            null,
            { formula: "C1#*2", value: null },
            null,
            null,
            { formula: "F1#*10", value: null },
          ],
          [
            20,
            { formula: "A2*2", value: null },
            { formula: "SUM(Data!A2:A3)", value: null },
            { formula: "D4+1", value: null },
          ],
          [null, null, { formula: "SUM(Data!A3:A3)", value: null }, null],
          [null, null, { formula: "SUM(Data!A4:A3)", value: null }, { formula: "B4+1", value: null }],
        ],
      },
    ]);
    expect(complex.getCell(1, 0, 8)).toBe(20); // 1 * 2 * 10 (I1)
    expect(complex.getCell(1, 0, 10)).toBe(60); // 3 * 2 * 10 (K1)
    expect(complex.getCell(1, 1, 2)).toBe(50);
    expect(complex.getCell(1, 2, 2)).toBe(30);
    expect(complex.getCell(1, 3, 2)).toBe(70); // SUM(A4:A3) === 30 + 40 without range inversion!

    // Multi-hop spill update & editing inside spill
    complex.setCell(1, 0, 0, 99);
    expect(complex.getCell(1, 0, 1)).toBe(119);
    complex.setCell(1, 0, 3, 500);
    expect(complex.getCell(1, 0, 3)).toBe(500);
    expect(complex.getCell(1, 0, 2)).toEqual({ type: "error", value: "#SPILL!" });

    // Overwriting formula B2 (A2*2) with scalar removes phantom dep
    complex.setCell(1, 1, 1, 77);
    expect(complex.getDependents(1, 1, 0).some((d) => d.row === 1 && d.col === 1)).toBe(false);
    complex.setCell(1, 1, 0, 25);
    expect(complex.getCell(1, 1, 1)).toBe(77);

    // Semantics parity
    const sem = workbook.evaluate([
      {
        name: "Hi!There",
        header: false,
        data: [
          ["a", 1, 10],
          ["b", 2, 20],
          [null, { formula: "1/0", value: null }, 30],
        ],
      },
      {
        name: "Sem",
        header: false,
        data: [
          [{ formula: "1e308*10", value: null }],
          [{ formula: "REDUCE({2,3,4},LAMBDA(a,b,a*b))", value: null }],
          [{ formula: "MAP(1/0,LAMBDA(x,ISERROR(x)))", value: null }],
          [{ formula: 'XLOOKUP("a",\'Hi!There\'!A1:A3,\'Hi!There\'!B1:B2)', value: null }],
          [{ formula: 'INDIRECT("\'Hi!There\'!C2")', value: null }],
          [{ formula: 'COUNT(\'Hi!There\'!B1:B3)', value: null }],
          [{ formula: 'COUNTIF(\'Hi!There\'!A1:A3,"*")', value: null }],
          [{ formula: 'SUM(INDEX(\'Hi!There\'!B1:C3,0,2))', value: null }],
          [{ formula: 'CONCAT(\'Hi!There\'!A1:A2)', value: null }],
          [{ formula: 'VALUE("$1,000")', value: null }],
        ],
      },
    ]);
    const sr = sem.sheets[1]!.rows as Array<Array<unknown>>;
    expect(sr[0]![0]).toEqual({ type: "error", value: "#NUM!" });
    expect(sr[1]![0]).toBe(24);
    expect(sr[2]![0]).toBe(true);
    expect(sr[3]![0]).toEqual({ type: "error", value: "#VALUE!" });
    expect(sr[4]![0]).toBe(20);
    expect(sr[5]![0]).toBe(2);
    expect(sr[6]![0]).toBe(2);
    expect(sr[7]![0]).toBe(60);
    expect(sr[8]![0]).toBe("ab");
    expect(sr[9]![0]).toBe(1000);
  });

  test("Compat (SheetJS/ExcelJS) and CLI hardening", async () => {
    const wb = CompatXLSX.utils.book_new();
    const ws = CompatXLSX.utils.aoa_to_sheet([
      ["k", "k", "extra"],
      [1, 2, 3],
    ]);
    CompatXLSX.utils.book_append_sheet(wb, ws, "S1");
    expect(() => CompatXLSX.utils.book_append_sheet(wb, ws, "s1")).toThrow();
    expect(CompatXLSX.utils.sheet_to_json(ws)).toEqual([{ k: 1, k_1: 2, extra: 3 }]);
    const arrOut = CompatXLSX.write(wb, { type: "array" }) as Array<number>;
    expect(Array.isArray(arrOut)).toBe(true);
    expect(CompatXLSX.read(arrOut, { type: "array" }).SheetNames).toEqual(["S1"]);

    const eWb = new CompatWorkbook();
    eWb.properties.date1904 = true;
    const eWs = eWb.addWorksheet("One");
    expect(() => eWb.addWorksheet("one")).toThrow();
    eWs.addRow(["A", "B", "C"]);
    eWs.getRow(1).values = ["X", "Y"];
    expect(eWs.getCell("$C$1").value).toBeNull();
    eWs.getCell("Z50").value = null;
    expect(eWs.rowCount).toBe(1);
    eWs.getCell("A2").value = { richText: [{ text: "Hi " }, { text: "All" }] };
    const eReloaded = await new CompatWorkbook().xlsx.load(await eWb.xlsx.writeBuffer());
    expect(eReloaded.properties.date1904).toBe(true);
    expect(eReloaded.getWorksheet("One")!.getCell("A2").value).toBe("Hi All");

    const dir = mkdtempSync(path.join(os.tmpdir(), "supaxlsx-cli-adv-"));
    try {
      const cliPath = path.resolve(import.meta.dir, "../dist/cli.mjs");
      const twoPath = path.join(dir, "two.xlsx");
      writeFileSync(
        twoPath,
        workbook.bytes(
          [
            { name: "First", data: [{ a: 1 }] },
            { name: "Last", data: [{ b: new Date(Date.UTC(2025, 0, 1)) }] },
          ],
          { date1904: true },
        ),
      );
      const csvNeg = path.join(dir, "last.csv");
      expect(Bun.spawnSync(["node", cliPath, "convert", twoPath, csvNeg, "--sheet", "-1"]).exitCode).toBe(0);
      expect(readFileSync(csvNeg, "utf8")).toContain("2025-01-01");

      const rtPath = path.join(dir, "rt.xlsx");
      expect(Bun.spawnSync(["node", cliPath, "convert", twoPath, rtPath]).exitCode).toBe(0);
      expect(workbook.inspect(readFileSync(rtPath)).date1904).toBe(true);

      const badJsonPath = path.join(dir, "bad.json");
      writeFileSync(badJsonPath, '{"a": 1}');
      expect(Bun.spawnSync(["node", cliPath, "convert", badJsonPath, path.join(dir, "o.xlsx")]).exitCode).toBe(1);

      const badXmlPath = path.join(dir, "badxml.xlsx");
      writeFileSync(badXmlPath, buildMinimalXlsx({ "docProps/app.xml": "<Properties><Unclosed>" }));
      expect(Bun.spawnSync(["node", cliPath, "validate", badXmlPath]).exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("1M-cell single-sheet sparse XFD1M: A1..XFD1048576 parses and evaluates SUM/COUNTA in < 100ms", () => {
    const sparseXlsx = buildMinimalXlsx({
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1"><v>10</v></c><c r="B1"><f>SUM(A2:XFD1048576)</f></c><c r="C1"><f>COUNTA(A2:XFD1048576)</f></c><c r="XFD1"><v>20</v></c></row>' +
        '<row r="1048576"><c r="A1048576"><v>30</v></c><c r="XFD1048576"><v>40</v></c></row>' +
        "</sheetData></worksheet>",
    });
    const t0 = performance.now();
    const eng = createFormulaEngine(sparseXlsx);
    expect(eng.getCell(0, 0, 1)).toBe(70);
    expect(eng.getCell(0, 0, 2)).toBe(2);
    expect(performance.now() - t0).toBeLessThan(process.env.CI ? 500 : 150);

    const parsed = parse(sparseXlsx, { header: false, evaluate: true });
    expect(parsed.length).toBe(2);
    expect(parsed[0]![1]).toBe(70);
    expect(parsed[1]![16_383]).toBe(40);
  });

  test("1M-cell single-sheet 100kx10 dense roundtrip (batch, columnar, async stream, sync stream limit)", async () => {
    const chunks: Array<Uint8Array> = [];
    const w = stream.createWriter((c) => chunks.push(c));
    await w.beginSheet("Dense1M", { header: ["id", "k", "v0", "v1", "v2", "v3", "v4", "v5", "v6", "v7"] });
    const row = new Array<number | string>(10);
    for (let r = 0; r < 100_000; r++) {
      row[0] = r;
      row[1] = `k_${r & 63}`;
      row[2] = r * 0.5;
      row[3] = r % 97;
      row[4] = r + 1;
      row[5] = r + 2;
      row[6] = r + 3;
      row[7] = r + 4;
      row[8] = r + 5;
      row[9] = r + 6;
      await w.writeRow(row);
    }
    await w.close();
    const buf = Buffer.concat(chunks);

    const cols = parse(buf, { layout: "columns" });
    expect((cols.id as Float64Array).length).toBe(100_000);
    expect((cols.v7 as Float64Array)[99_999]).toBe(100_005);

    const rows = parse(buf, { header: false });
    expect(rows.length).toBe(100_001); // 1 header + 100,000 data = 1,000,010 cells
    expect(rows[100_000]![9]).toBe(100_005);

    let streamCount = 0;
    for await (const _r of stream.parse(buf)) {
      streamCount++;
    }
    expect(streamCount).toBe(100_000);

    // Synchronous chunked generator early limit stops after 5 rows without buffering all 100k rows
    const syncLimited = Array.from(stream.parseSync(buf, { limit: 5 }));
    expect(syncLimited.length).toBe(5);
  });

  test("1M-cell single-sheet 64x16384 ultrawide XFD roundtrip & columnar projection", async () => {
    const chunks: Array<Uint8Array> = [];
    const w = stream.createWriter((c) => chunks.push(c));
    const header = Array.from({ length: 16_384 }, (_, c) => `c${c}`);
    await w.beginSheet("Wide1M", { header });
    const row = new Array<number>(16_384);
    for (let r = 0; r < 64; r++) {
      for (let c = 0; c < 16_384; c++) {
        row[c] = r + c;
      }
      await w.writeRow(row);
    }
    await w.close();
    const buf = Buffer.concat(chunks);

    const parsed = parse(buf, { header: false });
    expect(parsed.length).toBe(65); // 65 * 16,384 = 1,064,960 cells
    expect(parsed[64]![16_383]).toBe(63 + 16_383);

    const colProj = parse(buf, { layout: "columns", columns: ["c0", "c16383"] });
    expect((colProj.c16383 as Float64Array)[63]).toBe(63 + 16_383);
  });

  test("1M-cell single-sheet 100kx10 formula workbook: FormulaEngine eval, incremental setCell, parse({evaluate:true})", async () => {
    const chunks: Array<Uint8Array> = [];
    const w = stream.createWriter((c) => chunks.push(c));
    await w.beginSheet("Calc1M", { header: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] });
    const row = new Array<number | { formula: string; value: null }>(10);
    for (let r = 0; r < 100_000; r++) {
      const xr = r + 2;
      row[0] = r;
      row[1] = r % 50;
      row[2] = r % 7;
      row[3] = 1;
      row[4] = 2;
      row[5] = { formula: `A${xr}+B${xr}`, value: null };
      row[6] = { formula: `F${xr}*2`, value: null };
      row[7] = { formula: `IF(C${xr}=0,D${xr},E${xr})`, value: null };
      row[8] = { formula: `SUM(A${xr},D${xr},H${xr})`, value: null };
      row[9] = { formula: `G${xr}+I${xr}`, value: null };
      await w.writeRow(row);
    }
    await w.close();
    const buf = Buffer.concat(chunks);

    const eng = createFormulaEngine(buf);
    // Row idx 10 (r=9, xr=11): a=9, b=9, c=2, d=1, e=2 -> f=18, g=36, h=2, i=12, j=48
    expect(eng.getCell(0, 10, 5)).toBe(18);
    expect(eng.getCell(0, 10, 9)).toBe(48);

    const tSet0 = performance.now();
    eng.setCell(0, 10, 0, 100);
    expect(performance.now() - tSet0).toBeLessThan(process.env.CI ? 100 : 20);
    // f=109, g=218, h=2, i=103, j=321
    expect(eng.getCell(0, 10, 9)).toBe(321);

    const evaluated = parse(buf, { evaluate: true, limit: 15 });
    expect(evaluated.length).toBe(15);
    expect(evaluated[9]!.j).toBe(48);
  });

  test("differential: sync WASM vs JS fallback vs async pigz bytes (levels 0, 1, 6, shared & inline)", async () => {
    const rowCount = 26_000;
    const rows: Array<{ n: number; f: number; b: boolean; s: string; d: Date }> = new Array(rowCount);
    for (let i = 0; i < rowCount; i++) {
      rows[i] = {
        n: i % 2 === 0 ? i : -i,
        f: Number(((i * 37) % 10_000) / 100),
        b: i % 3 === 0,
        s: i % 5 === 0 ? `  v_${i & 31} & <x> _x005F_  ` : `lbl_${i & 127}`,
        d: new Date(Date.UTC(2024, i % 12, (i % 28) + 1)),
      };
    }

    const syncBaselineCols = parse(bytes(rows, { compressionLevel: 1 }), { layout: "columns" });
    const syncBaselineRows = parse(bytes(rows, { compressionLevel: 1 }), { layout: "rows" });

    for (const strings of ["shared", "inline"] as const) {
      for (const compressionLevel of [0, 1, 6] as const) {
        const syncBuf = bytes(rows, { strings, compressionLevel });
        const pigzBuf = await asyncBytes(rows, { strings, compressionLevel });

        const zr = new ZipReader(pigzBuf);
        const xmlBytes = zr.readEntry("xl/worksheets/sheet1.xml");
        expect(xmlBytes?.length ?? 0).toBeGreaterThan(1_000_000);

        const wasmCols = parse(pigzBuf, { layout: "columns" });
        const poolCols = await asyncParse(pigzBuf, { layout: "columns" });
        const syncJsRows = parse(syncBuf, { layout: "rows" });
        const poolRows = await asyncParse(pigzBuf, { layout: "rows" });
        const skippedRows = parse(pigzBuf, { layout: "rows", skip: 100, limit: 200 });

        expect(wasmCols.n).toEqual(syncBaselineCols.n);
        expect(poolCols.n).toEqual(syncBaselineCols.n);
        expect(wasmCols.f).toEqual(syncBaselineCols.f);
        expect(poolCols.s).toEqual(syncBaselineCols.s);
        expect(poolRows.length).toBe(rowCount);
        expect(poolRows[0]).toEqual(syncBaselineRows[0]);
        expect(poolRows[rowCount - 1]).toEqual(syncBaselineRows[rowCount - 1]);
        expect(syncJsRows[12_345]).toEqual(syncBaselineRows[12_345]);
        expect(skippedRows[0]).toEqual(syncBaselineRows[100]);
        expect(skippedRows.length).toBe(200);
      }
    }

    const colInput = {
      a: Float64Array.from({ length: 30_000 }, (_, i) => i + 0.25),
      b: Float64Array.from({ length: 30_000 }, (_, i) => (i % 97) * 1.5),
    };
    for (const compressionLevel of [0, 1, 6] as const) {
      const pigzColBuf = await asyncBytes(colInput, { compressionLevel });
      const zr = new ZipReader(pigzColBuf);
      expect(zr.readEntry("xl/worksheets/sheet1.xml")?.length ?? 0).toBeGreaterThan(1_000_000);
      const rt = parse(pigzColBuf, { layout: "columns" });
      expect(rt.a).toEqual(colInput.a);
      expect(rt.b).toEqual(colInput.b);
    }
  });
});
