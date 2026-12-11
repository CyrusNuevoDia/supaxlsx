import { describe, expect, test } from "bun:test";
import { terminatePool, workbook as workbookAsync } from "../src/index";
import type { CellValue } from "../src/types";
import { parse, stream, workbook } from "../src/sync";

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 4_294_967_296;
  };
}

describe("cross-engine parity fuzz", () => {
  test("sync WASM, sync JS fallback, stream.parse, stream.parseSync, parallel worker_threads, and columnar produce identical results", async () => {
    const rng = makeRng(0x5e_ed_12_34);
    const makeSheetRows = (n: number): Array<Record<string, CellValue>> => {
      const rows = new Array<Record<string, CellValue>>(n);
      for (let i = 0; i < n; i++) {
        const pick = rng();
        rows[i] = {
          id: i,
          amount: Math.round((rng() * 10_000 - 5000) * 100) / 100,
          flag: rng() > 0.5,
          label:
            pick < 0.25
              ? `item_${i & 7}`
              : pick < 0.5
                ? `A & B <${i}>`
                : pick < 0.75
                  ? `東京_${i}`
                  : `  spaced ${i}  `,
          dateVal: new Date(Date.UTC(2020 + (i % 5), i % 12, 1 + (i % 28))),
        };
      }
      return rows;
    };

    // > 8KB XML payload per sheet & >= 1MB workbook to exercise WASM SIMD128 & worker_threads paths
    const buf = workbook.bytes(
      [
        { name: "S1", data: makeSheetRows(2500) },
        { name: "S2", data: makeSheetRows(2500) },
        { name: "S3", data: makeSheetRows(2500) },
      ],
      { strings: "inline" },
    );

    const wasmRows = parse(buf, { sheet: "S1", useWASM: true });
    const jsRows = parse(buf, { sheet: "S1", useWASM: false });
    expect(wasmRows).toEqual(jsRows);

    const syncStreamRows = Array.from(stream.parseSync(buf, { sheet: "S1" }));
    expect(syncStreamRows).toEqual(wasmRows);

    const asyncStreamRows: Array<unknown> = [];
    for await (const row of stream.parse(buf, { sheet: "S1" })) {
      asyncStreamRows.push(row);
    }
    expect(asyncStreamRows).toEqual(wasmRows);

    const asyncWb = await workbookAsync.parse(buf);
    const syncWb = workbook.parse(buf);
    expect(asyncWb).toEqual(syncWb);

    const colRes = parse(buf, { sheet: "S1", layout: "columns" });
    const colKeys = Object.keys(colRes);
    expect(colKeys).toEqual(["id", "amount", "flag", "label", "dateVal"]);
    const firstCol = colRes.id as Float64Array;
    expect(firstCol.length).toBe(wasmRows.length);
    for (let i = 0; i < wasmRows.length; i++) {
      for (const k of colKeys) {
        const vec = colRes[k]!;
        const v = Array.isArray(vec) || vec instanceof Float64Array ? vec[i] : vec.get(i);
        expect(v).toEqual(wasmRows[i]![k]);
      }
    }

    await terminatePool();
  });
});
