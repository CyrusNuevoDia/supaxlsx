import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname;
const BENCH_DIR = path.resolve(HERE, "..", "..", "benchmarks");
const rt = process.argv[2] ?? "bun";
let dataDir = "/tmp/supaxlsx-bench";
const ddIdx = process.argv.indexOf("--data-dir");
if (ddIdx !== -1 && ddIdx + 1 < process.argv.length) {
  dataDir = process.argv[ddIdx + 1]!;
}

interface ProbeRow {
  op: string;
  file: string;
  lib: string;
  ms: number;
  mb_s: number;
  peak_rss_delta_mb: number;
}

interface MitataLayoutEntry {
  name?: string | null;
}

interface MitataBench {
  alias?: string;
  group?: string | number;
  runs?: Array<{ stats?: { avg?: number } }>;
}

const ramPath = path.join(dataDir, `ram-${rt}.jsonl`);
const mitataPath = path.join(dataDir, `mitata-${rt}.json`);

const probes: Array<ProbeRow> = readFileSync(ramPath, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as ProbeRow);

const speedMap = new Map<string, number>();
try {
  const mitata = JSON.parse(readFileSync(mitataPath, "utf8")) as {
    layout?: Array<MitataLayoutEntry>;
    benchmarks?: Array<MitataBench>;
  };
  for (const b of mitata.benchmarks ?? []) {
    const avgNs = b.runs?.[0]?.stats?.avg;
    const groupName =
      typeof b.group === "number" ? (mitata.layout?.[b.group]?.name ?? undefined) : b.group;
    if (groupName && b.alias && avgNs && avgNs > 0) {
      speedMap.set(`${groupName}::${b.alias}`, avgNs / 1_000_000);
    }
  }
} catch {
  // Use probe timings if mitata json absent
}

const lines = ["runtime,op,file,lib,ms,mb_s,peak_rss_delta_mb"];
for (const p of probes) {
  const key = `${p.op} :: ${p.file}::${p.lib}`;
  const mitataMs = speedMap.get(key);
  const ms = mitataMs ?? p.ms;
  const mb = p.mb_s * (p.ms / 1000);
  const mbS = mb / (ms / 1000);
  lines.push(
    `${rt},${p.op},${p.file},${p.lib},${ms.toFixed(3)},${mbS.toFixed(2)},${p.peak_rss_delta_mb.toFixed(2)}`,
  );
}

mkdirSync(BENCH_DIR, { recursive: true });
const outCsv = path.join(BENCH_DIR, `${rt}.csv`);
writeFileSync(outCsv, lines.join("\n") + "\n");
console.log(`Exported ${probes.length} rows to ${outCsv}`);
