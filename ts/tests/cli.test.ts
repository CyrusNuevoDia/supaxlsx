import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { parse, workbook } from "../src/sync";

const CLI_PATH = path.resolve(import.meta.dir, "../dist/cli.mjs");

describe("Goal 3: Zero-dep TS CLI", () => {
  test("inspect, convert (xlsx <-> csv/json/jsonl), eval, and validate work end-to-end", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "supaxlsx-cli-ts-"));
    try {
      const srcXlsx = path.join(dir, "raw.xlsx");
      const rawBuf = workbook.bytes([
        {
          name: "Calc",
          header: false,
          data: [
            ["item", "qty", "price", "total"],
            ["pen", 3, 2.5, { formula: "B2*C2", value: null }],
            ["book", 2, 10, { formula: "B3*C3", value: null }],
          ],
        },
      ]);
      writeFileSync(srcXlsx, rawBuf);

      // 1. inspect --json
      const pInspect = Bun.spawnSync(["node", CLI_PATH, "inspect", srcXlsx, "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pInspect.exitCode).toBe(0);
      expect(JSON.parse(pInspect.stdout.toString()).sheetNames).toEqual(["Calc"]);

      // 2. validate valid & invalid
      const pValid = Bun.spawnSync(["node", CLI_PATH, "validate", srcXlsx, "--json"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pValid.exitCode).toBe(0);
      expect(JSON.parse(pValid.stdout.toString()).valid).toBe(true);

      const badPath = path.join(dir, "bad.xlsx");
      writeFileSync(badPath, new Uint8Array([1, 2, 3, 4]));
      const pBad = Bun.spawnSync(["node", CLI_PATH, "validate", badPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pBad.exitCode).toBe(1);

      // 3. eval -> -o eval.xlsx
      const evalXlsx = path.join(dir, "eval.xlsx");
      const pEval = Bun.spawnSync(["node", CLI_PATH, "eval", srcXlsx, "-o", evalXlsx], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pEval.exitCode).toBe(0);
      expect(parse(readFileSync(evalXlsx))).toEqual([
        { item: "pen", qty: 3, price: 2.5, total: 7.5 },
        { item: "book", qty: 2, price: 10, total: 20 },
      ]);

      // 4. convert xlsx -> csv / jsonl, and csv -> xlsx
      const csvOut = path.join(dir, "out.csv");
      const pCsv = Bun.spawnSync(["node", CLI_PATH, "convert", srcXlsx, csvOut, "--eval"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pCsv.exitCode).toBe(0);
      expect(readFileSync(csvOut, "utf8")).toContain("pen,3,2.5,7.5");

      const jsonlOut = path.join(dir, "out.jsonl");
      const pJsonl = Bun.spawnSync(["node", CLI_PATH, "convert", evalXlsx, jsonlOut], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pJsonl.exitCode).toBe(0);
      expect(readFileSync(jsonlOut, "utf8").trim().split("\n").length).toBe(2);

      const roundXlsx = path.join(dir, "from_csv.xlsx");
      const pRound = Bun.spawnSync(["node", CLI_PATH, "convert", csvOut, roundXlsx], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(pRound.exitCode).toBe(0);
      expect(parse(readFileSync(roundXlsx))).toEqual([
        { item: "pen", qty: 3, price: 2.5, total: 7.5 },
        { item: "book", qty: 2, price: 10, total: 20 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
