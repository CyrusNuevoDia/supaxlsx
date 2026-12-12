import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const HERE = import.meta.dirname;
const TS_ROOT = path.resolve(HERE, "..", "..");
const REPO_ROOT = path.resolve(TS_ROOT, "..");
const DATASETS_DIR = path.join(REPO_ROOT, "datasets");
const BENCH_DIR = path.join(TS_ROOT, "benchmarks");
const TMP_DIR = "/tmp/supaxlsx-chrome-bench";

const CHROME_CANDIDATES = [
  Bun.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p));

interface ChromeMetric {
  op: "parse" | "workbook.parse" | "bytes";
  file: string;
  lib: string;
  ms: number;
  mb_s: number;
  max_raf_ms: number;
  peak_heap_delta_mb: number;
  worker: boolean;
}

interface CDPResponse {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class CDPClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private listeners = new Map<string, Array<(params: Record<string, unknown>) => void>>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as CDPResponse;
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) {return;}
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const handler of handlers) {
            handler(msg.params ?? {});
          }
        }
      }
    };
  }

  static async connect(wsUrl: string): Promise<CDPClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => resolve(new CDPClient(ws));
      ws.onerror = (err) => reject(new Error(`CDP WebSocket error: ${String(err)}`));
    });
  }

  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const existing = this.listeners.get(method);
    if (existing) {
      existing.push(handler);
    } else {
      this.listeners.set(method, [handler]);
    }
  }

  close(): void {
    this.ws.close();
  }
}

async function findChromeBinary(): Promise<string> {
  for (const candidate of CHROME_CANDIDATES) {
    if (await Bun.file(candidate).exists()) {return candidate;}
  }
  throw new Error(`Could not find Chrome/Chromium binary. Checked: ${CHROME_CANDIDATES.join(", ")}`);
}

async function getChromeVersion(chromeBin: string): Promise<string> {
  const proc = Bun.spawn([chromeBin, "--version"], { stdout: "pipe", stderr: "ignore" });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text.trim() || "Chrome";
}

async function waitForDevToolsPort(stderr: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stderr.getReader();
  const decoder = new TextDecoder();
  let acc = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {break;}
    acc += decoder.decode(value, { stream: true });
    const m = acc.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
    if (m) {
      reader.releaseLock();
      return Number(m[1]);
    }
  }
  throw new Error(`Chrome exited without DevTools port:\n${acc}`);
}

async function buildBenchBundle(): Promise<void> {
  await rm(TMP_DIR, { recursive: true, force: true });
  await mkdir(TMP_DIR, { recursive: true });

  const browserBuild = await Bun.build({
    entrypoints: [path.join(TS_ROOT, "dist", "browser.mjs")],
    outdir: TMP_DIR,
    naming: "browser.mjs",
    format: "esm",
    target: "browser",
    minify: true,
  });
  if (!browserBuild.success) {
    throw new Error(`dist/browser.mjs build failed: ${browserBuild.logs.join("\n")}`);
  }

  await Bun.write(
    path.join(TMP_DIR, "client-worker.mjs"),
    Bun.file(path.join(TS_ROOT, "dist", "client-worker.mjs")),
  );
  await Bun.write(
    path.join(TMP_DIR, "xlsx.full.min.js"),
    Bun.file(path.join(TS_ROOT, "node_modules", "xlsx", "dist", "xlsx.full.min.js")),
  );
  await Bun.write(
    path.join(TMP_DIR, "exceljs.min.js"),
    Bun.file(path.join(TS_ROOT, "node_modules", "exceljs", "dist", "exceljs.min.js")),
  );

  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>supaxlsx Chrome Benchmark</title>
  <script src="/xlsx.full.min.js"></script>
  <script src="/exceljs.min.js"></script>
</head>
<body>
  <script type="module">
    import { parse, workbook, bytes, terminatePool } from "/browser.mjs";

    function nextFrame() {
      return new Promise((resolve) => requestAnimationFrame(resolve));
    }

    function getHeapMB() {
      return performance.memory ? performance.memory.usedJSHeapSize / (1024 * 1024) : 0;
    }

    async function measureRun(fn) {
      if (typeof window.gc === "function") {
        window.gc();
        window.gc();
      }
      await nextFrame();
      await nextFrame();

      const baseHeapMB = getHeapMB();
      let peakHeapMB = baseHeapMB;

      let running = true;
      let maxFrameDeltaMs = 0;
      let lastFrame = performance.now();

      const rafLoop = (now) => {
        const delta = now - lastFrame;
        if (delta > maxFrameDeltaMs) maxFrameDeltaMs = delta;
        lastFrame = now;
        const h = getHeapMB();
        if (h > peakHeapMB) peakHeapMB = h;
        if (running) requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);

      const t0 = performance.now();
      const outBytes = await fn();
      const wallMs = performance.now() - t0;
      const afterHeapMB = getHeapMB();
      if (afterHeapMB > peakHeapMB) peakHeapMB = afterHeapMB;

      await nextFrame();
      await nextFrame();
      running = false;

      const heapDeltaMB = Math.max(0, Number((peakHeapMB - baseHeapMB).toFixed(2)));
      return { wallMs, maxFrameDeltaMs, heapDeltaMB, outBytes };
    }

    function median(values) {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    }

    async function runMedian(runs, fn) {
      const results = [];
      for (let i = 0; i < runs; i++) {
        results.push(await measureRun(fn));
      }
      return {
        wallMs: median(results.map((r) => r.wallMs)),
        maxFrameDeltaMs: median(results.map((r) => r.maxFrameDeltaMs)),
        heapDeltaMB: median(results.map((r) => r.heapDeltaMB)),
        outBytes: results[results.length - 1].outBytes,
      };
    }

    window.__runChromeBench = async (jobs) => {
      const cacheBufs = new Map();
      const cacheRows = new Map();
      async function getBuf(file) {
        if (!cacheBufs.has(file)) {
          const resp = await fetch("/datasets/" + file);
          cacheBufs.set(file, await resp.arrayBuffer());
        }
        return cacheBufs.get(file);
      }

      const results = [];
      for (const job of jobs) {
        const { op, file, lib } = job;
        const ab = await getBuf(file);
        const sizeMB = ab.byteLength / 1_000_000;
        const makeFile = () => new File([ab], file, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
        const runs = ab.byteLength > 8_000_000 ? 2 : 3;

        if (op === "parse") {
          if (lib === "supaxlsx") {
            const usesWorker = ab.byteLength >= 256 * 1024;
            await parse(makeFile(), { worker: "auto" });
            const res = await runMedian(runs, async () => {
              const rows = await parse(makeFile(), { worker: "auto" });
              if (rows.length === 0) throw new Error("empty");
              return ab.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: usesWorker,
            });
            await terminatePool();
          } else if (lib === "xlsx") {
            const u8 = new Uint8Array(ab);
            const warmWb = window.XLSX.read(u8, { type: "array", cellDates: true });
            window.XLSX.utils.sheet_to_json(warmWb.Sheets[warmWb.SheetNames[0]]);
            const res = await runMedian(runs, async () => {
              const wb = window.XLSX.read(u8, { type: "array", cellDates: true });
              const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
              if (rows.length === 0) throw new Error("empty");
              return ab.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: false,
            });
          } else if (lib === "exceljs") {
            const warmWb = new window.ExcelJS.Workbook();
            await warmWb.xlsx.load(ab);
            const res = await runMedian(runs, async () => {
              const wb = new window.ExcelJS.Workbook();
              await wb.xlsx.load(ab);
              if (wb.worksheets.length === 0) throw new Error("empty");
              return ab.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: false,
            });
          }
        } else if (op === "workbook.parse") {
          if (lib === "supaxlsx") {
            await workbook.parse(makeFile(), { worker: "auto" });
            const res = await runMedian(2, async () => {
              const wb = await workbook.parse(makeFile(), { worker: "auto" });
              if (wb.sheets.length === 0) throw new Error("empty");
              return ab.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: true,
            });
            await terminatePool();
          } else if (lib === "xlsx") {
            const u8 = new Uint8Array(ab);
            const res = await runMedian(1, async () => {
              const wb = window.XLSX.read(u8, { type: "array", cellDates: true });
              for (const n of wb.SheetNames) {
                window.XLSX.utils.sheet_to_json(wb.Sheets[n]);
              }
              return ab.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: false,
            });
          }
        } else if (op === "bytes") {
          if (!cacheRows.has(file)) {
            const parsed = await parse(new Uint8Array(ab), { worker: false });
            const keys = Object.keys(parsed[0] ?? {});
            const aoa = [keys, ...parsed.map((r) => keys.map((k) => r[k]))];
            cacheRows.set(file, { rows: parsed, aoa });
          }
          const { rows, aoa } = cacheRows.get(file);
          if (lib === "supaxlsx") {
            const usesWorker = rows.length >= 2000;
            await bytes(rows, { worker: "auto" });
            const res = await runMedian(runs, async () => {
              const out = await bytes(rows, { worker: "auto" });
              if (out.byteLength === 0) throw new Error("empty");
              return out.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: usesWorker,
            });
            await terminatePool();
          } else if (lib === "xlsx") {
            const res = await runMedian(runs, async () => {
              const wb = window.XLSX.utils.book_new();
              const ws = window.XLSX.utils.aoa_to_sheet(aoa);
              window.XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
              const out = window.XLSX.write(wb, { type: "array", bookType: "xlsx", compression: true });
              if (out.byteLength === 0) throw new Error("empty");
              return out.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: false,
            });
          } else if (lib === "exceljs") {
            const res = await runMedian(runs, async () => {
              const wb = new window.ExcelJS.Workbook();
              const ws = wb.addWorksheet("Sheet1");
              for (const row of aoa) ws.addRow(row);
              const out = await wb.xlsx.writeBuffer();
              if (out.byteLength === 0) throw new Error("empty");
              return out.byteLength;
            });
            results.push({
              op, file, lib,
              ms: Number(res.wallMs.toFixed(3)),
              mb_s: Number((sizeMB / (res.wallMs / 1000)).toFixed(2)),
              max_raf_ms: Number(res.maxFrameDeltaMs.toFixed(2)),
              peak_heap_delta_mb: res.heapDeltaMB,
              worker: false,
            });
          }
        }
      }
      return { userAgent: navigator.userAgent, results };
    };
  </script>
</body>
</html>`;

  await Bun.write(path.join(TMP_DIR, "bench.html"), html);
}

function startStaticServer() {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/favicon.ico") {
        return new Response(null, { status: 204 });
      }
      if (url.pathname.startsWith("/datasets/")) {
        const name = url.pathname.slice("/datasets/".length);
        return new Response(Bun.file(path.join(DATASETS_DIR, name)));
      }
      const rel = url.pathname === "/" ? "bench.html" : url.pathname.slice(1);
      const filePath = path.join(TMP_DIR, rel);
      const headers: Record<string, string> = {};
      if (rel.endsWith(".mjs") || rel.endsWith(".js")) {
        headers["content-type"] = "application/javascript; charset=utf-8";
      } else if (rel.endsWith(".html")) {
        headers["content-type"] = "text/html; charset=utf-8";
      }
      return new Response(Bun.file(filePath), { headers });
    },
  });
}

interface BrowserBenchArgs {
  libs: Set<string>;
  filter: string;
  allFlag: boolean;
}

function parseArgs(): BrowserBenchArgs {
  const args = process.argv.slice(2);
  let libFilter = "supaxlsx";
  let filter = "";
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--lib" && i + 1 < args.length) {
      libFilter = args[++i]!;
    } else if (a.startsWith("--lib=")) {
      libFilter = a.slice(6);
    } else if (!a.startsWith("-") && !filter) {
      filter = a.toLowerCase();
    }
  }
  const allFlag = libFilter === "*" || libFilter.toLowerCase() === "all";
  const libs = allFlag
    ? new Set(["supaxlsx", "xlsx", "exceljs"])
    : new Set(libFilter.split(",").map((s) => s.trim().toLowerCase()));
  return { libs, filter, allFlag };
}

const { libs, filter, allFlag } = parseArgs();
const jobs: Array<{ op: "parse" | "workbook.parse" | "bytes"; file: string; lib: string }> = [];

for (const file of ["small-mixed.xlsx", "messy-i18n-styles.xlsx", "wide-120cols.xlsx", "numeric-dense-100k.xlsx"]) {
  if (filter && !file.includes(filter) && !"parse".includes(filter)) {continue;}
  for (const lib of ["supaxlsx", "xlsx", "exceljs"]) {
    if (!libs.has(lib)) {continue;}
    if (lib === "exceljs" && (file === "wide-120cols.xlsx" || file === "numeric-dense-100k.xlsx")) {
      continue;
    }
    jobs.push({ op: "parse", file, lib });
  }
}

if (!filter || "multisheet".includes(filter) || "workbook".includes(filter)) {
  for (const lib of ["supaxlsx", "xlsx"]) {
    if (libs.has(lib)) {
      jobs.push({ op: "workbook.parse", file: "multisheet-10x50k.xlsx", lib });
    }
  }
}

for (const file of ["small-mixed.xlsx", "messy-i18n-styles.xlsx", "wide-120cols.xlsx"]) {
  if (filter && !file.includes(filter) && !"bytes".includes(filter) && !"encode".includes(filter)) {
    continue;
  }
  for (const lib of ["supaxlsx", "xlsx", "exceljs"]) {
    if (!libs.has(lib)) {continue;}
    if (lib === "exceljs" && file === "wide-120cols.xlsx") {continue;}
    jobs.push({ op: "bytes", file, lib });
  }
}

const chromeBin = await findChromeBinary();
const chromeVer = await getChromeVersion(chromeBin);
console.log(`Running Headless Chrome benchmarks (${chromeVer}, ${jobs.length} cases)...`);

await buildBenchBundle();
const server = startStaticServer();
const profileDir = await mkdtemp(path.join(os.tmpdir(), "supaxlsx-chrome-"));

const chrome = Bun.spawn(
  [
    chromeBin,
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--enable-precise-memory-info",
    "--js-flags=--expose-gc",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "about:blank",
  ],
  { stdout: "ignore", stderr: "pipe" },
);

let cdp: CDPClient | null = null;
try {
  const debugPort = await waitForDevToolsPort(chrome.stderr);
  const targetsResp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
  const targets = (await targetsResp.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error(`No inspectable page target found: ${JSON.stringify(targets)}`);
  }

  cdp = await CDPClient.connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.exceptionThrown", (params) => {
    console.error("[Chrome exception]", JSON.stringify(params));
  });

  const loadPromise = new Promise<void>((resolve) => {
    cdp!.on("Page.loadEventFired", () => resolve());
  });
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${server.port}/bench.html` });
  await loadPromise;

  const evalRes = await cdp.send("Runtime.evaluate", {
    expression: `window.__runChromeBench(${JSON.stringify(jobs)})`,
    awaitPromise: true,
    returnByValue: true,
  });

  if (evalRes.exceptionDetails) {
    throw new Error(`Chrome benchmark failed: ${JSON.stringify(evalRes.exceptionDetails)}`);
  }

  const value = (evalRes.result as { value?: { userAgent: string; results: Array<ChromeMetric> } })?.value;
  if (!value) {
    throw new Error("Empty result from Chrome");
  }

  for (const r of value.results) {
    const rafTag = r.max_raf_ms > 17.0 ? "STALL" : "60fps";
    console.log(
      `  ${r.op.padEnd(13)} | ${r.file.padEnd(24)} | ${r.lib.padEnd(9)} | ` +
        `${r.ms.toFixed(2).padStart(8)} ms | ${r.mb_s.toFixed(2).padStart(6)} MB/s | ` +
        `max rAF ${r.max_raf_ms.toFixed(1).padStart(6)} ms (${rafTag}) | ` +
        `heap Δ ${r.peak_heap_delta_mb.toFixed(1).padStart(5)} MB`,
    );
  }

  if (!filter && allFlag) {
    await mkdir(BENCH_DIR, { recursive: true });
    const shortVer = chromeVer.match(/Chrome\s+(\d+)/)?.[1] ? `Chrome ${chromeVer.match(/Chrome\s+(\d+)/)![1]}` : "Chrome";
    const lines = ["runtime,op,file,lib,ms,mb_s,max_raf_ms,peak_heap_delta_mb,worker"];
    for (const r of value.results) {
      lines.push(
        `${shortVer},${r.op},${r.file},${r.lib},${r.ms.toFixed(3)},${r.mb_s.toFixed(2)},${r.max_raf_ms.toFixed(2)},${r.peak_heap_delta_mb.toFixed(2)},${r.worker}`,
      );
    }
    const outCsv = path.join(BENCH_DIR, "chrome.csv");
    await Bun.write(outCsv, lines.join("\n") + "\n");
    console.log(`Exported ${value.results.length} rows to ${outCsv}`);
  }
} finally {
  cdp?.close();
  chrome.kill();
  await chrome.exited;
  void server.stop(true);
  await rm(profileDir, { recursive: true, force: true });
  await rm(TMP_DIR, { recursive: true, force: true });
}
