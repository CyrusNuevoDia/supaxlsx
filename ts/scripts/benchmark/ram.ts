import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import ExcelJS from "exceljs";
import XLSX from "xlsx";
import type {
  parse as ParseAsyncFn,
  stream as AsyncStreamMod,
  terminatePool as TerminatePoolFn,
  workbook as WorkbookAsyncMod,
} from "../../src/index";
import type {
  bytes as BytesFn,
  parse as ParseSyncFn,
  stream as SyncStreamMod,
} from "../../src/sync";

const {
  bytes,
  parse: parseSync,
  stream,
} = (await import(new URL("../../dist/sync.mjs", import.meta.url).href)) as {
  bytes: typeof BytesFn;
  parse: typeof ParseSyncFn;
  stream: typeof SyncStreamMod;
};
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

const RSS_BUDGETS_MB = new Map<string, number>([
  ["parse:wide-120cols.xlsx", 95],
  ["parse:numeric-dense-100k.xlsx", 95],
  ["workbook.parse:multisheet-10x50k.xlsx", 500],
  ["bytes:wide-120cols.xlsx", 55],
  ["stream.parse:massive-1m.xlsx", 65],
  ["stream.bytes:massive-1m.xlsx", 65],
]);

const THIS_FILE = import.meta.filename;
const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const DATASETS_DIR = path.join(REPO_ROOT, "datasets");

function forceGC(): void {
  const bunObj = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun;
  if (bunObj?.gc) {
    bunObj.gc(true);
  } else {
    const gcFn = (globalThis as { gc?: () => void }).gc;
    if (typeof gcFn === "function") {
      gcFn();
    }
  }
}

function peakRssMB(): number {
  return process.memoryUsage().rss / 1_000_000;
}

async function runSingleProbe(
  op: string,
  file: string,
  lib: string,
): Promise<{ op: string; file: string; lib: string; ms: number; mb_s: number; peak_rss_delta_mb: number }> {
  const fullPath = path.join(DATASETS_DIR, file);
  const fileBytes = statSync(fullPath).size;
  const skipFullRead = op === "stream.parse" && lib === "supaxlsx";
  const buf = skipFullRead ? new Uint8Array(0) : new Uint8Array(readFileSync(fullPath));

  // Tiny 2-row init warmup before recording baseMem
  const tiny = bytes([{ a: 1, b: "x" }, { a: 2, b: "y" }]);
  parseSync(tiny);
  await parseAsync(tiny);
  for await (const _r of stream.parse(tiny)) {
    // warmup
  }
  forceGC();
  const baseRss = peakRssMB();
  let maxRss = baseRss;
  const sampleRss = () => {
    const r = peakRssMB();
    if (r > maxRss) {
      maxRss = r;
    }
  };

  const t0 = performance.now();

  if (op === "parse") {
    if (lib === "supaxlsx") {
      const res = await parseAsync(buf);
      sampleRss();
      if (res.length === 0) {
        throw new Error("empty");
      }
    } else if (lib === "xlsx") {
      const wb = XLSX.read(buf, { type: "buffer", cellDates: true });
      const res = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]!]!);
      sampleRss();
      if (res.length === 0) {
        throw new Error("empty");
      }
    } else if (lib === "exceljs") {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(new Uint8Array(buf).buffer);
      sampleRss();
    }
  } else if (op === "workbook.parse") {
    if (lib === "supaxlsx") {
      const wb = await workbookAsync.parse(buf);
      sampleRss();
      if (wb.sheets.length === 0) {
        throw new Error("empty");
      }
      await terminatePool();
    } else if (lib === "xlsx") {
      const wb = XLSX.read(buf, { type: "buffer", cellDates: true });
      for (const n of wb.SheetNames) {
        XLSX.utils.sheet_to_json(wb.Sheets[n]!);
      }
      sampleRss();
    }
  } else if (op === "bytes") {
    const rows = parseSync<Record<string, unknown>>(buf);
    const keys = Object.keys(rows[0] ?? {});
    const aoa = [keys, ...rows.map((r) => keys.map((k) => r[k]))];
    forceGC();
    const bRss = peakRssMB();
    maxRss = bRss;
    const w0 = performance.now();
    if (lib === "supaxlsx") {
      const out = bytes(rows as never, { strings: "shared", compressionLevel: 1 });
      sampleRss();
      if (out.length === 0) {
        throw new Error("empty");
      }
    } else if (lib === "xlsx") {
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
      const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Uint8Array;
      sampleRss();
      if (out.length === 0) {
        throw new Error("empty");
      }
    } else if (lib === "exceljs") {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet("Sheet1");
      for (const row of aoa) {
        ws.addRow(row);
      }
      const out = await wb.xlsx.writeBuffer();
      sampleRss();
      if (out.byteLength === 0) {
        throw new Error("empty");
      }
    }
    const ms = performance.now() - w0;
    const mb = fileBytes / 1_000_000;
    return {
      op,
      file,
      lib,
      ms,
      mb_s: mb / (ms / 1000),
      peak_rss_delta_mb: Math.max(0, maxRss - bRss),
    };
  } else if (op === "stream.parse") {
    let count = 0;
    if (lib === "supaxlsx") {
      await asyncStream.parse(fullPath, { layout: "columns" }, (batch) => {
        const firstCol = Object.values(batch)[0];
        if (firstCol) {
          count += firstCol.length;
        }
        sampleRss();
      });
    } else if (lib === "exceljs") {
      const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([Buffer.from(buf)]), {});
      for await (const ws of reader) {
        for await (const _row of ws) {
          count++;
          if ((count & 16_383) === 0) {
            sampleRss();
          }
        }
      }
    }
    sampleRss();
    if (count === 0) {
      throw new Error("empty");
    }
  } else if (op === "stream.bytes") {
    const rowCount = 1_000_000;
    let totalBytes = 0;
    function* genRows() {
      for (let r = 0; r < rowCount; r++) {
        yield [
          r,
          `cat_${r & 63}`,
          (r * 17) % 10_000,
          (r % 500) * 0.5,
          r * 1.5,
          (r & 255) - 128,
          `tag_${r & 15}`,
          (r * 31) % 997,
          (r % 100) * 0.25,
          r & 1023,
          (r * 13) % 777,
          r * 0.01,
        ];
      }
    }
    if (lib === "supaxlsx") {
      let n = 0;
      for await (const chunk of asyncStream.bytes(genRows(), {
        header: Array.from({ length: 12 }, (_, c) => `col_${c}`),
      })) {
        totalBytes += chunk.length;
        n++;
        if ((n & 31) === 0) {
          sampleRss();
        }
      }
      await terminatePool();
    } else if (lib === "exceljs") {
      const chunks: Array<Uint8Array> = [];
      const sink = new Writable({
        write(chunk: Uint8Array, _enc, cb) {
          chunks.push(chunk);
          totalBytes += chunk.length;
          if (chunks.length > 4) {
            chunks.shift();
          }
          cb();
        },
      });
      const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: sink });
      const ws = writer.addWorksheet("BigData");
      for (const row of genRows()) {
        ws.addRow(row).commit();
      }
      await writer.commit();
      sampleRss();
    }
    const ms = performance.now() - t0;
    const mb = totalBytes / 1_000_000;
    return {
      op,
      file,
      lib,
      ms,
      mb_s: mb / (ms / 1000),
      peak_rss_delta_mb: Math.max(0, maxRss - baseRss),
    };
  }

  const ms = performance.now() - t0;
  const mb = fileBytes / 1_000_000;
  return {
    op,
    file,
    lib,
    ms,
    mb_s: mb / (ms / 1000),
    peak_rss_delta_mb: Math.max(0, maxRss - baseRss),
  };
}

const args = process.argv.slice(2);
if (args[0] === "--single") {
  const op = args[1]!;
  const file = args[2]!;
  const lib = args[3]!;
  const res = await runSingleProbe(op, file, lib);
  console.log(JSON.stringify(res));
} else {
  const checkBudgets = args.includes("--check-budgets");
  const posArgs = args.filter((a) => a !== "--check-budgets");
  const rt = posArgs[0] ?? "bun";
  const libFilter = posArgs[1] ?? "supaxlsx";
  const outJsonl = posArgs[2] ?? "";
  const filter = (posArgs[3] ?? "").toLowerCase();
  const all = libFilter === "*" || libFilter.toLowerCase() === "all";
  const libs = all
    ? ["supaxlsx", "xlsx", "exceljs"]
    : libFilter.split(",").map((s) => s.trim().toLowerCase());

  const jobs: Array<[string, string, string]> = [];
  for (const file of ["small-mixed.xlsx", "messy-i18n-styles.xlsx", "wide-120cols.xlsx", "numeric-dense-100k.xlsx"]) {
    if (filter && !file.includes(filter) && !"parse".includes(filter)) {
      continue;
    }
    for (const lib of libs) {
      if (lib === "exceljs" && (file === "wide-120cols.xlsx" || file === "numeric-dense-100k.xlsx")) {
        continue;
      }
      jobs.push(["parse", file, lib]);
    }
  }
  if (!filter || "multisheet".includes(filter)) {
    for (const lib of libs) {
      if (lib === "exceljs") {
        continue;
      }
      jobs.push(["workbook.parse", "multisheet-10x50k.xlsx", lib]);
    }
  }
  for (const file of ["small-mixed.xlsx", "messy-i18n-styles.xlsx", "wide-120cols.xlsx"]) {
    if (filter && !file.includes(filter) && !"bytes".includes(filter) && !"encode".includes(filter)) {
      continue;
    }
    for (const lib of libs) {
      if (lib === "exceljs" && file === "wide-120cols.xlsx") {
        continue;
      }
      jobs.push(["bytes", file, lib]);
    }
  }
  if (!filter || "stream".includes(filter) || "1m".includes(filter)) {
    for (const lib of libs) {
      if (lib === "xlsx") {
        continue;
      }
      jobs.push(["stream.parse", "massive-1m.xlsx", lib]);
      if (lib === "supaxlsx") {
        jobs.push(["stream.bytes", "massive-1m.xlsx", lib]);
      }
    }
  }

  if (outJsonl) {
    writeEmpty(outJsonl);
  }
  const runner = rt === "bun" ? ["bun", "run", THIS_FILE] : ["node", "--expose-gc", THIS_FILE];
  const budgetFailures: Array<string> = [];
  for (const [op, file, lib] of jobs) {
    const proc = spawnSync(runner[0]!, [...runner.slice(1), "--single", op, file, lib], {
      encoding: "utf8",
    });
    const out = (proc.stdout ?? "").trim();
    if (proc.status === 0 && out) {
      console.log(out);
      if (outJsonl) {
        appendFileSync(outJsonl, out + "\n");
      }
      if (checkBudgets && lib === "supaxlsx") {
        const parsed = JSON.parse(out) as { peak_rss_delta_mb: number };
        const budget = RSS_BUDGETS_MB.get(`${op}:${file}`);
        if (budget !== undefined && parsed.peak_rss_delta_mb > budget) {
          budgetFailures.push(
            `${rt} ${op} ${file}: ${parsed.peak_rss_delta_mb.toFixed(2)} MB > budget ${budget} MB`,
          );
        }
      }
    } else {
      console.error(`Probe failed (${op} ${file} ${lib}):`, proc.stderr);
    }
  }
  if (budgetFailures.length > 0) {
    console.error("RSS budget check failed:\n" + budgetFailures.join("\n"));
    process.exit(1);
  }
}

function writeEmpty(p: string): void {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, "");
}
