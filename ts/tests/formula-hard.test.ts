import { describe, expect, test } from "bun:test";
import type { EncodeCell } from "../src/sync";
import { createFormulaEngine, workbook } from "../src/sync";

function norm(v: unknown): unknown {
  if (v === null || v === undefined) {
    return null;
  }
  if (typeof v === "object" && "value" in v && typeof v.value === "string") {
    if ("type" in v && v.type === "error") {
      return v.value;
    }
    if (v.value.startsWith("#")) {
      return v.value;
    }
  }
  return v;
}

function evalSingle(formula: string, dataRows: Array<Array<EncodeCell>> = []): unknown {
  const rows: Array<Array<EncodeCell>> = [
    [{ formula, value: null }],
    ...dataRows,
  ];
  const wb = workbook.evaluate([{ name: "S", header: false, data: rows }]);
  const sheetRows = wb.sheets[0]!.rows as Array<Array<unknown>>;
  return norm(sheetRows[0]![0]);
}

function evalGrid(data: Array<Array<EncodeCell>>): Array<Array<unknown>> {
  const wb = workbook.evaluate([{ name: "S", header: false, data }]);
  const sheetRows = wb.sheets[0]!.rows as Array<Array<unknown>>;
  return sheetRows.map((row) => row.map((cell) => norm(cell)));
}

// Minimal uncompressed (STORE) ZIP writer for building real OOXML .xlsx fixtures with xl/tables/*.xml
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) === 1 ? (0xED_B8_83_20 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xFF_FF_FF_FF;
  for (const byte of data) {
    c = CRC_TABLE[(c ^ byte) & 0xFF]! ^ (c >>> 8);
  }
  return (c ^ 0xFF_FF_FF_FF) >>> 0;
}

function buildStoreZip(entries: Array<[string, string]>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = enc.encode(name);
    const dataBytes = enc.encode(content);
    const crc = crc32(dataBytes);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04_03_4B_50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02_01_4B_50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06_05_4B_50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = new Uint8Array(offset + centralSize + 22);
  let pos = 0;
  for (const p of localParts) {
    total.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    total.set(p, pos);
    pos += p.length;
  }
  total.set(eocd, pos);
  return total;
}

const OOXML_CT = "application/vnd.openxmlformats-";
const OOXML_RT = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const OOXML_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const OOXML_SS_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

// ---------------------------------------------------------------------------
// 1. Financial Numerical Traps
// ---------------------------------------------------------------------------
describe("1. Financial Numerical Traps", () => {
  test("XIRR: negative IRR, extreme high IRR, unsorted dates, sign/length errors, 1900 leap-year boundary", () => {
    // 2024 is a leap year: DATE(2024,1,1)=45292, DATE(2025,1,1)=45658 (diff=366)
    // -1000 + 800/(1+r)^(366/365) = 0 => r = 0.8^(365/366) - 1
    const negExpected = 0.8 ** (365 / 366) - 1;
    // -100 on 2024-01-01, +500 on 2024-07-02 (diff=183) => r = 5^(365/183) - 1 (~2378%)
    const highExpected = 5 ** (365 / 183) - 1;
    // 1900 leap-year boundary: DATE(1900,1,1)=1, DATE(1901,1,1)=367 (Excel serial includes phantom 1900-02-29 => diff=366)
    const y1900Expected = 1.1 ** (365 / 366) - 1;

    const rows = evalGrid([
      // Row 1 (0): negative IRR data (A1:B1 values, C1:D1 dates)
      [-1000, 800, { formula: "DATE(2024,1,1)", value: null }, { formula: "DATE(2025,1,1)", value: null }],
      // Row 2 (1): extreme high IRR data
      [-100, 500, { formula: "DATE(2024,1,1)", value: null }, { formula: "DATE(2024,7,2)", value: null }],
      // Row 3 (2): sorted 3-cf data
      [-1000, 400, 800, { formula: "DATE(2024,1,1)", value: null }, { formula: "DATE(2024,7,1)", value: null }, { formula: "DATE(2025,1,1)", value: null }],
      // Row 4 (3): unsorted 3-cf data (d0 still earliest, middle and last swapped)
      [-1000, 800, 400, { formula: "DATE(2024,1,1)", value: null }, { formula: "DATE(2025,1,1)", value: null }, { formula: "DATE(2024,7,1)", value: null }],
      // Row 5 (4): all-positive & all-negative
      [100, 200, -100, -200],
      // Row 6 (5): 1900 leap-year boundary
      [-1000, 1100, { formula: "DATE(1900,1,1)", value: null }, { formula: "DATE(1901,1,1)", value: null }],
      // Row 7 (6): formulas
      [
        { formula: "XIRR(A1:B1, C1:D1)", value: null },
        { formula: "XIRR(A2:B2, C2:D2, 10)", value: null },
        { formula: "XIRR(A3:C3, D3:F3)", value: null },
        { formula: "XIRR(A4:C4, D4:F4)", value: null },
        { formula: "XIRR(A5:B5, C1:D1)", value: null },
        { formula: "XIRR(C5:D5, C1:D1)", value: null },
        { formula: "XIRR(A3:C3, C1:D1)", value: null },
        { formula: "XIRR(A6:B6, C6:D6)", value: null },
      ],
    ]);

    const res = rows[6]!;
    expect(res[0] as number).toBeCloseTo(negExpected, 7);
    expect(res[1] as number).toBeCloseTo(highExpected, 5);
    expect(res[2] as number).toBeCloseTo(res[3] as number, 9); // unsorted == sorted
    expect(res[4]).toBe("#NUM!"); // all-positive
    expect(res[5]).toBe("#NUM!"); // all-negative
    expect(res[6]).toBe("#NUM!"); // mismatched lengths
    expect(res[7] as number).toBeCloseTo(y1900Expected, 7);
  });

  test("XNPV: rate <= -1 (#NUM!), rate = 0 exact sum, dates earlier than d0 (#NUM!)", () => {
    const rows = evalGrid([
      [-1000, 450, 725],
      [{ formula: "DATE(2024,1,1)", value: null }, { formula: "DATE(2024,6,15)", value: null }, { formula: "DATE(2025,1,1)", value: null }],
      [{ formula: "DATE(2025,1,1)", value: null }, { formula: "DATE(2024,6,15)", value: null }, { formula: "DATE(2024,1,1)", value: null }],
      [
        { formula: "XNPV(-1, A1:C1, A2:C2)", value: null },
        { formula: "XNPV(-1.5, A1:C1, A2:C2)", value: null },
        { formula: "XNPV(0, A1:C1, A2:C2)", value: null },
        { formula: "XNPV(0.1, A1:C1, A3:C3)", value: null },
      ],
    ]);

    const res = rows[3]!;
    expect(res[0]).toBe("#NUM!");
    expect(res[1]).toBe("#NUM!");
    expect(res[2]).toBe(175); // exact sum -1000 + 450 + 725
    expect(res[3]).toBe("#NUM!"); // dates earlier than d0
  });

  test("MIRR: all-same-sign (#DIV/0!) and zero finance/reinvest rates", () => {
    const rows = evalGrid([
      [100, 200, 300],
      [-100, -200, -300],
      [-1000, 400, 400, 400],
      [
        { formula: "MIRR(A1:C1, 0.1, 0.12)", value: null },
        { formula: "MIRR(A2:C2, 0.1, 0.12)", value: null },
        { formula: "MIRR(A3:D3, 0, 0)", value: null },
      ],
    ]);

    const res = rows[3]!;
    expect(res[0]).toBe("#DIV/0!");
    expect(res[1]).toBe("#DIV/0!");
    // With finance=0, reinvest=0: (1200 / 1000)^(1/3) - 1
    expect(res[2] as number).toBeCloseTo(1.2 ** (1 / 3) - 1, 9);
  });

  test("IPMT + PPMT == PMT exact identity across all periods 1..12 for type=0 and type=1, plus bounds", () => {
    const rate = 0.06 / 12;
    const nper = 12;
    const pv = 10_000;
    const formulaRows: Array<Array<EncodeCell>> = [];

    for (const payType of [0, 1]) {
      for (let per = 1; per <= nper; per++) {
        formulaRows.push([
          { formula: `IPMT(${rate}, ${per}, ${nper}, ${pv}, 0, ${payType})`, value: null },
          { formula: `PPMT(${rate}, ${per}, ${nper}, ${pv}, 0, ${payType})`, value: null },
          { formula: `PMT(${rate}, ${nper}, ${pv}, 0, ${payType})`, value: null },
        ]);
      }
    }
    // Out-of-bounds periods
    formulaRows.push([
      { formula: `IPMT(${rate}, 0, ${nper}, ${pv})`, value: null },
      { formula: `IPMT(${rate}, 13, ${nper}, ${pv})`, value: null },
      { formula: `PPMT(${rate}, 0, ${nper}, ${pv})`, value: null },
      { formula: `PPMT(${rate}, 13, ${nper}, ${pv})`, value: null },
    ]);

    const res = evalGrid(formulaRows);
    for (let i = 0; i < nper * 2; i++) {
      const ipmt = res[i]![0] as number;
      const ppmt = res[i]![1] as number;
      const pmt = res[i]![2] as number;
      expect(ipmt + ppmt).toBeCloseTo(pmt, 9);
    }

    const errRow = res[nper * 2]!;
    expect(errRow[0]).toBe("#NUM!");
    expect(errRow[1]).toBe("#NUM!");
    expect(errRow[2]).toBe("#NUM!");
    expect(errRow[3]).toBe("#NUM!");
  });

  test("CUMIPMT / CUMPRINC exact sum parity vs SUM(IPMT/PPMT) and invalid argument #NUM!", () => {
    const rate = 0.08 / 12;
    const nper = 12;
    const pv = 25_000;
    const rows: Array<Array<EncodeCell>> = [];

    for (let per = 1; per <= nper; per++) {
      rows.push([
        { formula: `IPMT(${rate}, ${per}, ${nper}, ${pv}, 0, 0)`, value: null },
        { formula: `PPMT(${rate}, ${per}, ${nper}, ${pv}, 0, 0)`, value: null },
        { formula: `IPMT(${rate}, ${per}, ${nper}, ${pv}, 0, 1)`, value: null },
        { formula: `PPMT(${rate}, ${per}, ${nper}, ${pv}, 0, 1)`, value: null },
      ]);
    }
    // Row 13 (index 12): parity checks over periods [3, 9]; Row 14 (index 13): invalid arguments -> #NUM!
    rows.push(
      [
        { formula: `CUMIPMT(${rate}, ${nper}, ${pv}, 3, 9, 0)`, value: null },
        { formula: "SUM(A3:A9)", value: null },
        { formula: `CUMPRINC(${rate}, ${nper}, ${pv}, 3, 9, 0)`, value: null },
        { formula: "SUM(B3:B9)", value: null },
        { formula: `CUMIPMT(${rate}, ${nper}, ${pv}, 1, 12, 1)`, value: null },
        { formula: "SUM(C1:C12)", value: null },
        { formula: `CUMPRINC(${rate}, ${nper}, ${pv}, 1, 12, 1)`, value: null },
        { formula: "SUM(D1:D12)", value: null },
      ],
      [
        { formula: `CUMIPMT(${rate}, ${nper}, ${pv}, 5, 3, 0)`, value: null }, // start > end
        { formula: `CUMIPMT(${rate}, ${nper}, ${pv}, 0, 3, 0)`, value: null }, // start < 1
        { formula: `CUMIPMT(0, ${nper}, ${pv}, 1, 3, 0)`, value: null }, // rate <= 0
        { formula: `CUMIPMT(${rate}, ${nper}, ${pv}, 1, 3, 2)`, value: null }, // type not in {0, 1}
        { formula: `CUMPRINC(${rate}, ${nper}, ${pv}, 5, 3, 0)`, value: null },
        { formula: `CUMPRINC(${rate}, ${nper}, ${pv}, 0, 3, 0)`, value: null },
        { formula: `CUMPRINC(-0.01, ${nper}, ${pv}, 1, 3, 0)`, value: null },
        { formula: `CUMPRINC(${rate}, ${nper}, ${pv}, 1, 3, -1)`, value: null },
      ],
    );

    const res = evalGrid(rows);
    const parity = res[12]!;
    expect(parity[0] as number).toBeCloseTo(parity[1] as number, 8);
    expect(parity[2] as number).toBeCloseTo(parity[3] as number, 8);
    expect(parity[4] as number).toBeCloseTo(parity[5] as number, 8);
    expect(parity[6] as number).toBeCloseTo(parity[7] as number, 8);
    expect(parity[6] as number).toBeCloseTo(-pv, 8); // full-term cumulative principal == -pv

    for (const errVal of res[13]!) {
      expect(errVal).toBe("#NUM!");
    }
  });

  test("DB, DDB, SLN, SYD: partial-year month=7, custom factor 1.5, period > life, zero/negative life", () => {
    const rows = evalGrid([
      [
        { formula: "DB(10000, 1000, 5, 1, 7)", value: null },
        { formula: "DB(10000, 1000, 5, 6, 7)", value: null }, // partial final year (life + 1 allowed when month < 12)
        { formula: "DB(10000, 1000, 5, 7, 7)", value: null }, // period > life + 1 -> #NUM!
        { formula: "DB(10000, 1000, 5, 6, 12)", value: null }, // period > life with full year -> #NUM!
        { formula: "DDB(10000, 1000, 5, 1, 1.5)", value: null },
        { formula: "DDB(10000, 1000, 5, 6, 2)", value: null }, // period > life -> #NUM!
        { formula: "SLN(10000, 1000, 5)", value: null },
        { formula: "SLN(10000, 1000, 0)", value: null }, // zero life -> #DIV/0!
        { formula: "SYD(10000, 1000, 5, 1)", value: null },
        { formula: "SYD(10000, 1000, 0, 1)", value: null }, // zero life -> #NUM! or #DIV/0!
        { formula: "SYD(10000, 1000, -5, 1)", value: null }, // negative life -> #NUM!
        { formula: "DDB(10000, 1000, -5, 1)", value: null }, // negative life -> #NUM!
      ],
    ]);

    const r = rows[0]!;
    expect(r[0] as number).toBeCloseTo(2152.5, 6);
    expect(r[1] as number).toBeCloseTo(191.27749951, 5);
    expect(r[2]).toBe("#NUM!");
    expect(r[3]).toBe("#NUM!");
    expect(r[4] as number).toBeCloseTo(3000, 8);
    expect(r[5]).toBe("#NUM!");
    expect(r[6] as number).toBeCloseTo(1800, 8);
    expect(r[7]).toBe("#DIV/0!");
    expect(r[8] as number).toBeCloseTo(3000, 8);
    expect(["#NUM!", "#DIV/0!"].includes(String(r[9]))).toBe(true);
    expect(r[10]).toBe("#NUM!");
    expect(r[11]).toBe("#NUM!");
  });
});

// ---------------------------------------------------------------------------
// 2. Calendar & Day-Count Traps
// ---------------------------------------------------------------------------
describe("2. Calendar & Day-Count Traps", () => {
  test("YEARFRAC across all 5 bases (0..4), leap years, Feb 28/29/30/31 US vs EU, multi-year basis=1, reversed dates, invalid basis", () => {
    const rows = evalGrid([
      // 2020 leap year Jan 1 -> Jul 1 (182 actual days)
      [
        { formula: "YEARFRAC(DATE(2020,1,1), DATE(2020,7,1), 0)", value: null },
        { formula: "YEARFRAC(DATE(2020,1,1), DATE(2020,7,1), 1)", value: null },
        { formula: "YEARFRAC(DATE(2020,1,1), DATE(2020,7,1), 2)", value: null },
        { formula: "YEARFRAC(DATE(2020,1,1), DATE(2020,7,1), 3)", value: null },
        { formula: "YEARFRAC(DATE(2020,1,1), DATE(2020,7,1), 4)", value: null },
      ],
      // Feb 29 2020 -> Feb 28 2021 US NASD (0) vs Actual/Actual (1) vs European (4)
      [
        { formula: "YEARFRAC(DATE(2020,2,29), DATE(2021,2,28), 0)", value: null },
        { formula: "YEARFRAC(DATE(2020,2,29), DATE(2021,2,28), 1)", value: null },
        { formula: "YEARFRAC(DATE(2020,2,29), DATE(2021,2,28), 4)", value: null },
        // Multi-year basis=1: 2020 (366) + 2021 (365) = 731 days; avg(366,365,365) = 1096/3 => 2193/1096
        { formula: "YEARFRAC(DATE(2020,1,1), DATE(2022,1,1), 1)", value: null },
        // Reversed start > end must be symmetric positive
        { formula: "YEARFRAC(DATE(2024,7,1), DATE(2024,1,1), 1)", value: null },
      ],
      // Invalid basis -> #NUM!
      [
        { formula: "YEARFRAC(DATE(2024,1,1), DATE(2024,7,1), -1)", value: null },
        { formula: "YEARFRAC(DATE(2024,1,1), DATE(2024,7,1), 5)", value: null },
      ],
    ]);

    const r0 = rows[0]!;
    expect(r0[0] as number).toBeCloseTo(180 / 360, 8);
    expect(r0[1] as number).toBeCloseTo(182 / 366, 8);
    expect(r0[2] as number).toBeCloseTo(182 / 360, 8);
    expect(r0[3] as number).toBeCloseTo(182 / 365, 8);
    expect(r0[4] as number).toBeCloseTo(180 / 360, 8);

    const r1 = rows[1]!;
    expect(r1[0] as number).toBeCloseTo(1, 8);
    expect(r1[1] as number).toBeCloseTo(365 / 366, 8);
    expect(r1[2] as number).toBeCloseTo(359 / 360, 8);
    expect(r1[3] as number).toBeCloseTo(2193 / 1096, 8);
    expect(r1[4] as number).toBeCloseTo(182 / 366, 8);

    expect(rows[2]![0]).toBe("#NUM!");
    expect(rows[2]![1]).toBe("#NUM!");
  });

  test("DAYS360: US (FALSE) vs European (TRUE) on Jan 31 -> Mar 31, Jan 29 -> Mar 31, Feb 28 -> Mar 31", () => {
    const rows = evalGrid([
      [
        { formula: "DAYS360(DATE(2024,1,31), DATE(2024,3,31), FALSE)", value: null },
        { formula: "DAYS360(DATE(2024,1,31), DATE(2024,3,31), TRUE)", value: null },
        { formula: "DAYS360(DATE(2024,1,29), DATE(2024,3,31), FALSE)", value: null },
        { formula: "DAYS360(DATE(2024,1,29), DATE(2024,3,31), TRUE)", value: null },
        { formula: "DAYS360(DATE(2023,2,28), DATE(2023,3,31), FALSE)", value: null },
        { formula: "DAYS360(DATE(2023,2,28), DATE(2023,3,31), TRUE)", value: null },
      ],
    ]);

    expect(rows[0]).toEqual([60, 60, 62, 61, 31, 32]);
  });

  test("WEEKNUM return types 1, 2, 11..17, 21 on Jan 1 / Dec 31 boundary years", () => {
    const returnTypes = [1, 2, 11, 12, 13, 14, 15, 16, 17, 21];
    const rows = evalGrid([
      returnTypes.map((t) => ({ formula: `WEEKNUM(DATE(2016,1,4), ${t})`, value: null })),
      returnTypes.map((t) => ({ formula: `WEEKNUM(DATE(2015,12,31), ${t})`, value: null })),
      returnTypes.map((t) => ({ formula: `WEEKNUM(DATE(2020,12,31), ${t})`, value: null })),
      returnTypes.map((t) => ({ formula: `WEEKNUM(DATE(2021,1,1), ${t})`, value: null })),
    ]);

    expect(rows[0]).toEqual([2, 2, 2, 1, 1, 1, 1, 2, 2, 1]);
    expect(rows[1]).toEqual([53, 53, 53, 53, 53, 53, 53, 53, 53, 53]);
    expect(rows[2]).toEqual([53, 53, 53, 53, 53, 54, 53, 53, 53, 53]); // Thu-start leap year hits week 54!
    expect(rows[3]).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 53]);
  });

  test("ISOWEEKNUM on 53-week years and ISO year-rollover boundary dates", () => {
    const rows = evalGrid([
      [
        { formula: "ISOWEEKNUM(DATE(2015,12,31))", value: null },
        { formula: "ISOWEEKNUM(DATE(2020,12,31))", value: null },
        { formula: "ISOWEEKNUM(DATE(2021,1,1))", value: null },
        { formula: "ISOWEEKNUM(DATE(2019,12,30))", value: null },
        { formula: "ISOWEEKNUM(DATE(2024,12,30))", value: null },
      ],
    ]);

    expect(rows[0]).toEqual([53, 53, 53, 1, 1]);
  });

  test("NETWORKDAYS.INTL / WORKDAY.INTL: all-weekend mask, invalid mask length, weekend holiday dedup, negative & reversed", () => {
    const rows = evalGrid([
      // Holidays: 2024-01-06 (Sat) and 2024-01-08 (Mon)
      [{ formula: "DATE(2024,1,6)", value: null }, { formula: "DATE(2024,1,8)", value: null }],
      [
        // Invalid masks -> #VALUE!
        { formula: "NETWORKDAYS.INTL(DATE(2024,1,1), DATE(2024,1,10), \"1111111\")", value: null },
        { formula: "NETWORKDAYS.INTL(DATE(2024,1,1), DATE(2024,1,10), \"001\")", value: null },
        { formula: "WORKDAY.INTL(DATE(2024,1,1), 5, \"1111111\")", value: null },
        { formula: "WORKDAY.INTL(DATE(2024,1,1), 5, \"001\")", value: null },
        // Mon Jan 1 .. Fri Jan 12 = 10 weekdays; Sat Jan 6 holiday must NOT be double-subtracted, only Mon Jan 8 => 9
        { formula: "NETWORKDAYS.INTL(DATE(2024,1,1), DATE(2024,1,12), \"0000011\", A1:B1)", value: null },
        // Reversed start > end => -9
        { formula: "NETWORKDAYS.INTL(DATE(2024,1,12), DATE(2024,1,1), \"0000011\", A1:B1)", value: null },
        // Negative days in WORKDAY.INTL: Fri Jan 12 minus 5 workdays (skipping Sat/Sun & Mon Jan 8 holiday) => Thu Jan 4
        { formula: "WORKDAY.INTL(DATE(2024,1,12), -5, \"0000011\", A1:B1)", value: null },
        { formula: "DATE(2024,1,4)", value: null },
      ],
    ]);

    const res = rows[1]!;
    expect(res[0]).toBe("#VALUE!");
    expect(res[1]).toBe("#VALUE!");
    expect(res[2]).toBe("#VALUE!");
    expect(res[3]).toBe("#VALUE!");
    expect(res[4]).toBe(9);
    expect(res[5]).toBe(-9);
    expect(res[6]).toBe(res[7]);
  });
});

// ---------------------------------------------------------------------------
// 3. Numerical Stability & Statistics Traps
// ---------------------------------------------------------------------------
describe("3. Numerical Stability & Statistics Traps", () => {
  test("Catastrophic cancellation: STDEV.S and VAR.S on [1e9+1, 1e9+2, 1e9+3] equal 1.0 within 1e-9", () => {
    const rows = evalGrid([
      [1_000_000_001, 1_000_000_002, 1_000_000_003],
      [
        { formula: "STDEV.S(A1:C1)", value: null },
        { formula: "VAR.S(A1:C1)", value: null },
      ],
    ]);

    expect(Math.abs((rows[1]![0] as number) - 1)).toBeLessThan(1e-9);
    expect(Math.abs((rows[1]![1] as number) - 1)).toBeLessThan(1e-9);
  });

  test("STDEVA/VARA count TRUE=1, FALSE=0, text=0 while STDEV/VAR ignore text and booleans in ranges", () => {
    // Range: [10, 20, TRUE, FALSE, "abc"]
    // STDEV/VAR see [10, 20] => mean=15, var.s=50, stdev.s=sqrt(50)
    // STDEVA/VARA see [10, 20, 1, 0, 0] => mean=6.2, sum((x-6.2)^2) = 14.44+190.44+27.04+38.44+38.44 = 308.8, var.s = 77.2
    const rows = evalGrid([
      [10, 20, true, false, "abc"],
      [
        { formula: "VAR.S(A1:E1)", value: null },
        { formula: "STDEV.S(A1:E1)", value: null },
        { formula: "VARA(A1:E1)", value: null },
        { formula: "STDEVA(A1:E1)", value: null },
      ],
    ]);

    const res = rows[1]!;
    expect(res[0] as number).toBeCloseTo(50, 8);
    expect(res[1] as number).toBeCloseTo(Math.sqrt(50), 8);
    expect(res[2] as number).toBeCloseTo(77.2, 8);
    expect(res[3] as number).toBeCloseTo(Math.sqrt(77.2), 8);
  });

  test("PERCENTILE.EXC / QUARTILE.EXC boundary #NUM! conditions", () => {
    // n = 4 => valid k for PERCENTILE.EXC is strictly within [1/5, 4/5] = [0.2, 0.8]
    const rows = evalGrid([
      [10, 20, 30, 40],
      [
        { formula: "PERCENTILE.EXC(A1:D1, 0)", value: null },
        { formula: "PERCENTILE.EXC(A1:D1, 1)", value: null },
        { formula: "PERCENTILE.EXC(A1:D1, 0.19)", value: null }, // < 1/(n+1)
        { formula: "PERCENTILE.EXC(A1:D1, 0.81)", value: null }, // > n/(n+1)
        { formula: "PERCENTILE.EXC(A1:D1, 0.2)", value: null }, // exact lower bound = 10
        { formula: "PERCENTILE.EXC(A1:D1, 0.8)", value: null }, // exact upper bound = 40
        { formula: "QUARTILE.EXC(A1:D1, 0)", value: null },
        { formula: "QUARTILE.EXC(A1:D1, 4)", value: null },
      ],
    ]);

    const res = rows[1]!;
    expect(res[0]).toBe("#NUM!");
    expect(res[1]).toBe("#NUM!");
    expect(res[2]).toBe("#NUM!");
    expect(res[3]).toBe("#NUM!");
    expect(res[4] as number).toBeCloseTo(10, 8);
    expect(res[5] as number).toBeCloseTo(40, 8);
    expect(res[6]).toBe("#NUM!");
    expect(res[7]).toBe("#NUM!");
  });

  test("PERCENTRANK.INC vs PERCENTRANK.EXC interpolation/ties and RANK.EQ vs RANK.AVG multi-way ties", () => {
    const rows = evalGrid([
      [1, 2, 3, 4, 5],
      [10, 20, 20, 20, 50], // 3-way tie at 20
      [
        { formula: "PERCENTRANK.INC(A1:E1, 2.5)", value: null },
        { formula: "PERCENTRANK.EXC(A1:E1, 2.5, 4)", value: null },
        { formula: "PERCENTRANK.INC(A2:E2, 20)", value: null }, // 1 value < 20 out of n-1=4 => 0.25
        { formula: "RANK.EQ(20, A2:E2, 0)", value: null }, // desc: 50 is 1, three 20s tie at 2
        { formula: "RANK.AVG(20, A2:E2, 0)", value: null }, // desc: avg(2,3,4) = 3
        { formula: "RANK.EQ(20, A2:E2, 1)", value: null }, // asc: 10 is 1, three 20s tie at 2
        { formula: "RANK.AVG(20, A2:E2, 1)", value: null }, // asc: avg(2,3,4) = 3
      ],
    ]);

    const res = rows[2]!;
    expect(res[0] as number).toBeCloseTo(0.375, 8);
    expect(res[1] as number).toBeCloseTo(0.4166, 8); // truncated to 4 digits
    expect(res[2] as number).toBeCloseTo(0.25, 8);
    expect(res[3]).toBe(2);
    expect(res[4]).toBe(3);
    expect(res[5]).toBe(2);
    expect(res[6]).toBe(3);
  });

  test("NORM.INV(NORM.DIST(x, mu, sigma, TRUE), mu, sigma) roundtrip across extreme tails z in [-5..5] and bounds", () => {
    const mu = 100;
    const sigma = 15;
    const zScores = [-5, -3, -1, 0, 1, 3, 5];
    const formulaRow: Array<EncodeCell> = zScores.map((z) => {
      const x = mu + z * sigma;
      return {
        formula: `NORM.INV(NORM.DIST(${x}, ${mu}, ${sigma}, TRUE), ${mu}, ${sigma})`,
        value: null,
      };
    });
    const rows = evalGrid([
      formulaRow,
      [
        { formula: "NORM.S.INV(0)", value: null },
        { formula: "NORM.S.INV(1)", value: null },
      ],
    ]);

    for (let i = 0; i < zScores.length; i++) {
      const expected = mu + zScores[i]! * sigma;
      expect(rows[0]![i] as number).toBeCloseTo(expected, 5);
    }
    expect(rows[1]![0]).toBe("#NUM!");
    expect(rows[1]![1]).toBe("#NUM!");
  });

  test("CORREL/SLOPE/INTERCEPT/RSQ/STEYX edge errors, SKEW/KURT min counts, and FREQUENCY overflow/empty bins", () => {
    const rows = evalGrid([
      [5, 5, 5], // constant series
      [1, 2, 3],
      [10, 20, 30, 40], // mismatched size
      [1, 5, 15, 25, 50], // data for FREQUENCY
      [10, 20, 30], // bins: <=10 -> [1,5]=2, <=20 -> [15]=1, <=30 -> [25]=1, >30 -> [50]=1; test empty bin below
      [10, 12, 30], // bins with empty middle bin (10..12 has 0 items): <=10 -> 2, <=12 -> 0, <=30 -> 2, >30 -> 1
      [
        { formula: "CORREL(A1:C1, A2:C2)", value: null },
        { formula: "SLOPE(A2:C2, A1:C1)", value: null },
        { formula: "INTERCEPT(A2:C2, A1:C1)", value: null },
        { formula: "RSQ(A1:C1, A2:C2)", value: null },
        { formula: "STEYX(A2:C2, A1:C1)", value: null },
        { formula: "CORREL(A2:A2, B2:B2)", value: null }, // single pair -> #DIV/0!
        { formula: "CORREL(A2:C2, A3:D3)", value: null }, // mismatched sizes -> #N/A
        { formula: "SKEW(A2:B2)", value: null }, // < 3 points -> #DIV/0!
        { formula: "KURT(A2:C2)", value: null }, // < 4 points -> #DIV/0!
        { formula: "TEXTJOIN(\",\", FALSE, FREQUENCY(A4:E4, A6:C6))", value: null },
      ],
    ]);

    const res = rows[6]!;
    expect(res[0]).toBe("#DIV/0!");
    expect(res[1]).toBe("#DIV/0!");
    expect(res[2]).toBe("#DIV/0!");
    expect(res[3]).toBe("#DIV/0!");
    expect(res[4]).toBe("#DIV/0!");
    expect(res[5]).toBe("#DIV/0!");
    expect(res[6]).toBe("#N/A");
    expect(res[7]).toBe("#DIV/0!");
    expect(res[8]).toBe("#DIV/0!");
    expect(res[9]).toBe("2,0,2,1");
  });
});

// ---------------------------------------------------------------------------
// 4. Matrix Algebra, Bitwise, Bases & AGGREGATE
// ---------------------------------------------------------------------------
describe("4. Matrix Algebra, Bitwise, Bases & AGGREGATE", () => {
  test("MMULT, MDETERM, MINVERSE: non-conformable, text error, singular 3x3, and 4x4 pivoting MMULT(A, MINVERSE(A)) = I_4", () => {
    const rows = evalGrid([
      // 4x4 invertible matrix A (A[0][0]=0 forces partial pivoting, det=175) in A1:D4
      [0, 2, 1, 3],
      [1, -1, 4, 0],
      [2, 3, -2, 1],
      [3, 0, 1, 5],
      // Singular 3x3 matrix in A5:C7
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
      // Matrix with text in A8:B9
      [1, "bad"],
      [3, 4],
      // Row 10 (index 9): scalar checks
      [
        { formula: "MDETERM(A1:D4)", value: null },
        { formula: "MDETERM(A5:C7)", value: null },
        { formula: "MDETERM(A1:C2)", value: null }, // non-square -> #VALUE!
        { formula: "MINVERSE(A5:C7)", value: null }, // singular -> #NUM!
        { formula: "MMULT(A1:D4, A5:C7)", value: null }, // 4x4 * 3x3 non-conformable -> #VALUE!
        { formula: "MMULT(A8:B9, A8:B9)", value: null }, // text inside matrix -> #VALUE!
      ],
      // Row 11 (index 10): spilled 4x4 product MMULT(A1:D4, MINVERSE(A1:D4)) in A11:D14
      [{ formula: "MMULT(A1:D4, MINVERSE(A1:D4))", value: null }],
      [null],
      [null],
      [null],
    ]);

    const checks = rows[9]!;
    expect(checks[0] as number).toBeCloseTo(175, 6);
    expect(checks[1] as number).toBeCloseTo(0, 8);
    expect(checks[2]).toBe("#VALUE!");
    expect(checks[3]).toBe("#NUM!");
    expect(checks[4]).toBe("#VALUE!");
    expect(checks[5]).toBe("#VALUE!");

    // Verify 4x4 identity matrix within 1e-9
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const actual = rows[10 + r]![c] as number;
        const expected = r === c ? 1 : 0;
        expect(Math.abs(actual - expected)).toBeLessThan(1e-9);
      }
    }
  });

  test("AGGREGATE fn 1..19 with option 6 (ignore errors) vs option 4 (propagate), nested SUBTOTAL/AGGREGATE skip, and k-th arg", () => {
    // Data in A1:A7: [10, 20, 20, 30, 1/0 (#DIV/0!), NA() (#N/A), 1+"x" (#VALUE!)]
    // Clean numeric values: [10, 20, 20, 30] (n=4, sum=80, avg=20, product=120000, median=20, mode=20)
    const rows = evalGrid([
      [10, { formula: "SUBTOTAL(9, A1:A2)", value: null }], // B1 = 30 (nested SUBTOTAL)
      [20, 100],
      [20, { formula: "AGGREGATE(9, 6, A1:A4)", value: null }], // B3 = 80 (nested AGGREGATE)
      [30, 50],
      [{ formula: "1/0", value: null }],
      [{ formula: "NA()", value: null }],
      [{ formula: "1+\"x\"", value: null }],
      // Row 8 (index 7): AGGREGATE fn 1..13 with option 6 (ignore errors)
      [
        { formula: "AGGREGATE(1, 6, A1:A7)", value: null }, // AVERAGE = 20
        { formula: "AGGREGATE(2, 6, A1:A7)", value: null }, // COUNT = 4
        { formula: "AGGREGATE(3, 6, A1:A7)", value: null }, // COUNTA = 4
        { formula: "AGGREGATE(4, 6, A1:A7)", value: null }, // MAX = 30
        { formula: "AGGREGATE(5, 6, A1:A7)", value: null }, // MIN = 10
        { formula: "AGGREGATE(6, 6, A1:A7)", value: null }, // PRODUCT = 120000
        { formula: "AGGREGATE(7, 6, A1:A7)", value: null }, // STDEV.S
        { formula: "AGGREGATE(8, 6, A1:A7)", value: null }, // STDEV.P
        { formula: "AGGREGATE(9, 6, A1:A7)", value: null }, // SUM = 80
        { formula: "AGGREGATE(10, 6, A1:A7)", value: null }, // VAR.S = 200/3
        { formula: "AGGREGATE(11, 6, A1:A7)", value: null }, // VAR.P = 50
        { formula: "AGGREGATE(12, 6, A1:A7)", value: null }, // MEDIAN = 20
        { formula: "AGGREGATE(13, 6, A1:A7)", value: null }, // MODE.SNGL = 20
      ],
      // Row 9 (index 8): AGGREGATE fn 14..19 with k, option 4 error propagation, nested skip (option 0 vs 6), missing k
      [
        { formula: "AGGREGATE(14, 6, A1:A7, 2)", value: null }, // LARGE(..., 2) = 20
        { formula: "AGGREGATE(15, 6, A1:A7, 1)", value: null }, // SMALL(..., 1) = 10
        { formula: "AGGREGATE(16, 6, A1:A7, 0.5)", value: null }, // PERCENTILE.INC = 20
        { formula: "AGGREGATE(17, 6, A1:A7, 3)", value: null }, // QUARTILE.INC = 22.5
        { formula: "AGGREGATE(18, 6, A1:A7, 0.4)", value: null }, // PERCENTILE.EXC = 20
        { formula: "AGGREGATE(19, 6, A1:A7, 2)", value: null }, // QUARTILE.EXC = 20
        { formula: "AGGREGATE(9, 4, A1:A7)", value: null }, // option 4 propagates #DIV/0!
        { formula: "AGGREGATE(9, 0, B1:B4)", value: null }, // option 0 skips B1 (SUBTOTAL) & B3 (AGGREGATE) => 100+50=150
        { formula: "AGGREGATE(9, 6, B1:B4)", value: null }, // option 6 includes nested => 30+100+80+50=260
        { formula: "AGGREGATE(14, 6, A1:A4)", value: null }, // missing k for fn 14 -> error (#VALUE!)
      ],
    ]);

    const r7 = rows[7]!;
    expect(r7[0] as number).toBeCloseTo(20, 8);
    expect(r7[1]).toBe(4);
    expect(r7[2]).toBe(4);
    expect(r7[3]).toBe(30);
    expect(r7[4]).toBe(10);
    expect(r7[5]).toBe(120_000);
    expect(r7[6] as number).toBeCloseTo(Math.sqrt(200 / 3), 8);
    expect(r7[7] as number).toBeCloseTo(Math.sqrt(50), 8);
    expect(r7[8]).toBe(80);
    expect(r7[9] as number).toBeCloseTo(200 / 3, 8);
    expect(r7[10] as number).toBeCloseTo(50, 8);
    expect(r7[11]).toBe(20);
    expect(r7[12]).toBe(20);

    const r8 = rows[8]!;
    expect(r8[0]).toBe(20);
    expect(r8[1]).toBe(10);
    expect(r8[2] as number).toBeCloseTo(20, 8);
    expect(r8[3] as number).toBeCloseTo(22.5, 8);
    expect(r8[4] as number).toBeCloseTo(20, 8);
    expect(r8[5] as number).toBeCloseTo(20, 8);
    expect(r8[6]).toBe("#DIV/0!");
    expect(r8[7]).toBe(150);
    expect(r8[8]).toBe(260);
    expect(r8[9]).toBe("#VALUE!");
  });

  test("BASE/DECIMAL bounds, two's-complement BIN2DEC/HEX2DEC/OCT2DEC, ROMAN/ARABIC, and 48-bit BIT* overflow & negative shifts", () => {
    const rows = evalGrid([
      // Radix & base conversions
      [
        { formula: "BASE(255, 16, 4)", value: null },
        { formula: "BASE(35, 36)", value: null },
        { formula: "BASE(10, 1)", value: null },
        { formula: "BASE(10, 37)", value: null },
        { formula: "DECIMAL(\"FF\", 16)", value: null },
        { formula: "DECIMAL(\"Z\", 36)", value: null },
        { formula: "DECIMAL(\"10\", 1)", value: null },
        { formula: "DECIMAL(\"10\", 37)", value: null },
      ],
      // Two's complement negative conversions + ROMAN / ARABIC
      [
        { formula: "BIN2DEC(\"1111111111\")", value: null },
        { formula: "HEX2DEC(\"FFFFFFFFFF\")", value: null },
        { formula: "OCT2DEC(\"7777777777\")", value: null },
        { formula: "ROMAN(0)", value: null },
        { formula: "ROMAN(3999)", value: null },
        { formula: "ROMAN(-1)", value: null },
        { formula: "ROMAN(4000)", value: null },
        { formula: "ARABIC(\"-MCMXCIV\")", value: null },
      ],
      // 48-bit bitwise operations, overflow >= 2^48, and negative shift reversal
      [
        { formula: "BITAND(281474976710655, 281474976710655)", value: null }, // 2^48 - 1 (breaks 32-bit JS &)
        { formula: "BITOR(4294967296, 1)", value: null }, // 2^32 | 1
        { formula: "BITXOR(281474976710655, 1)", value: null }, // (2^48 - 1) ^ 1
        { formula: "BITAND(281474976710656, 1)", value: null }, // 2^48 -> #NUM!
        { formula: "BITLSHIFT(1, 47)", value: null }, // 2^47
        { formula: "BITLSHIFT(1, 48)", value: null }, // 2^48 -> #NUM!
        { formula: "BITLSHIFT(16, -2)", value: null }, // negative left shift = right shift => 4
        { formula: "BITRSHIFT(4, -2)", value: null }, // negative right shift = left shift => 16
      ],
    ]);

    expect(rows[0]).toEqual(["00FF", "Z", "#NUM!", "#NUM!", 255, 35, "#NUM!", "#NUM!"]);
    expect(rows[1]).toEqual([-1, -1, -1, "", "MMMCMXCIX", "#VALUE!", "#VALUE!", -1994]);
    expect(rows[2]).toEqual([
      281_474_976_710_655,
      4_294_967_297,
      281_474_976_710_654,
      "#NUM!",
      140_737_488_355_328,
      "#NUM!",
      4,
      16,
    ]);
  });
});

// ---------------------------------------------------------------------------
// 5. Regex, Excel 365 & ReDoS Safety
// ---------------------------------------------------------------------------
describe("5. Regex, Excel 365 & ReDoS Safety", () => {
  test("REGEXTEST, REGEXEXTRACT (modes 0/1/2), REGEXREPLACE (all/+/-/backrefs/case-insensitive), and invalid regex #VALUE!", () => {
    const rows = evalGrid([
      [
        { formula: String.raw`REGEXTEST("Order #42", "\d+")`, value: null },
        { formula: "REGEXTEST(\"abc\", \"ABC\", 0)", value: null },
        { formula: "REGEXTEST(\"abc\", \"ABC\", 1)", value: null },
        { formula: "REGEXTEST(\"abc\", \"[unclosed\")", value: null },
      ],
      [
        { formula: String.raw`REGEXEXTRACT("a12 b34 c56", "\d+", 0)`, value: null },
        { formula: String.raw`TEXTJOIN(",", FALSE, REGEXEXTRACT("a12 b34 c56", "\d+", 1))`, value: null },
        { formula: String.raw`TEXTJOIN(":", FALSE, REGEXEXTRACT("2025-03-14", "(\d{4})-(\d{2})-(\d{2})", 2))`, value: null },
        { formula: "REGEXEXTRACT(\"abc\", \"[unclosed\")", value: null },
      ],
      [
        { formula: String.raw`REGEXREPLACE("a1 b2 c3", "\d", "X")`, value: null },
        { formula: String.raw`REGEXREPLACE("a1 b2 c3", "\d", "X", 2)`, value: null },
        { formula: String.raw`REGEXREPLACE("a1 b2 c3", "\d", "X", -1)`, value: null },
        { formula: String.raw`REGEXREPLACE("John Smith", "(\w+) (\w+)", "$2, $1")`, value: null },
        { formula: "REGEXREPLACE(\"Foo fOO\", \"foo\", \"bar\", 0, 1)", value: null },
        { formula: "REGEXREPLACE(\"abc\", \"[unclosed\", \"X\")", value: null },
      ],
    ]);

    expect(rows[0]).toEqual([true, false, true, "#VALUE!"]);
    expect(rows[1]).toEqual(["12", "12,34,56", "2025:03:14", "#VALUE!"]);
    expect(rows[2]).toEqual(["aX bX cX", "a1 bX c3", "a1 b2 cX", "Smith, John", "bar bar", "#VALUE!"]);
  });

  test("ReDoS safety: catastrophic backtracking pattern completes within time budget without hanging", () => {
    const t0 = performance.now();
    const res = evalSingle("REGEXTEST(\"aaaaaaaaaaaaaaaaaaaaaaaaa!\", \"(a+)+$\")");
    const elapsed = performance.now() - t0;

    expect(res === false || res === "#VALUE!").toBe(true);
    expect(elapsed).toBeLessThan(process.env.CI ? 1000 : 250);
  });

  test("WRAPROWS/WRAPCOLS, EXPAND shrinking & padding, NUMBERVALUE, ADDRESS R1C1 & quoted sheet, FORMULATEXT", () => {
    const rows = evalGrid([
      [42, { formula: "1+2", value: null }],
      [
        { formula: "TEXTJOIN(\"|\", FALSE, INDEX(WRAPROWS({1,2,3,4,5}, 3, 0), 2, 0))", value: null },
        { formula: "INDEX(WRAPROWS({1,2,3,4,5}, 3), 2, 3)", value: null }, // default pad -> #N/A
        { formula: "TEXTJOIN(\"|\", FALSE, INDEX(WRAPCOLS({1,2,3,4,5}, 3, 99), 3, 0))", value: null },
        { formula: "INDEX(WRAPCOLS({1,2,3,4,5}, 3), 3, 2)", value: null }, // default pad -> #N/A
      ],
      [
        { formula: "INDEX(EXPAND({1,2;3,4}, 3, 3, 7), 3, 3)", value: null },
        { formula: "INDEX(EXPAND({1,2;3,4}, 3, 3), 3, 3)", value: null }, // default pad -> #N/A
        { formula: "EXPAND({1,2;3,4}, 1, 3, 0)", value: null }, // shrink rows -> #VALUE!
        { formula: "EXPAND({1,2;3,4}, 3, 1, 0)", value: null }, // shrink cols -> #VALUE!
      ],
      [
        { formula: "NUMBERVALUE(\"12,5%\", \",\")", value: null },
        { formula: "NUMBERVALUE(\"1.234,56\", \",\", \".\")", value: null },
        { formula: "NUMBERVALUE(\"1.2.3\", \".\", \",\")", value: null }, // double decimal -> #VALUE!
        { formula: "ADDRESS(3, 2, 1, TRUE, \"My Sheet\")", value: null },
        { formula: "ADDRESS(3, 2, 1, FALSE)", value: null },
        { formula: "ADDRESS(3, 2, 4, FALSE)", value: null },
        { formula: "FORMULATEXT(B1)", value: null },
        { formula: "FORMULATEXT(A1)", value: null }, // plain cell -> #N/A
      ],
    ]);

    expect(rows[1]).toEqual(["4|5|0", "#N/A", "3|99", "#N/A"]);
    expect(rows[2]).toEqual([7, "#N/A", "#VALUE!", "#VALUE!"]);
    expect(rows[3]![0] as number).toBeCloseTo(0.125, 8);
    expect(rows[3]![1] as number).toBeCloseTo(1234.56, 8);
    expect(rows[3]![2]).toBe("#VALUE!");
    expect(rows[3]![3]).toBe("'My Sheet'!$B$3");
    expect(rows[3]![4]).toBe("R3C2");
    expect(rows[3]![5]).toBe("R[3]C[2]");
    expect(rows[3]![6]).toBe("=1+2");
    expect(rows[3]![7]).toBe("#N/A");
  });
});

// ---------------------------------------------------------------------------
// 6. Excel Table Structured References & Implicit @ Torture
// ---------------------------------------------------------------------------
describe("6. Excel Table Structured References & Implicit @ Torture", () => {
  test("Two-sheet, two-table real .xlsx ZIP with spaced headers, qualifiers, slices, cross-sheet refs & incremental setCell", () => {
    const xlsxBytes = buildStoreZip([
      [
        "[Content_Types].xml",
        `<?xml version="1.0"?>`
        + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
        + `<Default Extension="rels" ContentType="${OOXML_CT}package.relationships+xml"/>`
        + `<Default Extension="xml" ContentType="application/xml"/>`
        + `<Override PartName="/xl/workbook.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.sheet.main+xml"/>`
        + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.worksheet+xml"/>`
        + `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.worksheet+xml"/>`
        + `<Override PartName="/xl/tables/table1.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.table+xml"/>`
        + `<Override PartName="/xl/tables/table2.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.table+xml"/>`
        + `</Types>`,
      ],
      [
        "_rels/.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/officeDocument" Target="xl/workbook.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/_rels/workbook.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/worksheet" Target="worksheets/sheet1.xml"/>`
        + `<Relationship Id="rId2" Type="${OOXML_RT}/worksheet" Target="worksheets/sheet2.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/workbook.xml",
        `<?xml version="1.0"?><workbook xmlns="${OOXML_SS_NS}" xmlns:r="${OOXML_RT}">`
        + `<sheets>`
        + `<sheet name="Sales" sheetId="1" r:id="rId1"/>`
        + `<sheet name="Rates" sheetId="2" r:id="rId2"/>`
        + `</sheets></workbook>`,
      ],
      [
        "xl/worksheets/_rels/sheet1.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/table" Target="../tables/table1.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/worksheets/_rels/sheet2.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/table" Target="../tables/table2.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/tables/table1.xml",
        `<?xml version="1.0"?><table xmlns="${OOXML_SS_NS}" id="1" name="SalesTable" displayName="SalesTable" ref="A1:D5" headerRowCount="1" totalsRowCount="1">`
        + `<tableColumns count="4">`
        + `<tableColumn id="1" name="Item"/>`
        + `<tableColumn id="2" name="Qty"/>`
        + `<tableColumn id="3" name="Unit Price"/>`
        + `<tableColumn id="4" name="Total"/>`
        + `</tableColumns></table>`,
      ],
      [
        "xl/tables/table2.xml",
        `<?xml version="1.0"?><table xmlns="${OOXML_SS_NS}" id="2" name="TaxTable" displayName="TaxTable" ref="A1:B3" headerRowCount="1" totalsRowCount="0">`
        + `<tableColumns count="2">`
        + `<tableColumn id="1" name="Region"/>`
        + `<tableColumn id="2" name="Tax Rate"/>`
        + `</tableColumns></table>`,
      ],
      [
        "xl/worksheets/sheet1.xml",
        `<?xml version="1.0"?><worksheet xmlns="${OOXML_SS_NS}" xmlns:r="${OOXML_RT}">`
        + `<sheetData>`
        + `<row r="1">`
        + `<c r="A1" t="inlineStr"><is><t>Item</t></is></c>`
        + `<c r="B1" t="inlineStr"><is><t>Qty</t></is></c>`
        + `<c r="C1" t="inlineStr"><is><t>Unit Price</t></is></c>`
        + `<c r="D1" t="inlineStr"><is><t>Total</t></is></c>`
        + `<c r="F1"><f>SUM(salestable[total])</f></c>`
        + `</row>`
        + `<row r="2">`
        + `<c r="A2" t="inlineStr"><is><t>Widget</t></is></c>`
        + `<c r="B2"><v>5</v></c>`
        + `<c r="C2"><v>12.5</v></c>`
        + `<c r="D2"><f>[@Qty]*[@[Unit Price]]</f></c>`
        + `<c r="F2"><f>COUNTA(SalesTable[[#All],[Qty]])</f></c>`
        + `</row>`
        + `<row r="3">`
        + `<c r="A3" t="inlineStr"><is><t>Gadget</t></is></c>`
        + `<c r="B3"><v>3</v></c>`
        + `<c r="C3"><v>20</v></c>`
        + `<c r="D3"><f>[@Qty]*[@[Unit Price]]</f></c>`
        + `<c r="E3"><f>SalesTable[[#This Row],[Qty]]</f></c>`
        + `<c r="F3"><f>SUM(SalesTable[[#Data],[Qty]])</f></c>`
        + `</row>`
        + `<row r="4">`
        + `<c r="A4" t="inlineStr"><is><t>Gizmo</t></is></c>`
        + `<c r="B4"><v>4</v></c>`
        + `<c r="C4"><v>7.5</v></c>`
        + `<c r="D4"><f>[@Qty]*[@[Unit Price]]</f></c>`
        + `<c r="F4"><f>SalesTable[[#Headers],[Unit Price]]</f></c>`
        + `</row>`
        + `<row r="5">`
        + `<c r="A5" t="inlineStr"><is><t>Total</t></is></c>`
        + `<c r="B5"><f>SUM(SalesTable[Qty])</f></c>`
        + `<c r="D5"><f>SUM(SalesTable[Total])</f></c>`
        + `<c r="F5"><f>SalesTable[[#Totals],[Total]]</f></c>`
        + `<c r="G5"><f>SUM(SalesTable[[Qty]:[Total]])</f></c>`
        + `</row>`
        + `</sheetData>`
        + `<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
        + `</worksheet>`,
      ],
      [
        "xl/worksheets/sheet2.xml",
        `<?xml version="1.0"?><worksheet xmlns="${OOXML_SS_NS}" xmlns:r="${OOXML_RT}">`
        + `<sheetData>`
        + `<row r="1">`
        + `<c r="A1" t="inlineStr"><is><t>Region</t></is></c>`
        + `<c r="B1" t="inlineStr"><is><t>Tax Rate</t></is></c>`
        + `<c r="D1"><f>SUM(SalesTable[Total])</f></c>`
        + `</row>`
        + `<row r="2">`
        + `<c r="A2" t="inlineStr"><is><t>US</t></is></c>`
        + `<c r="B2"><v>0.08</v></c>`
        + `<c r="D2"><f>SUM(SalesTable[Total])*INDEX(TaxTable[Tax Rate], 1)</f></c>`
        + `</row>`
        + `<row r="3">`
        + `<c r="A3" t="inlineStr"><is><t>EU</t></is></c>`
        + `<c r="B3"><v>0.2</v></c>`
        + `<c r="D3"><f>SUM(SalesTable[Total])*(1+INDEX(TaxTable[Tax Rate], 2))</f></c>`
        + `</row>`
        + `</sheetData>`
        + `<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
        + `</worksheet>`,
      ],
    ]);

    const engine = createFormulaEngine(xlsxBytes);

    // Initial table formulas
    expect(engine.getCell("Sales", 1, 3)).toBeCloseTo(62.5, 8); // D2
    expect(engine.getCell("Sales", 2, 3)).toBeCloseTo(60, 8); // D3
    expect(engine.getCell("Sales", 3, 3)).toBeCloseTo(30, 8); // D4
    expect(engine.getCell("Sales", 4, 3)).toBeCloseTo(152.5, 8); // D5: SUM(SalesTable[Total])
    expect(engine.getCell("Sales", 0, 5)).toBeCloseTo(152.5, 8); // F1: case-insensitive salestable[total]
    expect(engine.getCell("Sales", 1, 5)).toBe(5); // F2: COUNTA(#All, Qty) = header + 3 data + totals
    expect(engine.getCell("Sales", 2, 4)).toBe(3); // E3: #This Row, Qty
    expect(engine.getCell("Sales", 2, 5)).toBe(12); // F3: SUM(#Data, Qty)
    expect(engine.getCell("Sales", 3, 5)).toBe("Unit Price"); // F4: #Headers, Unit Price
    expect(engine.getCell("Sales", 4, 5)).toBeCloseTo(152.5, 8); // F5: #Totals, Total
    expect(engine.getCell("Sales", 4, 6)).toBeCloseTo(204.5, 8); // G5: SUM([[Qty]:[Total]]) = 12 + 40 + 152.5

    // Cross-sheet summary on Rates
    expect(engine.getCell("Rates", 0, 3)).toBeCloseTo(152.5, 8); // D1
    expect(engine.getCell("Rates", 1, 3)).toBeCloseTo(12.2, 8); // D2: 152.5 * 0.08
    expect(engine.getCell("Rates", 2, 3)).toBeCloseTo(183, 8); // D3: 152.5 * 1.2

    // Incremental propagation: Widget Qty 5 -> 15 (+125 revenue)
    engine.setCell("Sales", 1, 1, 15);
    expect(engine.getCell("Sales", 1, 3)).toBeCloseTo(187.5, 8);
    expect(engine.getCell("Sales", 4, 3)).toBeCloseTo(277.5, 8);
    expect(engine.getCell("Sales", 0, 5)).toBeCloseTo(277.5, 8);
    expect(engine.getCell("Rates", 0, 3)).toBeCloseTo(277.5, 8);
    expect(engine.getCell("Rates", 1, 3)).toBeCloseTo(22.2, 8);

    // Update second table (TaxTable US rate 0.08 -> 0.10)
    engine.setCell("Rates", 1, 1, 0.1);
    expect(engine.getCell("Rates", 1, 3)).toBeCloseTo(27.75, 8);
  });

  test("Implicit intersection @ on 1D vertical, 1D horizontal, scalar, and disjoint #VALUE!", () => {
    const rows = evalGrid([
      [10, null, 100, 200, 300],
      [20, { formula: "@A1:A4", value: null }, null, { formula: "@C1:E1", value: null }, { formula: "@A1", value: null }],
      [30, { formula: "@A1:A4+5", value: null }, null, null, null],
      [40, null, null, null, null],
      [null, { formula: "@A1:A4", value: null }, null, null, null], // row 5 disjoint from A1:A4
      [{ formula: "@C1:E1", value: null }, null, null, null, null], // col A disjoint from C1:E1
    ]);

    expect(rows[1]![1]).toBe(20);
    expect(rows[1]![3]).toBe(200);
    expect(rows[1]![4]).toBe(10); // scalar @A1
    expect(rows[2]![1]).toBe(35);
    expect(rows[4]![1]).toBe("#VALUE!");
    expect(rows[5]![0]).toBe("#VALUE!");
  });
});

// ---------------------------------------------------------------------------
// 7. Scale Stress Test (2,000-row Financial & Analytics Workbook)
// ---------------------------------------------------------------------------
describe("7. Scale Stress Test", () => {
  test("2,000-row financial/analytics workbook with Excel Table, XNPV, XIRR, STDEV.S, PERCENTILE.INC, CORREL, SLOPE, AGGREGATE, REGEXTEST, WRAPROWS, LET/LAMBDA", () => {
    const nRows = 2000;
    const amounts: Array<number> = [];
    const adjusted: Array<number> = [];
    const dataXmlParts: Array<string> = [
      `<row r="1">`
      + `<c r="A1" t="inlineStr"><is><t>Code</t></is></c>`
      + `<c r="B1" t="inlineStr"><is><t>Amount</t></is></c>`
      + `<c r="C1" t="inlineStr"><is><t>Factor</t></is></c>`
      + `<c r="D1" t="inlineStr"><is><t>Adjusted</t></is></c>`
      + `<c r="E1" t="inlineStr"><is><t>Noisy</t></is></c>`
      + `</row>`,
    ];

    let noisySum = 0;
    for (let i = 0; i < nRows; i++) {
      const rNum = i + 2;
      const code = i % 5 === 0 ? `FX-${1000 + i}` : `EQ-${1000 + i}`;
      const amt = 50 + (i % 100) * 1.5;
      const factor = 1 + (i % 7) * 0.05;
      const adj = amt * factor;
      amounts.push(amt);
      adjusted.push(adj);

      // Inject #DIV/0! every 200th row in Noisy col to stress AGGREGATE(9, 6, ...)
      const noisyCell = i % 200 === 0
        ? `<c r="E${rNum}"><f>1/0</f></c>`
        : `<c r="E${rNum}"><v>${amt}</v></c>`;
      if (i % 200 !== 0) {
        noisySum += amt;
      }

      dataXmlParts.push(
        `<row r="${rNum}">`
        + `<c r="A${rNum}" t="inlineStr"><is><t>${code}</t></is></c>`
        + `<c r="B${rNum}"><v>${amt}</v></c>`
        + `<c r="C${rNum}"><v>${factor}</v></c>`
        + `<c r="D${rNum}"><f>[@Amount]*[@Factor]</f></c>`
        + noisyCell
        + `</row>`,
      );
    }

    // Reference JS calculations for exact verification
    const mean = (arr: Array<number>): number => arr.reduce((a, b) => a + b, 0) / arr.length;
    const meanAmt = mean(amounts);
    const meanAdj = mean(adjusted);
    let ssAmt = 0;
    let ssAdj = 0;
    let sxy = 0;
    for (let i = 0; i < nRows; i++) {
      const dx = amounts[i]! - meanAmt;
      const dy = adjusted[i]! - meanAdj;
      ssAmt += dx * dx;
      ssAdj += dy * dy;
      sxy += dx * dy;
    }
    const expectedStdevAdj = Math.sqrt(ssAdj / (nRows - 1));
    const expectedCorrel = sxy / Math.sqrt(ssAmt * ssAdj);
    const expectedSlope = sxy / ssAmt;
    const sortedAdj = [...adjusted].sort((a, b) => a - b);
    const pIdx = 0.9 * (nRows - 1);
    const pLo = Math.floor(pIdx);
    const pHi = Math.ceil(pIdx);
    const expectedP90 = sortedAdj[pLo]! + (pIdx - pLo) * (sortedAdj[pHi]! - sortedAdj[pLo]!);
    const expectedTotalAdj = adjusted.reduce((a, b) => a + b, 0);

    // Cashflows for XNPV & XIRR on Analytics sheet: -10000 on 2024-01-01, +6000 on 2024-07-02 (+183d), +6000 on 2025-01-01 (+366d)
    const expectedXnpv = -10_000 + 6000 / 1.1 ** (183 / 365) + 6000 / 1.1 ** (366 / 365);

    const analyticsXml = `<?xml version="1.0"?><worksheet xmlns="${OOXML_SS_NS}" xmlns:r="${OOXML_RT}">`
      + `<sheetData>`
      + `<row r="1">`
      + `<c r="A1"><v>-10000</v></c><c r="B1"><v>6000</v></c><c r="C1"><v>6000</v></c>`
      + `</row>`
      + `<row r="2">`
      + `<c r="A2"><f>DATE(2024,1,1)</f></c><c r="B2"><f>DATE(2024,7,2)</f></c><c r="C2"><f>DATE(2025,1,1)</f></c>`
      + `</row>`
      + `<row r="3">`
      + `<c r="A3"><f>SUM(Ledger[Adjusted])</f></c>`
      + `<c r="B3"><f>STDEV.S(Ledger[Adjusted])</f></c>`
      + `<c r="C3"><f>PERCENTILE.INC(Ledger[Adjusted], 0.9)</f></c>`
      + `<c r="D3"><f>CORREL(Ledger[Amount], Ledger[Adjusted])</f></c>`
      + `<c r="E3"><f>SLOPE(Ledger[Adjusted], Ledger[Amount])</f></c>`
      + `</row>`
      + `<row r="4">`
      + `<c r="A4"><f>XNPV(0.1, A1:C1, A2:C2)</f></c>`
      + `<c r="B4"><f>XIRR(A1:C1, A2:C2)</f></c>`
      + `<c r="C4"><f>AGGREGATE(9, 6, Ledger[Noisy])</f></c>`
      + `<c r="D4"><f>REGEXTEST(INDEX(Ledger[Code], 1), "^FX-\\d{4}$")</f></c>`
      + `<c r="E4"><f>LET(score, LAMBDA(tot, sd, tot / sd), score(A3, B3))</f></c>`
      + `</row>`
      + `<row r="5">`
      + `<c r="A5"><f>INDEX(WRAPROWS(A3:D3, 2), 2, 2)</f></c>`
      + `</row>`
      + `</sheetData></worksheet>`;

    const xlsxBytes = buildStoreZip([
      [
        "[Content_Types].xml",
        `<?xml version="1.0"?>`
        + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
        + `<Default Extension="rels" ContentType="${OOXML_CT}package.relationships+xml"/>`
        + `<Default Extension="xml" ContentType="application/xml"/>`
        + `<Override PartName="/xl/workbook.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.sheet.main+xml"/>`
        + `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.worksheet+xml"/>`
        + `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.worksheet+xml"/>`
        + `<Override PartName="/xl/tables/table1.xml" ContentType="${OOXML_CT}officedocument.spreadsheetml.table+xml"/>`
        + `</Types>`,
      ],
      [
        "_rels/.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/officeDocument" Target="xl/workbook.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/_rels/workbook.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/worksheet" Target="worksheets/sheet1.xml"/>`
        + `<Relationship Id="rId2" Type="${OOXML_RT}/worksheet" Target="worksheets/sheet2.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/workbook.xml",
        `<?xml version="1.0"?><workbook xmlns="${OOXML_SS_NS}" xmlns:r="${OOXML_RT}">`
        + `<sheets>`
        + `<sheet name="Data" sheetId="1" r:id="rId1"/>`
        + `<sheet name="Analytics" sheetId="2" r:id="rId2"/>`
        + `</sheets></workbook>`,
      ],
      [
        "xl/worksheets/_rels/sheet1.xml.rels",
        `<?xml version="1.0"?><Relationships xmlns="${OOXML_REL_NS}">`
        + `<Relationship Id="rId1" Type="${OOXML_RT}/table" Target="../tables/table1.xml"/>`
        + `</Relationships>`,
      ],
      [
        "xl/tables/table1.xml",
        `<?xml version="1.0"?><table xmlns="${OOXML_SS_NS}" id="1" name="Ledger" displayName="Ledger" ref="A1:E${nRows + 1}" headerRowCount="1" totalsRowCount="0">`
        + `<tableColumns count="5">`
        + `<tableColumn id="1" name="Code"/>`
        + `<tableColumn id="2" name="Amount"/>`
        + `<tableColumn id="3" name="Factor"/>`
        + `<tableColumn id="4" name="Adjusted"/>`
        + `<tableColumn id="5" name="Noisy"/>`
        + `</tableColumns></table>`,
      ],
      [
        "xl/worksheets/sheet1.xml",
        `<?xml version="1.0"?><worksheet xmlns="${OOXML_SS_NS}" xmlns:r="${OOXML_RT}">`
        + `<sheetData>${dataXmlParts.join("")}</sheetData>`
        + `<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
        + `</worksheet>`,
      ],
      ["xl/worksheets/sheet2.xml", analyticsXml],
    ]);

    const t0 = performance.now();
    const engine = createFormulaEngine(xlsxBytes);
    const evalMs = performance.now() - t0;

    expect(engine.getCell("Analytics", 2, 0) as number).toBeCloseTo(expectedTotalAdj, 5);
    expect(engine.getCell("Analytics", 2, 1) as number).toBeCloseTo(expectedStdevAdj, 6);
    expect(engine.getCell("Analytics", 2, 2) as number).toBeCloseTo(expectedP90, 6);
    expect(engine.getCell("Analytics", 2, 3) as number).toBeCloseTo(expectedCorrel, 6);
    expect(engine.getCell("Analytics", 2, 4) as number).toBeCloseTo(expectedSlope, 6);
    expect(engine.getCell("Analytics", 3, 0) as number).toBeCloseTo(expectedXnpv, 5);
    const xirr = engine.getCell("Analytics", 3, 1) as number;
    expect(xirr).toBeGreaterThan(0.25);
    expect(xirr).toBeLessThan(0.3);
    // Verify XIRR root satisfies NPV(xirr) == 0 within 1e-6
    const npvAtIrr = -10_000 + 6000 / (1 + xirr) ** (183 / 365) + 6000 / (1 + xirr) ** (366 / 365);
    expect(Math.abs(npvAtIrr)).toBeLessThan(1e-5);
    expect(engine.getCell("Analytics", 3, 2) as number).toBeCloseTo(noisySum, 6);
    expect(engine.getCell("Analytics", 3, 3)).toBe(true);
    expect(engine.getCell("Analytics", 3, 4) as number).toBeCloseTo(expectedTotalAdj / expectedStdevAdj, 5);
    expect(engine.getCell("Analytics", 4, 0) as number).toBeCloseTo(expectedCorrel, 6); // WRAPROWS(A3:D3, 2)[2,2] == D3

    // Incremental update on Data!B2 (row 1, col 1): Amount 50 -> 150 (Factor=1 => Adjusted +100)
    const tEdit0 = performance.now();
    engine.setCell("Data", 1, 1, 150);
    const editMs = performance.now() - tEdit0;

    expect(engine.getCell("Analytics", 2, 0) as number).toBeCloseTo(expectedTotalAdj + 100, 5);
    expect(evalMs).toBeLessThan(process.env.CI ? 1500 : 500);
    expect(editMs).toBeLessThan(process.env.CI ? 100 : 20);
  });
});
