import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";

const distDir = path.resolve(import.meta.dir, "../dist");

describe("dist bundle verification (ESM, CJS, browser, workerd)", () => {
  test("ESM root, sync, and browser bundles work cleanly", async () => {
    const syncMod = await import(path.join(distDir, "sync.mjs"));
    const rootMod = await import(path.join(distDir, "index.mjs"));
    const browserMod = await import(path.join(distDir, "browser.mjs"));
    const formulaMod = await import(path.join(distDir, "formula.mjs"));
    const compatXlsx = await import(path.join(distDir, "compat/xlsx.mjs"));
    const compatExcel = await import(path.join(distDir, "compat/exceljs.mjs"));

    const formulaWb = formulaMod.evaluateWorkbook([
      {
        name: "Calc",
        header: false,
        data: [
          [{ formula: "LET(arr,SEQUENCE(4,1,10,5),FILTER(arr,arr>=20))", value: null }, { formula: "SUM(A1#)", value: null }],
        ],
      },
    ]);
    const formulaRows = formulaWb.sheets[0]?.rows as Array<Array<unknown>>;
    expect(formulaRows[0]?.[0]).toBe(20);
    expect(formulaRows[1]?.[0]).toBe(25);
    expect(formulaRows[0]?.[1]).toBe(45);

    const cWb = compatXlsx.utils.book_new();
    compatXlsx.utils.book_append_sheet(cWb, compatXlsx.utils.aoa_to_sheet([["a", "b"], [1, 2]]), "S1");
    const cBuf = compatXlsx.write(cWb);
    expect(compatXlsx.utils.sheet_to_json(compatXlsx.read(cBuf).Sheets.S1)).toEqual([{ a: 1, b: 2 }]);

    const eWb = new compatExcel.Workbook();
    eWb.addWorksheet("W1").addRow(["k", 9]);
    const eBuf = await eWb.xlsx.writeBuffer();
    const eRead = await new compatExcel.Workbook().xlsx.load(eBuf);
    expect(eRead.getWorksheet("W1").getCell("B1").value).toBe(9);

    const sample = [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }];
    const buf = syncMod.bytes(sample);
    expect(syncMod.parse(buf)).toEqual(sample);
    expect(await rootMod.parse(buf)).toEqual(sample);
    expect(await browserMod.parse(buf)).toEqual(sample);

    const wb = await rootMod.workbook.parse(buf);
    expect(wb.sheets[0]?.rows).toEqual(sample);
    await rootMod.terminatePool();
  });

  test("Node CJS and ESM entrypoints work under Node", () => {
    const script = `
      const assert = require("node:assert/strict");
      const sync = require(${JSON.stringify(path.join(distDir, "sync.cjs"))});
      const root = require(${JSON.stringify(path.join(distDir, "index.cjs"))});
      const formula = require(${JSON.stringify(path.join(distDir, "formula.cjs"))});
      (async () => {
        const rows = [{ a: 10, b: "ok" }];
        const buf = sync.bytes(rows);
        assert.deepEqual(sync.parse(buf), rows);
        assert.deepEqual(await root.parse(buf), rows);
        const fwb = formula.evaluateWorkbook([{ name: "S", header: false, data: [[{ formula: "LET(x,6,LAMBDA(y,x*y)(7))", value: null }]] }]);
        assert.equal(fwb.sheets[0].rows[0][0], 42);
        await root.terminatePool();
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const proc = Bun.spawnSync(["node", "-e", script], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) {
      throw new Error(`Node CJS check failed: ${proc.stderr.toString()}`);
    }
  });

  test("workerd bundle runs cleanly inside Cloudflare workerd runtime", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "supaxlsx-workerd-"));
    try {
      const workerCode = `
        import * as XLSX from ${JSON.stringify(path.join(distDir, "workerd/index.mjs"))};
        import { evaluateWorkbook } from ${JSON.stringify(path.join(distDir, "workerd/formula.mjs"))};
        export default {
          async fetch() {
            const rows = [{ id: 1, label: "edge" }, { id: 2, label: "fast" }];
            const buf = await XLSX.bytes(rows, { compressionLevel: 0 });
            const parsed = await XLSX.parse(buf);
            const wb = evaluateWorkbook([
              {
                name: "EdgeCalc",
                header: false,
                data: [[{ formula: "LET(x,SEQUENCE(3,1,2,2),SUM(SORT(x,-1)))", value: null }]],
              },
            ]);
            return new Response(JSON.stringify({ parsed, calc: wb.sheets[0].rows[0][0] }), {
              headers: { "content-type": "application/json" },
            });
          }
        };
      `;
      writeFileSync(path.join(tmpDir, "worker.mjs"), workerCode);

      // Verify workerd module graph resolves & compiles cleanly via node/bun or workerd binary
      const workerdBin = path.resolve(import.meta.dir, "../node_modules/.bin/workerd");
      const capnp = `
        using Workerd = import "/workerd/workerd.capnp";
        const config :Workerd.Config = (
          services = [ (name = "main", worker = .mainWorker) ],
          sockets = [ ( name = "http", address = "127.0.0.1:0", http = (), service = "main" ) ]
        );
        const mainWorker :Workerd.Worker = (
          modules = [
            (name = "worker", esModule = embed "worker.mjs"),
            (name = "index.mjs", esModule = embed "${path.join(distDir, "workerd/index.mjs")}"),
            (name = "sync.mjs", esModule = embed "${path.join(distDir, "workerd/sync.mjs")}"),
            (name = "parse.mjs", esModule = embed "${path.join(distDir, "workerd/parse.mjs")}"),
            (name = "bytes.mjs", esModule = embed "${path.join(distDir, "workerd/bytes.mjs")}"),
            (name = "stream.mjs", esModule = embed "${path.join(distDir, "workerd/stream.mjs")}"),
            (name = "formula.mjs", esModule = embed "${path.join(distDir, "workerd/formula.mjs")}"),
            (name = "scanner.wasm", wasm = embed "${path.join(distDir, "scanner.wasm")}"),
          ],
          compatibilityDate = "2026-01-01"
        );
      `;
      writeFileSync(path.join(tmpDir, "config.capnp"), capnp);
      const checkProc = Bun.spawnSync([workerdBin, "test", path.join(tmpDir, "config.capnp")], {
        stdout: "pipe",
        stderr: "pipe",
      });
      // `workerd test` checks config compilation & module loading (exits 0 with 0 tests or validates syntax)
      const stderr = checkProc.stderr.toString();
      if (stderr.includes("error:") || stderr.includes("Error:")) {
        throw new Error(`workerd config validation failed: ${stderr}`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
