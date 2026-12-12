import { describe, expect, test } from "bun:test";
import { XLSXFormatError, XLSXLimitError, XLSXSecurityError } from "../src/errors";
import { bytes, parse, stream, workbook } from "../src/sync";
import { ZipStreamWriter } from "../src/zip/writer";

const enc = new TextEncoder();

function buildRawZip(entries: Array<[string, Uint8Array]>, level = 1): Uint8Array {
  const zip = new ZipStreamWriter({ compressionLevel: level });
  for (const [name, data] of entries) {
    zip.writeEntry(name, data);
  }
  return zip.finish();
}

describe("red-team security & malformed input hardening", () => {
  test("rejects ZIP bomb exceeding maxEntryUncompressedBytes or maxCompressionRatio without OOM", async () => {
    // 12 MB of repetitive XML compresses to ~15 KB (ratio ~800:1)
    const bigRow = '<row><c t="inlineStr"><is><t>AAAAAAAAAAAA</t></is></c></row>'.repeat(10_000);
    const xml = `<?xml version="1.0"?><worksheet><sheetData>${bigRow}</sheetData></worksheet>`;
    const bombBuf = buildRawZip(
      [
        [
          "xl/workbook.xml",
          enc.encode('<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
        ],
        [
          "xl/_rels/workbook.xml.rels",
          enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
        ],
        ["xl/worksheets/sheet1.xml", enc.encode(xml)],
      ],
      9,
    );

    expect(() =>
      parse(bombBuf, {
        limits: { maxEntryUncompressedBytes: 256 * 1024 },
      }),
    ).toThrow(XLSXLimitError);

    expect(() =>
      parse(bombBuf, {
        limits: { maxCompressionRatio: 20, ratioGraceBytes: 100 * 1024 },
      }),
    ).toThrow(XLSXLimitError);

    let streamFailed = false;
    try {
      for await (const _row of stream.parse(bombBuf, {
        limits: { maxEntryUncompressedBytes: 256 * 1024 },
      })) {
        // should abort inside inflate
      }
    } catch (error) {
      streamFailed = error instanceof XLSXLimitError;
    }
    expect(streamFailed).toBe(true);
  });

  test("rejects ZIP slip path traversal, absolute paths, and NUL bytes", () => {
    for (const badPath of ["../evil.xml", "xl/../../etc/passwd", "/etc/passwd", String.raw`C:\evil.xml`, "xl/bad\0.xml"]) {
      // Craft central directory filename directly using ZipStreamWriter on safe name, then patch filename bytes
      const safeName = "a".repeat(badPath.length);
      const buf = buildRawZip([[safeName, enc.encode("x")]]);
      const nameBytes = enc.encode(badPath);
      const patched = buf.slice();
      for (let i = 0; i < patched.length - safeName.length; i++) {
        let match = true;
        for (let k = 0; k < safeName.length; k++) {
          if (patched[i + k] !== 0x61) {
            match = false;
            break;
          }
        }
        if (match) {
          patched.set(nameBytes, i);
        }
      }
      expect(() => workbook.inspect(patched)).toThrow(XLSXSecurityError);
    }
  });

  test("rejects duplicate ZIP entries", () => {
    const dupBuf = buildRawZip([
      ["xl/workbook.xml", enc.encode("<workbook><sheets/></workbook>")],
      ["xl/workbook.xml", enc.encode("<workbook><sheets/></workbook>")],
    ]);
    expect(() => workbook.inspect(dupBuf)).toThrow(XLSXSecurityError);
  });

  test("rejects XML DOCTYPE / ENTITY (XXE) declarations", () => {
    const xxeSheet =
      '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet><sheetData/></worksheet>';
    const buf = buildRawZip([
      [
        "xl/workbook.xml",
        enc.encode('<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      ],
      [
        "xl/_rels/workbook.xml.rels",
        enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      ],
      ["xl/worksheets/sheet1.xml", enc.encode(xxeSheet)],
    ]);
    expect(() => parse(buf)).toThrow(XLSXSecurityError);

    const xxeWb = buildRawZip([
      ["xl/workbook.xml", enc.encode('<?xml version="1.0"?><!DOCTYPE workbook><workbook/>')],
    ]);
    expect(() => workbook.inspect(xxeWb)).toThrow(XLSXSecurityError);
  });

  test("rejects corrupt CRC32, truncated DEFLATE, and invalid UTF-8 bytes", () => {
    const valid = bytes([{ a: 1, b: "hello" }]);
    // Flip a byte inside the ZIP payload to break CRC32 or DEFLATE
    const corrupted = valid.slice();
    const mid = Math.floor(corrupted.length / 2);
    corrupted[mid] = (corrupted[mid] ?? 0) ^ 0xff;
    expect(() => parse(corrupted)).toThrow();

    // Truncated archive
    expect(() => workbook.inspect(valid.subarray(0, 20))).toThrow(XLSXFormatError);

    // Invalid UTF-8 inside worksheet XML
    const badUtf8Sheet = new Uint8Array([
      ...enc.encode('<?xml version="1.0"?><worksheet><sheetData><row><c t="inlineStr"><is><t>'),
      0xff,
      0xfe,
      ...enc.encode("</t></is></c></row></sheetData></worksheet>"),
    ]);
    const badUtf8Zip = buildRawZip([
      [
        "xl/workbook.xml",
        enc.encode('<workbook><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      ],
      [
        "xl/_rels/workbook.xml.rels",
        enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      ],
      ["xl/worksheets/sheet1.xml", badUtf8Sheet],
    ]);
    expect(() => parse(badUtf8Zip)).toThrow(XLSXSecurityError);
  });

  test("preserves __proto__, constructor, and prototype headers/sheet names without polluting Object.prototype", () => {
    const buf = workbook.bytes(
      [
        {
          name: "__proto__",
          data: [
            ["__proto__", "constructor", "prototype", "safe"],
            ["polluted", "ctor", "proto", 123],
          ],
        },
      ],
      { strings: "shared" },
    );

    const parsed = parse(buf, { sheet: "__proto__" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const row = parsed[0]!;
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(Object.hasOwn(row, "__proto__")).toBe(true);
    expect(row["__proto__"]).toBe("polluted");
    expect(Object.getOwnPropertyDescriptor(row, "constructor")?.value).toBe("ctor");
    expect(Object.getOwnPropertyDescriptor(row, "prototype")?.value).toBe("proto");
    expect(row.safe).toBe(123);

    const cols = parse(buf, { sheet: "__proto__", layout: "columns" });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(cols, "__proto__")).toBe(true);
    expect(cols["__proto__"]).toEqual(["polluted"]);
  });
});
