import { describe, expect, test } from "bun:test";
import { bytes, parse } from "../src/sync";

describe("columnar layout & projection pushdown", () => {
  test("returns Float64Array for pure numeric columns and promotes mixed columns", () => {
    const rows = [
      { id: 1, val: 10.5, tag: "a", mix: 100 },
      { id: 2, val: 20.5, tag: "b", mix: "str" },
      { id: 3, val: 30.5, tag: "c", mix: 200 },
    ];
    const buf = bytes(rows);

    const cols = parse(buf, { layout: "columns" });
    expect(cols.id).toBeInstanceOf(Float64Array);
    expect(Array.from(cols.id as Float64Array)).toEqual([1, 2, 3]);
    expect(cols.val).toBeInstanceOf(Float64Array);
    expect(Array.from(cols.val as Float64Array)).toEqual([10.5, 20.5, 30.5]);
    expect(cols.tag).toEqual(["a", "b", "c"]);
    expect(cols.mix).toEqual([100, "str", 200]);

    const projected = parse(buf, { layout: "columns", columns: ["val", "tag"] });
    expect(Object.keys(projected)).toEqual(["val", "tag"]);
    expect(Array.from(projected.val as Float64Array)).toEqual([10.5, 20.5, 30.5]);
    expect(projected.tag).toEqual(["a", "b", "c"]);
  });

  test("supports header: false columnar and numeric column projection", () => {
    const buf = bytes([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    const cols = parse(buf, { header: false, layout: "columns", columns: [0, 2] }) as unknown as Array<Float64Array>;
    expect(cols.length).toBe(2);
    expect(Array.from(cols[0]!)).toEqual([1, 4]);
    expect(Array.from(cols[1]!)).toEqual([3, 6]);
  });
});
