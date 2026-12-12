import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { bytes, stream } from "../ts/src/sync";
import type { EncodeRow, EncodeSheetInput } from "../ts/src/types";

const DATASETS_DIR = import.meta.dir;

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    return s / 4_294_967_296;
  };
}

async function ensureSmallMixed(): Promise<void> {
  const outPath = path.join(DATASETS_DIR, "small-mixed.xlsx");
  if (existsSync(outPath) && statSync(outPath).size > 0) {
    console.log(`cached  small-mixed.xlsx`);
    return;
  }
  const rng = makeRng(1001);
  const rows: Array<EncodeRow> = [];
  for (let i = 0; i < 1000; i++) {
    rows.push({
      id: i + 1,
      code: `SKU-${(i % 97).toString().padStart(3, "0")}`,
      qty: Math.floor(rng() * 500),
      price: Math.round(rng() * 10_000) / 100,
      discount: Math.round(rng() * 50) / 100,
      active: (i & 1) === 0,
      created: new Date(Date.UTC(2024, i % 12, 1 + (i % 28))),
      region: ["NA", "EU", "APAC", "LATAM"][i & 3]!,
      note: i % 10 === 0 ? "Urgent & <Priority>" : `Order ${i}`,
      weight: Math.round(rng() * 1000) / 10,
      tax: Math.round(rng() * 200) / 100,
      total: { formula: `C${i + 2}*D${i + 2}`, value: i * 1.5 },
    });
  }
  await Bun.write(outPath, bytes(rows, { sheetName: "Orders", strings: "shared" }));
  console.log(`created small-mixed.xlsx (${(statSync(outPath).size / 1024).toFixed(1)} KB)`);
}

async function ensureMessyI18n(): Promise<void> {
  const outPath = path.join(DATASETS_DIR, "messy-i18n-styles.xlsx");
  if (existsSync(outPath) && statSync(outPath).size > 0) {
    console.log(`cached  messy-i18n-styles.xlsx`);
    return;
  }
  const rng = makeRng(2002);
  const rows: Array<EncodeRow> = [];
  const samples = [
    "Tokyo 東京タワー 🗼",
    "München & Zürich <CH>",
    "  leading & trailing  ",
    "Line1\nLine2",
    "Café ☕ 서울",
    "Plain ASCII Text",
  ];
  for (let i = 0; i < 20_000; i++) {
    rows.push({
      id: i + 1,
      title: samples[i % samples.length]!,
      category: `cat_${i & 31}`,
      amount: Math.round((rng() * 50_000 - 10_000) * 100) / 100,
      rate: Math.round(rng() * 10_000) / 10_000,
      flag: (i % 3) === 0,
      dt: new Date(Date.UTC(2020 + (i % 6), i % 12, 1 + (i % 28))),
      c8: `val_${i & 63}`,
      c9: i * 2,
      c10: i * 0.25,
      c11: (i & 7) === 0 ? null : `note_${i & 15}`,
      c12: "https://example.com/item",
      c13: i % 5 === 0 ? "A & B" : "Normal",
      c14: (i % 11) * 1.1,
      c15: i % 2 === 0,
    });
  }
  const buf = bytes(
    [
      {
        name: "Catalog",
        data: rows,
        freezePane: { row: 1, col: 1 },
        autoFilter: true,
        colWidths: [10, 28, 14, 14, 12],
      },
      {
        name: "Summary",
        data: [
          { metric: "rows", value: 20_000 },
          { metric: "status", value: "ok" },
        ],
      },
    ],
    { strings: "shared" },
  );
  await Bun.write(outPath, buf);
  console.log(`created messy-i18n-styles.xlsx (${(statSync(outPath).size / 1_048_576).toFixed(2)} MB)`);
}

async function ensureWide120(): Promise<void> {
  const outPath = path.join(DATASETS_DIR, "wide-120cols.xlsx");
  if (existsSync(outPath) && statSync(outPath).size > 0) {
    console.log(`cached  wide-120cols.xlsx`);
    return;
  }
  const headers = Array.from({ length: 120 }, (_, c) => `f_${c}`);
  const ws = createWriteStream(outPath);
  const writer = stream.createWriter((chunk) => {
    ws.write(chunk);
  });
  await writer.beginSheet("Wide", { header: headers });
  const row = new Array<number | string>(120);
  for (let r = 0; r < 10_000; r++) {
    for (let c = 0; c < 120; c++) {
      row[c] = c % 10 === 0 ? `s_${(r + c) & 31}` : ((r * 17 + c * 31) % 10_000) / 10;
    }
    await writer.writeRow(row);
  }
  await writer.close();
  await new Promise<void>((res) => ws.end(() => res()));
  console.log(`created wide-120cols.xlsx (${(statSync(outPath).size / 1_048_576).toFixed(2)} MB)`);
}

async function ensureNumericDense100k(): Promise<void> {
  const outPath = path.join(DATASETS_DIR, "numeric-dense-100k.xlsx");
  if (existsSync(outPath) && statSync(outPath).size > 0) {
    console.log(`cached  numeric-dense-100k.xlsx`);
    return;
  }
  const headers = Array.from({ length: 12 }, (_, c) => `c${c}`);
  const ws = createWriteStream(outPath);
  const writer = stream.createWriter((chunk) => {
    ws.write(chunk);
  });
  await writer.beginSheet("Sensors", { header: headers });
  const row = new Array<number>(12);
  for (let r = 0; r < 100_000; r++) {
    row[0] = r;
    row[1] = (r * 37) % 10_000;
    row[2] = Math.round(((r * 0.1234) % 500) * 1000) / 1000;
    row[3] = ((r * 13) % 200) - 100;
    row[4] = (r % 100) * 0.5;
    row[5] = r * 1.25;
    row[6] = (r * 7) % 997;
    row[7] = (r % 50) + 0.125;
    row[8] = r & 1023;
    row[9] = ((r * 29) % 1000) / 10;
    row[10] = (r % 360) * 1.5;
    row[11] = r * 0.01;
    await writer.writeRow(row);
  }
  await writer.close();
  await new Promise<void>((res) => ws.end(() => res()));
  console.log(`created numeric-dense-100k.xlsx (${(statSync(outPath).size / 1_048_576).toFixed(2)} MB)`);
}

async function ensureMultisheet10x50k(): Promise<void> {
  const outPath = path.join(DATASETS_DIR, "multisheet-10x50k.xlsx");
  if (existsSync(outPath) && statSync(outPath).size > 0) {
    console.log(`cached  multisheet-10x50k.xlsx`);
    return;
  }
  const headers = ["id", "a", "b", "c", "d", "e", "f", "g"];
  const ws = createWriteStream(outPath);
  const writer = stream.createWriter((chunk) => {
    ws.write(chunk);
  });
  const row = new Array<number | string>(8);
  for (let s = 0; s < 10; s++) {
    await writer.beginSheet(`Sheet${s + 1}`, { header: headers });
    for (let r = 0; r < 50_000; r++) {
      row[0] = r;
      row[1] = `k_${r & 63}`;
      row[2] = (r * 7) % 1000;
      row[3] = (r % 100) * 0.25;
      row[4] = s * 1000 + (r & 255);
      row[5] = r * 0.5;
      row[6] = (r * 3) % 500;
      row[7] = `v_${(r + s) & 15}`;
      await writer.writeRow(row);
    }
  }
  await writer.close();
  await new Promise<void>((res) => ws.end(() => res()));
  console.log(`created multisheet-10x50k.xlsx (${(statSync(outPath).size / 1_048_576).toFixed(2)} MB)`);
}

async function ensureMassive1m(): Promise<void> {
  const outPath = path.join(DATASETS_DIR, "massive-1m.xlsx");
  if (existsSync(outPath) && statSync(outPath).size > 0) {
    console.log(`cached  massive-1m.xlsx`);
    return;
  }
  const headers = Array.from({ length: 12 }, (_, c) => `col_${c}`);
  const ws = createWriteStream(outPath);
  const writer = stream.createWriter((chunk) => {
    ws.write(chunk);
  }, { forceZip64: true });
  await writer.beginSheet("BigData", { header: headers });
  const row = new Array<number | string>(12);
  for (let r = 0; r < 1_000_000; r++) {
    row[0] = r;
    row[1] = `cat_${r & 63}`;
    row[2] = (r * 17) % 10_000;
    row[3] = (r % 500) * 0.5;
    row[4] = r * 1.5;
    row[5] = (r & 255) - 128;
    row[6] = `tag_${r & 15}`;
    row[7] = (r * 31) % 997;
    row[8] = (r % 100) * 0.25;
    row[9] = r & 1023;
    row[10] = (r * 13) % 777;
    row[11] = r * 0.01;
    await writer.writeRow(row);
  }
  await writer.close();
  await new Promise<void>((res) => ws.end(() => res()));
  console.log(`created massive-1m.xlsx (${(statSync(outPath).size / 1_048_576).toFixed(2)} MB)`);
}

mkdirSync(DATASETS_DIR, { recursive: true });
const _typeCheck: EncodeSheetInput | undefined = undefined;
void _typeCheck;
await ensureSmallMixed();
await ensureMessyI18n();
await ensureWide120();
await ensureNumericDense100k();
await ensureMultisheet10x50k();
await ensureMassive1m();
