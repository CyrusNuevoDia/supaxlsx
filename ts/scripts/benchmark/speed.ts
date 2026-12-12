import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { bench, group, run } from "mitata";
import XLSX from "xlsx";
import type {
  parse as ParseAsyncFn,
  stream as AsyncStreamMod,
  terminatePool as TerminatePoolFn,
  workbook as WorkbookAsyncMod,
} from "../../src/index";
import type { bytes as BytesFn, parse as ParseSyncFn } from "../../src/sync";

const { bytes, parse: parseSync } = (await import(
  new URL("../../dist/sync.mjs", import.meta.url).href
)) as { bytes: typeof BytesFn; parse: typeof ParseSyncFn };
const {
  parse: parseAsync,
  stream: asyncStream,
  terminatePool,
  workbook: workbookAsync,
} = (await import(new URL("../../dist/index.mjs", import.meta.url).href)) as {
  parse: typeof ParseAsyncFn;
  stream: typeof AsyncStreamMod;
  terminatePool: typeof TerminatePoolFn;
  workbook: typeof WorkbookAsyncMod;
};

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const DATASETS_DIR = path.join(REPO_ROOT, "datasets");

interface BenchArgs {
  libs: Set<string>;
  filter: string;
  jsonPath: string | null;
}

function parseArgs(): BenchArgs {
  const args = process.argv.slice(2);
  let libFilter = "supaxlsx";
  let filter = "";
  let jsonPath: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--lib" && i + 1 < args.length) {
      libFilter = args[++i]!;
    } else if (a.startsWith("--lib=")) {
      libFilter = a.slice(6);
    } else if (a === "--json" && i + 1 < args.length) {
      jsonPath = args[++i]!;
    } else if (!a.startsWith("-") && !filter) {
      filter = a.toLowerCase();
    }
  }
  const all = libFilter === "*" || libFilter.toLowerCase() === "all";
  const libs = all
    ? new Set(["supaxlsx", "xlsx", "exceljs"])
    : new Set(libFilter.split(",").map((s) => s.trim().toLowerCase()));
  return { libs, filter, jsonPath };
}

const cfg = parseArgs();

interface BenchCase {
  name: string;
  file: string;
  bytes: Uint8Array;
  rows: Array<Record<string, unknown>>;
}

const READ_FILES = [
  "small-mixed.xlsx",
  "messy-i18n-styles.xlsx",
  "wide-120cols.xlsx",
  "numeric-dense-100k.xlsx",
];

const loadedCases: Array<BenchCase> = READ_FILES.map((file) => {
  const buf = new Uint8Array(readFileSync(path.join(DATASETS_DIR, file)));
  const rows = parseSync<Record<string, unknown>>(buf);
  return { name: file, file, bytes: buf, rows };
});

const multisheetBuf = new Uint8Array(
  readFileSync(path.join(DATASETS_DIR, "multisheet-10x50k.xlsx")),
);

for (const c of loadedCases) {
  if (cfg.filter && !c.name.toLowerCase().includes(cfg.filter) && !"parse".includes(cfg.filter)) {
    continue;
  }
  group(`parse :: ${c.name}`, () => {
    if (cfg.libs.has("supaxlsx")) {
      bench("supaxlsx", async () => {
        const res = await parseAsync(c.bytes);
        if (res.length === 0) {
          throw new Error("empty");
        }
      });
    }
    if (cfg.libs.has("xlsx")) {
      bench("xlsx", () => {
        const wb = XLSX.read(c.bytes, { type: "buffer", cellDates: true });
        const ws = wb.Sheets[wb.SheetNames[0]!]!;
        const res = XLSX.utils.sheet_to_json(ws);
        if (res.length === 0) {
          throw new Error("empty");
        }
      });
    }
    if (cfg.libs.has("exceljs") && c.rows.length <= 25_000 && Object.keys(c.rows[0] ?? {}).length <= 25) {
      bench("exceljs", async () => {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(new Uint8Array(c.bytes).buffer);
        const ws = wb.worksheets[0]!;
        let count = 0;
        ws.eachRow(() => {
          count++;
        });
        if (count === 0) {
          throw new Error("empty");
        }
      });
    }
  });
}

if (!cfg.filter || "multisheet".includes(cfg.filter) || "parse".includes(cfg.filter)) {
  group("workbook.parse :: multisheet-10x50k.xlsx", () => {
    if (cfg.libs.has("supaxlsx")) {
      bench("supaxlsx", async () => {
        const wb = await workbookAsync.parse(multisheetBuf);
        if (wb.sheets.length !== 10) {
          throw new Error("bad sheets");
        }
      });
    }
  });
}

for (const c of loadedCases.slice(0, 3)) {
  if (cfg.filter && !c.name.toLowerCase().includes(cfg.filter) && !"bytes".includes(cfg.filter) && !"encode".includes(cfg.filter)) {
    continue;
  }
  const sheetJsWb = XLSX.utils.book_new();
  const sheetJsWs = XLSX.utils.json_to_sheet(c.rows);
  XLSX.utils.book_append_sheet(sheetJsWb, sheetJsWs, "Sheet1");
  const keys = Object.keys(c.rows[0] ?? {});
  const aoa = [keys, ...c.rows.map((r) => keys.map((k) => r[k]))];

  group(`bytes :: ${c.name}`, () => {
    if (cfg.libs.has("supaxlsx")) {
      bench("supaxlsx", () => {
        const out = bytes(c.rows as never, { strings: "shared", compressionLevel: 1 });
        if (out.length === 0) {
          throw new Error("empty");
        }
      });
    }
    if (cfg.libs.has("xlsx")) {
      bench("xlsx", () => {
        const wb = XLSX.utils.book_new();
        const ws = XLSX.utils.aoa_to_sheet(aoa);
        XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
        const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Uint8Array;
        if (out.length === 0) {
          throw new Error("empty");
        }
      });
    }
    if (cfg.libs.has("exceljs") && c.rows.length <= 25_000 && Object.keys(c.rows[0] ?? {}).length <= 25) {
      bench("exceljs", async () => {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet("Sheet1");
        for (const row of aoa) {
          ws.addRow(row);
        }
        const out = await wb.xlsx.writeBuffer();
        if (out.byteLength === 0) {
          throw new Error("empty");
        }
      });
    }
  });
}

if (!cfg.filter || "stream".includes(cfg.filter) || "1m".includes(cfg.filter)) {
  const num100k = loadedCases[3]!;
  group("stream.parse :: numeric-dense-100k.xlsx", () => {
    if (cfg.libs.has("supaxlsx")) {
      bench("supaxlsx", async () => {
        let count = 0;
        await asyncStream.parse(num100k.bytes, { layout: "columns" }, (batch) => {
          const firstCol = Object.values(batch)[0];
          if (firstCol) {
            count += firstCol.length;
          }
        });
        if (count === 0) {
          throw new Error("empty");
        }
      });
    }
  });
}

const results = await run();
await terminatePool();
if (cfg.jsonPath) {
  mkdirSync(path.dirname(cfg.jsonPath), { recursive: true });
  writeFileSync(cfg.jsonPath, JSON.stringify(results, null, 2));
}
