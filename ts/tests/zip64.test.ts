import { describe, expect, test } from "bun:test";
import { bytes, parse, stream } from "../src/sync";
import { inflateRawPureTS, deflateRawStoredPureTS } from "../src/zip/inflate-fallback";

describe("ZIP64 & pure-TS inflate/deflate fallback", () => {
  test("round-trips forceZip64 archives with > 65,535 rows", async () => {
    const rowCount = 66_000;
    const rows = new Array<{ id: number; tag: string }>(rowCount);
    for (let i = 0; i < rowCount; i++) {
      rows[i] = { id: i, tag: `r${i & 31}` };
    }

    const buf = bytes(rows, { forceZip64: true, compressionLevel: 1 });
    const parsed = parse(buf);
    expect(parsed.length).toBe(rowCount);
    expect(parsed[0]).toEqual({ id: 0, tag: "r0" });
    expect(parsed[rowCount - 1]).toEqual({ id: rowCount - 1, tag: `r${(rowCount - 1) & 31}` });

    // Also test streaming writer with forceZip64
    const chunks: Array<Uint8Array> = [];
    for await (const c of stream.bytes(rows.slice(0, 100), { forceZip64: true })) {
      chunks.push(c);
    }
    const merged = Buffer.concat(chunks);
    expect(parse(merged).length).toBe(100);
  });

  test("pure-TS RFC 1951 stored + deflate fallback round-trips cleanly", () => {
    const sample = new TextEncoder().encode("hello pure-ts deflate fallback ".repeat(3000));
    const deflated = deflateRawStoredPureTS(sample);
    const inflated = inflateRawPureTS(deflated, 1024 * 1024, 100, 1024);
    expect(inflated).toEqual(sample);
  });
});
