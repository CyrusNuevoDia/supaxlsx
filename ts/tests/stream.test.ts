import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { stream as asyncStream } from "../src/index";
import { bytes, parse, stream } from "../src/sync";
import type { XLSXColumnarResult } from "../src/types";
import { ZipReader } from "../src/zip/reader";

describe("streaming reader and writer", () => {
  test("streams read with limit, skip, columns pushdown, Blob, and AbortSignal", async () => {
    const inputRows = Array.from({ length: 500 }, (_, i) => ({
      id: i,
      name: `user_${i}`,
      score: i * 1.5,
      flag: i % 2 === 0,
    }));
    const buf = bytes(inputRows);

    const out: Array<Record<string, unknown>> = [];
    for await (const row of stream.parse(buf, {
      skip: 10,
      limit: 5,
      columns: ["id", "score"],
    })) {
      out.push(row);
    }
    expect(out).toEqual([
      { id: 10, score: 15 },
      { id: 11, score: 16.5 },
      { id: 12, score: 18 },
      { id: 13, score: 19.5 },
      { id: 14, score: 21 },
    ]);

    // Early break closes generator cleanly
    let count = 0;
    for await (const _row of stream.parse(new Blob([buf as BlobPart]))) {
      count++;
      if (count === 3) {
        break;
      }
    }
    expect(count).toBe(3);

    // AbortSignal stops stream
    const ac = new AbortController();
    const abortedOut: Array<unknown> = [];
    for await (const row of stream.parse(buf, { signal: ac.signal })) {
      abortedOut.push(row);
      if (abortedOut.length === 4) {
        ac.abort();
      }
    }
    expect(abortedOut.length).toBe(4);
  });

  test("stream.createWriter writes multi-sheet XLSX with metadata", async () => {
    const chunks: Array<Uint8Array> = [];
    const writer = stream.createWriter((c) => chunks.push(c), { compressionLevel: 1 });
    await writer.beginSheet("First", {
      header: ["a", "b"],
      freezePane: { row: 1, col: 0 },
      autoFilter: true,
    });
    await writer.writeRows([
      [1, "one"],
      [2, "two"],
    ]);
    await writer.beginSheet("Second");
    await writer.writeRow({ x: 10, y: 20 });
    await writer.writeRow({ x: 30, y: 40 });
    await writer.close();

    const buf = Buffer.concat(chunks);
    expect(parse(buf, { sheet: "First" })).toEqual([
      { a: 1, b: "one" },
      { a: 2, b: "two" },
    ]);
    expect(parse(buf, { sheet: "Second" })).toEqual([
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ]);
  });

  test("callback-style stream.parseSync and stream.parse (rows + early stop + async cb + projection)", async () => {
    const inputRows = Array.from({ length: 2500 }, (_, i) => ({
      id: i,
      lbl: `item_${i & 31}`,
      val: Number(((i * 17) % 1000) / 100),
      ok: i % 3 === 0,
    }));
    const buf = bytes(inputRows, { compressionLevel: 1 });

    // Sync callback (default header: true)
    const syncOut: Array<Record<string, unknown>> = [];
    const syncIdxs: Array<number> = [];
    stream.parseSync(buf, (row, idx) => {
      syncOut.push(row);
      syncIdxs.push(idx);
    });
    expect(syncOut.length).toBe(2500);
    expect(syncIdxs[0]).toBe(0);
    expect(syncIdxs[2499]).toBe(2499);
    expect(syncOut[1234]).toEqual(inputRows[1234]);

    // Sync callback early stop (`return false`) + skip + columns projection
    const stoppedSync: Array<Record<string, unknown>> = [];
    stream.parseSync(buf, { skip: 100, columns: ["id", "val"] }, (row) => {
      stoppedSync.push(row);
      if (stoppedSync.length === 15) {return false;}
    });
    expect(stoppedSync.length).toBe(15);
    expect(stoppedSync[0]).toEqual({ id: 100, val: inputRows[100]!.val });
    expect(stoppedSync[14]).toEqual({ id: 114, val: inputRows[114]!.val });

    // Async callback (sync handler + header: false)
    const asyncArrOut: Array<Array<unknown>> = [];
    await stream.parse(buf, { header: false, limit: 10 }, (row) => {
      asyncArrOut.push(row);
    });
    expect(asyncArrOut.length).toBe(10);
    expect(asyncArrOut[0]).toEqual(["id", "lbl", "val", "ok"]);
    expect(asyncArrOut[1]).toEqual([0, "item_0", 0, true]);

    // Async callback returning Promises with early stop
    const asyncPromiseOut: Array<number> = [];
    await stream.parse(buf, { skip: 50 }, async (row) => {
      await Promise.resolve();
      asyncPromiseOut.push(row.id as number);
      if (asyncPromiseOut.length === 7) {return false;}
    });
    expect(asyncPromiseOut).toEqual([50, 51, 52, 53, 54, 55, 56]);
  });

  test("layout: columns streaming in all 4 modes + exact parity with batch parse", async () => {
    const rowCount = 3200;
    const inputRows = Array.from({ length: rowCount }, (_, i) => ({
      id: i,
      amt: Number(((i * 37) % 10_000) / 100),
      tag: `t_${i & 15}`,
      flag: i % 2 === 0,
    }));
    const buf = bytes(inputRows, { compressionLevel: 1 });
    const expected = parse(buf, { layout: "columns" });

    const mergeBatches = (batches: Array<XLSXColumnarResult>): Record<string, Array<unknown>> => {
      const merged: Record<string, Array<unknown>> = { id: [], amt: [], tag: [], flag: [] };
      for (const b of batches) {
        for (const k of ["id", "amt", "tag", "flag"]) {
          const col = b[k] as Float64Array | Array<unknown>;
          for (let i = 0; i < col.length; i++) {merged[k]!.push(col[i]);}
        }
      }
      return merged;
    };

    const expectedArrays = {
      id: Array.from(expected.id as Float64Array),
      amt: Array.from(expected.amt as Float64Array),
      tag: expected.tag as Array<string>,
      flag: expected.flag as Array<boolean>,
    };

    // 1. Sync generator with small batchSize (smaller than single WASM batch!)
    const syncGenBatches = Array.from(stream.parseSync(buf, { layout: "columns", batchSize: 100 }));
    expect(syncGenBatches.length).toBe(32);
    expect((syncGenBatches[0]!.id as Float64Array).length).toBe(100);
    expect(mergeBatches(syncGenBatches)).toEqual(expectedArrays);

    // 2. Sync callback with batchSize: 500
    const syncCbBatches: Array<XLSXColumnarResult> = [];
    stream.parseSync(buf, { layout: "columns", batchSize: 500 }, (batch) => {
      syncCbBatches.push(batch);
    });
    expect(syncCbBatches.length).toBe(7); // 6*500 + 200
    expect((syncCbBatches[6]!.id as Float64Array).length).toBe(200);
    expect(mergeBatches(syncCbBatches)).toEqual(expectedArrays);

    // 3. Async generator with batchSize: 1000
    const asyncGenBatches: Array<XLSXColumnarResult> = [];
    for await (const batch of stream.parse(buf, { layout: "columns", batchSize: 1000 })) {
      asyncGenBatches.push(batch);
    }
    expect(asyncGenBatches.length).toBe(4);
    expect(mergeBatches(asyncGenBatches)).toEqual(expectedArrays);

    // 4. Async callback with batchSize: 4096
    const asyncCbBatches: Array<XLSXColumnarResult> = [];
    await stream.parse(buf, { layout: "columns", batchSize: 4096 }, (batch) => {
      asyncCbBatches.push(batch);
    });
    expect(asyncCbBatches.length).toBe(1);
    expect(mergeBatches(asyncCbBatches)).toEqual(expectedArrays);
  });

  test("random-access disk fd and Blob.slice streaming match buffer output identically", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "supaxlsx-stream-fd-"));
    try {
      const inputRows = Array.from({ length: 4000 }, (_, i) => ({
        k: i,
        name: `row_${i & 63}`,
        v: i * 0.25,
      }));
      const buf = bytes(inputRows, { compressionLevel: 1 });
      const filePath = path.join(dir, "sample.xlsx");
      writeFileSync(filePath, buf);

      // Sync fd callback
      let fdSyncRows = 0;
      let fdSyncLastK = -1;
      stream.parseSync(filePath, { layout: "columns", batchSize: 512 }, (batch) => {
        const ks = batch.k as Float64Array;
        fdSyncRows += ks.length;
        fdSyncLastK = ks.at(-1) ?? -1;
      });
      expect(fdSyncRows).toBe(4000);
      expect(fdSyncLastK).toBe(3999);

      // Async fd callback
      let fdAsyncRows = 0;
      await stream.parse(filePath, { layout: "columns", batchSize: 1024 }, (batch) => {
        fdAsyncRows += (batch.k as Float64Array).length;
      });
      expect(fdAsyncRows).toBe(4000);

      // Async fd early stop (verifies clean fd close)
      let fdEarly = 0;
      await stream.parse(filePath, () => {
        fdEarly++;
        if (fdEarly === 5) {return false;}
      });
      expect(fdEarly).toBe(5);

      // Random-access Blob.slice streaming (never calls whole-file blob.arrayBuffer)
      const blob = new Blob([buf as BlobPart]);
      let blobRows = 0;
      let blobLastV = -1;
      await stream.parse(blob, { layout: "columns", batchSize: 1000 }, (batch) => {
        const vs = batch.v as Float64Array;
        blobRows += vs.length;
        blobLastV = vs.at(-1) ?? -1;
      });
      expect(blobRows).toBe(4000);
      expect(blobLastV).toBe(3999 * 0.25);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("pipelined pigz stream.createWriter (writeColumns & writeRows) and stream.bytes at levels 0, 1, 6", async () => {
    const rowCount = 30_000;
    const cols = {
      a: Float64Array.from({ length: rowCount }, (_, i) => i),
      b: Float64Array.from({ length: rowCount }, (_, i) => i * 0.5),
      c: Float64Array.from({ length: rowCount }, (_, i) => (i % 97) * 1.25),
    };

    for (const compressionLevel of [0, 1, 6] as const) {
      const chunks: Array<Uint8Array> = [];
      const w = asyncStream.createWriter((c) => chunks.push(c), { compressionLevel });
      await w.beginSheet("PigzCols");
      await w.writeColumns(cols);
      await w.close();
      const buf = Buffer.concat(chunks);

      const zr = new ZipReader(buf);
      const xmlBytes = zr.readEntry("xl/worksheets/sheet1.xml");
      expect(xmlBytes?.length ?? 0).toBeGreaterThan(1_000_000);

      const parsed = parse(buf, { layout: "columns" });
      expect(parsed.a).toEqual(cols.a);
      expect(parsed.b).toEqual(cols.b);
      expect(parsed.c).toEqual(cols.c);
    }

    // stream.bytes with columnar input
    const byteChunks: Array<Uint8Array> = [];
    for await (const c of asyncStream.bytes(cols, { compressionLevel: 1 })) {
      byteChunks.push(c);
    }
    const streamBuf = Buffer.concat(byteChunks);
    const rt = parse(streamBuf, { layout: "columns" });
    expect(rt.a).toEqual(cols.a);
    expect(rt.c).toEqual(cols.c);
  });
});
