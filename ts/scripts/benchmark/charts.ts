import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const BENCH_DIR = path.resolve(HERE, "..", "..", "benchmarks");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");

const rt = process.argv[2] ?? "bun";
const csvPath = path.join(BENCH_DIR, `${rt}.csv`);

interface Row {
  op: string;
  file: string;
  lib: string;
  ms: number;
  mb_s: number;
  rss: number;
}

interface Point {
  key: string;
  label: string;
  speed: number;
  rss: number;
  kind: "supaxlsx" | "other";
  stalled?: boolean;
}

interface PanelSpec {
  title: string;
  subtitle: string;
  points: Array<Point>;
  yLabel?: string;
  rafThreshold?: number;
}

interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface Placement {
  lx: number;
  ly: number;
  anchor: "start" | "end" | "middle";
  box: Box;
  dist: number;
  cost: number;
}

const DATASET_META = new Map([
  ["small-mixed.xlsx", { title: "small-mixed.xlsx", shape: "117 KB · 1,000 × 12 · mixed + formulas" }],
  ["messy-i18n-styles.xlsx", { title: "messy-i18n-styles.xlsx", shape: "2.6 MB · 20,000 × 15 · i18n + styles" }],
  ["wide-120cols.xlsx", { title: "wide-120cols.xlsx", shape: "9.7 MB · 10,000 × 120 · wide" }],
  ["numeric-dense-100k.xlsx", { title: "numeric-dense-100k.xlsx", shape: "11 MB · 100,000 × 10 · numeric" }],
  ["multisheet-10x50k.xlsx", { title: "multisheet-10x50k.xlsx", shape: "35 MB · 10 sheets × 50k rows" }],
  ["massive-1m.xlsx", { title: "massive-1m.xlsx", shape: "113 MB · 1,000,000 × 12 · streaming" }],
]);

function escXml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function niceTicks(maxVal: number, targetCount: number): Array<number> {
  const safeMax = maxVal <= 0 ? 1 : maxVal;
  const stepRaw = safeMax / targetCount;
  const mag = 10 ** Math.floor(Math.log10(stepRaw));
  const norm = stepRaw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const ticks: Array<number> = [];
  for (let v = 0; v <= safeMax * 1.06 + step * 0.01; v += step) {
    ticks.push(Number(v.toFixed(4)));
  }
  if (ticks.length < 2) {ticks.push(Number(step.toFixed(4)));}
  return ticks;
}

function formatTick(v: number): string {
  if (v === 0) {return "0";}
  if (v >= 1000) {return `${Math.round(v)}`;}
  if (Number.isInteger(v)) {return `${v}`;}
  return v.toFixed(v < 1 ? 2 : 1).replace(/\.?0+$/, "");
}

function boxesOverlap(a: Box, b: Box): boolean {
  return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
}

const OFFSETS: Array<{ dx: number; dy: number; anchor: "start" | "end" | "middle" }> = [
  { dx: 12, dy: 3.5, anchor: "start" },
  { dx: 12, dy: -7, anchor: "start" },
  { dx: -12, dy: 3.5, anchor: "end" },
  { dx: -12, dy: -7, anchor: "end" },
  { dx: 0, dy: -14, anchor: "middle" },
  { dx: 0, dy: 15, anchor: "middle" },
  { dx: 8, dy: 14, anchor: "start" },
  { dx: -8, dy: 14, anchor: "end" },
  { dx: 18, dy: -10, anchor: "start" },
  { dx: 18, dy: 4, anchor: "start" },
  { dx: 18, dy: 16, anchor: "start" },
  { dx: 26, dy: -18, anchor: "start" },
  { dx: 26, dy: -4, anchor: "start" },
  { dx: 26, dy: 10, anchor: "start" },
  { dx: 26, dy: 22, anchor: "start" },
  { dx: 38, dy: -26, anchor: "start" },
  { dx: 38, dy: -12, anchor: "start" },
  { dx: 38, dy: 2, anchor: "start" },
  { dx: 38, dy: 16, anchor: "start" },
  { dx: 38, dy: 30, anchor: "start" },
  { dx: 54, dy: -32, anchor: "start" },
  { dx: 54, dy: -18, anchor: "start" },
  { dx: 54, dy: -4, anchor: "start" },
  { dx: 54, dy: 12, anchor: "start" },
  { dx: 54, dy: 26, anchor: "start" },
  { dx: -18, dy: -14, anchor: "end" },
  { dx: -18, dy: 16, anchor: "end" },
  { dx: -28, dy: -22, anchor: "end" },
  { dx: -28, dy: 22, anchor: "end" },
  { dx: 0, dy: -22, anchor: "middle" },
  { dx: 0, dy: 26, anchor: "middle" },
];

function renderPanel(panel: PanelSpec, ox: number, oy: number, pw: number, ph: number): string {
  const pad = { l: 48, r: 16, t: 38, b: 36 };
  const plotX = ox + pad.l;
  const plotY = oy + pad.t;
  const plotW = pw - pad.l - pad.r;
  const plotH = ph - pad.t - pad.b;

  const maxSpeed = Math.max(...panel.points.map((p) => p.speed), 1);
  const maxRss = Math.max(...panel.points.map((p) => p.rss), 0.1);

  const xTicks = niceTicks(maxSpeed * 1.12, 4);
  const yTicks = niceTicks(maxRss * 1.16, 4);
  const domX = Math.max(maxSpeed * 1.1, xTicks.at(-1) ?? 1);
  const domY = Math.max(maxRss * 1.12, yTicks.at(-1) ?? 1);

  const sx = (v: number): number => plotX + (v / domX) * plotW;
  const sy = (v: number): number => plotY + (v / domY) * plotH;

  const out: Array<string> = [
    `<text x="${plotX}" y="${oy + 16}" font-size="13" font-weight="650" fill="#0F172A">${escXml(panel.title)}</text>`,
    `<text x="${plotX}" y="${oy + 30}" font-size="10.5" fill="#64748B">${escXml(panel.subtitle)}</text>`,
  ];

  for (const tx of xTicks) {
    const px = sx(tx);
    if (px > plotX + plotW + 1) {continue;}
    if (tx > 0) {
      out.push(
        `<line x1="${px.toFixed(1)}" y1="${plotY}" x2="${px.toFixed(1)}" y2="${plotY + plotH}" stroke="#E2E8F0" stroke-width="0.75" stroke-dasharray="2,3" />`,
      );
    }
    out.push(
      `<text x="${px.toFixed(1)}" y="${plotY + plotH + 14}" text-anchor="middle" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#64748B">${formatTick(tx)}</text>`,
    );
  }
  for (const ty of yTicks) {
    const py = sy(ty);
    if (py > plotY + plotH + 1) {continue;}
    if (py < plotY + plotH - 1) {
      out.push(
        `<line x1="${plotX}" y1="${py.toFixed(1)}" x2="${plotX + plotW}" y2="${py.toFixed(1)}" stroke="#E2E8F0" stroke-width="0.75" stroke-dasharray="2,3" />`,
      );
    }
    out.push(
      `<text x="${plotX - 7}" y="${(py + 3.5).toFixed(1)}" text-anchor="end" font-size="10" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#64748B">${formatTick(ty)}</text>`,
    );
  }

  // Clean L-axes
  const yAxisTitle = panel.yLabel ?? "Peak RSS Δ (MB) · leaner →";
  out.push(
    `<line x1="${plotX}" y1="${plotY}" x2="${plotX}" y2="${plotY + plotH}" stroke="#CBD5E1" stroke-width="1" />`,
    `<line x1="${plotX}" y1="${plotY + plotH}" x2="${plotX + plotW}" y2="${plotY + plotH}" stroke="#CBD5E1" stroke-width="1" />`,
    `<text x="${(plotX + plotW / 2).toFixed(1)}" y="${oy + ph - 5}" text-anchor="middle" font-size="10" fill="#64748B">Speed (MB/s · faster →)</text>`,
    `<text x="${ox + 13}" y="${(plotY + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 ${ox + 13} ${(plotY + plotH / 2).toFixed(1)})" font-size="10" fill="#64748B">${escXml(yAxisTitle)}</text>`,
  );

  if (panel.rafThreshold !== undefined && panel.rafThreshold <= domY) {
    const ry = sy(panel.rafThreshold);
    out.push(
      `<line x1="${plotX}" y1="${ry.toFixed(1)}" x2="${plotX + plotW}" y2="${ry.toFixed(1)}" stroke="#FCA5A5" stroke-width="1" stroke-dasharray="4,3" />`,
      `<text x="${plotX + plotW - 2}" y="${(ry - 3).toFixed(1)}" text-anchor="end" font-size="8.5" fill="#B91C1C">60fps (${panel.rafThreshold} ms)</text>`,
    );
  }

  const mapped = panel.points.map((p) => ({
    ...p,
    px: sx(p.speed),
    py: sy(p.rss),
  }));

  const obstacles: Array<Box> = mapped.map((p) => {
    const r = p.kind === "other" ? 6 : 10.5;
    return { x1: p.px - r, y1: p.py - r, x2: p.px + r, y2: p.py + r };
  });

  const placementOrder = [...mapped].sort((a, b) => {
    const pa = a.kind === "other" ? 0 : 1;
    const pb = b.kind === "other" ? 0 : 1;
    if (pa !== pb) {return pb - pa;}
    return b.speed - a.speed;
  });

  const placements = new Map<string, Placement>();
  for (const p of placementOrder) {
    const isOurs = p.kind === "supaxlsx";
    const charW = isOurs ? 6.4 : 5.9;
    const textW = p.label.length * charW + 4;
    const textH = 12;
    let best: Placement | null = null;

    for (const c of OFFSETS) {
      const lx = p.px + c.dx;
      const ly = p.py + c.dy;
      let bx1 = lx;
      if (c.anchor === "end") {bx1 = lx - textW;}
      else if (c.anchor === "middle") {bx1 = lx - textW / 2;}
      const box: Box = {
        x1: bx1 - 2,
        y1: ly - textH + 1,
        x2: bx1 + textW + 2,
        y2: ly + 3,
      };
      if (
        box.x1 < plotX + 2 ||
        box.x2 > plotX + plotW - 1 ||
        box.y1 < plotY + 1 ||
        box.y2 > plotY + plotH - 1
      ) {
        continue;
      }
      if (obstacles.some((o) => boxesOverlap(box, o))) {continue;}
      const dist = Math.hypot(c.dx, c.dy);
      const cost = dist + (c.anchor === "start" && p.px < plotX + plotW * 0.45 ? 0 : 1.5);
      if (!best || cost < best.cost) {
        best = { lx, ly, anchor: c.anchor, box, dist, cost };
      }
    }

    if (!best) {
      for (let dx = 14; dx <= 120; dx += 14) {
        for (let dy = -60; dy <= 60; dy += 13) {
          const lx = p.px + dx;
          const ly = p.py + dy;
          const box: Box = { x1: lx - 2, y1: ly - textH + 1, x2: lx + textW + 2, y2: ly + 3 };
          if (
            box.x1 < plotX + 2 ||
            box.x2 > plotX + plotW - 1 ||
            box.y1 < plotY + 1 ||
            box.y2 > plotY + plotH - 1
          ) {
            continue;
          }
          if (!obstacles.some((o) => boxesOverlap(box, o))) {
            const dist = Math.hypot(dx, dy);
            best = { lx, ly, anchor: "start", box, dist, cost: dist };
            break;
          }
        }
        if (best) {break;}
      }
    }

    if (!best) {
      const lx = Math.min(plotX + plotW - textW - 2, Math.max(plotX + 4, p.px + 8));
      const ly = Math.min(plotY + plotH - 4, Math.max(plotY + 12, p.py - 6));
      const box: Box = { x1: lx - 2, y1: ly - textH + 1, x2: lx + textW + 2, y2: ly + 3 };
      best = { lx, ly, anchor: "start", box, dist: Math.hypot(lx - p.px, ly - p.py), cost: 999 };
    }

    obstacles.push(best.box);
    placements.set(p.key, best);
  }

  for (const p of mapped) {
    const pl = placements.get(p.key);
    if (!pl || pl.dist <= 14) {continue;}
    const targetX = pl.anchor === "start" ? pl.lx - 3 : pl.anchor === "end" ? pl.lx + 3 : pl.lx;
    const targetY = pl.ly - 3.5;
    const stroke = p.kind === "other" ? "#CBD5E1" : "#93C5FD";
    out.push(
      `<line x1="${p.px.toFixed(1)}" y1="${p.py.toFixed(1)}" x2="${targetX.toFixed(1)}" y2="${targetY.toFixed(1)}" stroke="${stroke}" stroke-width="0.9" />`,
    );
  }

  for (const p of mapped) {
    if (p.kind !== "other") {continue;}
    const fill = p.stalled ? "#DC2626" : "#9CA3AF";
    out.push(
      `<circle cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="3.8" fill="${fill}" stroke="#FFFFFF" stroke-width="1" />`,
    );
  }

  for (const p of mapped) {
    if (p.kind !== "supaxlsx") {continue;}
    const x = p.px;
    const y = p.py;
    out.push(
      `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="9.5" fill="#2563EB" opacity="0.14" />`,
      `<polygon points="${x.toFixed(1)},${(y - 5.8).toFixed(1)} ${(x + 5.8).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + 5.8).toFixed(1)} ${(x - 5.8).toFixed(1)},${y.toFixed(1)}" fill="#2563EB" stroke="#FFFFFF" stroke-width="1.2" />`,
    );
  }

  for (const p of mapped) {
    const pl = placements.get(p.key);
    if (!pl) {continue;}
    const isOurs = p.kind === "supaxlsx";
    const fill = isOurs ? "#1D4ED8" : p.stalled ? "#B91C1C" : "#6B7280";
    const weight = isOurs ? "650" : "450";
    const size = isOurs ? "10.5" : "9.8";
    out.push(
      `<text x="${pl.lx.toFixed(1)}" y="${pl.ly.toFixed(1)}" text-anchor="${pl.anchor}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escXml(p.label)}</text>`,
    );
  }

  return out.join("\n");
}

function renderGridSvg(
  title: string,
  subtitle: string,
  panels: Array<PanelSpec>,
  cols: number,
  directionCue = "↗ Top-right = faster & leaner",
): string {
  const numRows = Math.ceil(panels.length / cols);
  const marginX = 20;
  const headerH = 56;
  const gapX = 24;
  const gapY = 22;
  const panelW = 448;
  const panelH = 238;
  const width = marginX * 2 + cols * panelW + (cols - 1) * gapX;
  const height = headerH + numRows * panelH + (numRows - 1) * gapY + 16;

  const body: Array<string> = [
    `<text x="${marginX}" y="26" font-size="16" font-weight="700" fill="#0F172A">${escXml(title)}</text>`,
    `<text x="${marginX}" y="43" font-size="11" fill="#64748B">${escXml(subtitle)}</text>`,
    `<text x="${width - marginX}" y="43" text-anchor="end" font-size="10.5" fill="#64748B">${escXml(directionCue)}</text>`,
    `<line x1="${marginX}" y1="${headerH - 4}" x2="${width - marginX}" y2="${headerH - 4}" stroke="#E2E8F0" stroke-width="1" />`,
  ];

  for (let i = 0; i < panels.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = marginX + col * (panelW + gapX);
    const oy = headerH + 6 + row * (panelH + gapY);
    body.push(renderPanel(panels[i]!, ox, oy, panelW, panelH));
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" fill="#FFFFFF" stroke="#E2E8F0" />`,
    ...body,
    "</svg>",
    "",
  ].join("\n");
}

const isChrome = rt === "chrome";
const rawLines = readFileSync(csvPath, "utf8").trim().split("\n");
const csvRuntime = rawLines[1]?.split(",")[0] ?? rt;

const rows: Array<Row> = rawLines
  .slice(1)
  .filter(Boolean)
  .map((line) => {
    const cols = line.split(",");
    return {
      op: cols[1]!,
      file: cols[2]!,
      lib: cols[3]!,
      ms: Number(cols[4]),
      mb_s: Number(cols[5]),
      rss: Number(cols[6]), // peak_rss_delta_mb for bun/node, max_raf_ms for chrome
    };
  });

const readGroups = new Map<string, Array<Row>>();
const writeGroups = new Map<string, Array<Row>>();
for (const r of rows) {
  const targetMap = r.op.includes("bytes") ? writeGroups : readGroups;
  const key = `${r.op}::${r.file}`;
  const list = targetMap.get(key) ?? [];
  list.push(r);
  targetMap.set(key, list);
}

function toPanels(groups: Map<string, Array<Row>>): Array<PanelSpec> {
  return Array.from(groups.entries()).map(([key, grpRows]) => {
    const [op, file] = key.split("::");
    const meta = DATASET_META.get(file!) ?? { title: file!, shape: "" };
    const subtitle = meta.shape ? `${meta.shape} · ${op}` : op!;
    const hasCanonicalOurs = grpRows.some((r) => r.lib === "supaxlsx");
    const seen = new Set<string>();
    const points: Array<Point> = [];
    for (const r of grpRows) {
      const isOurs = r.lib === "supaxlsx" || r.lib.startsWith("supaxlsx/") || r.lib.startsWith("supaxlsx_");
      if (isOurs && hasCanonicalOurs && r.lib !== "supaxlsx") {
        continue;
      }
      const label = isOurs ? "supaxlsx" : r.lib;
      if (seen.has(label)) {
        continue;
      }
      seen.add(label);
      points.push({
        key: label,
        label,
        speed: r.mb_s,
        rss: r.rss,
        kind: isOurs ? "supaxlsx" : "other",
        stalled: isChrome && !isOurs && r.rss > 17.0,
      });
    }
    return isChrome
      ? {
          title: meta.title,
          subtitle,
          points,
          yLabel: "Max rAF (ms) · smoother →",
          rafThreshold: 16.7,
        }
      : { title: meta.title, subtitle, points };
  });
}

const rtLabel =
  rt === "bun" ? "Bun 1.4.5" : rt === "node" ? "Node v26.14.0" : isChrome ? csvRuntime : rt;
const readPanels = toPanels(readGroups);
const writePanels = toPanels(writeGroups);

mkdirSync(ASSETS_DIR, { recursive: true });
if (readPanels.length > 0) {
  writeFileSync(
    path.join(ASSETS_DIR, `speed-vs-ram-${rt}.svg`),
    renderGridSvg(
      isChrome
        ? `Browser XLSX parsing: speed vs. UI frame stall (${rtLabel})`
        : `XLSX parse speed vs. memory — ${rtLabel}`,
      isChrome
        ? "Apple M3 Max (arm64) · full parse materialization · Red points drop 60fps frames (> 16.7 ms max rAF)"
        : "mitata throughput (MB/s) vs. isolated-process Peak RSS Δ (MB) · Apple M3 Max",
      readPanels,
      Math.min(2, readPanels.length),
      isChrome ? "↗ Top-right = faster & 60fps smooth" : "↗ Top-right = faster & leaner",
    ),
  );
}
if (writePanels.length > 0) {
  writeFileSync(
    path.join(ASSETS_DIR, `encode-speed-vs-ram-${rt}.svg`),
    renderGridSvg(
      isChrome
        ? `Browser XLSX encoding (bytes): speed vs. UI frame stall (${rtLabel})`
        : `XLSX encode speed vs. memory — ${rtLabel}`,
      isChrome
        ? "Apple M3 Max (arm64) · encode rows to .xlsx Uint8Array · Red points drop 60fps frames (> 16.7 ms max rAF)"
        : "mitata throughput (MB/s) vs. isolated-process Peak RSS Δ (MB) · Apple M3 Max",
      writePanels,
      Math.min(2, writePanels.length),
      isChrome ? "↗ Top-right = faster & 60fps smooth" : "↗ Top-right = faster & leaner",
    ),
  );
}
console.log(`Generated supacsv-style SVG charts for ${rt}`);
