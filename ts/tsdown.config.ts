import { copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "tsdown";
import type { UserConfig } from "tsdown";

const syncCore = {
  sync: "src/sync.ts",
  parse: "src/parse/index.ts",
  bytes: "src/bytes.ts",
  stream: "src/stream.ts",
  workbook: "src/workbook.ts",
  formula: "src/formula/index.ts",
};

const compatEntries = {
  "compat/xlsx": "src/compat/xlsx.ts",
  "compat/exceljs": "src/compat/exceljs.ts",
};

const common = {
  target: "es2022",
  fixedExtension: true,
  clean: false,
} satisfies UserConfig;

export default defineConfig([
  {
    ...common,
    entry: {
      index: "src/index.ts",
      browser: "src/client/index.ts",
      "client-stream": "src/client/stream.ts",
      ...syncCore,
      ...compatEntries,
    },
    format: "esm",
    platform: "neutral",
    deps: { neverBundle: [/^node:/] },
    plugins: [
      {
        name: "stream-namespace",
        resolveId(id, importer) {
          if (id !== "./stream") {return;}
          if (importer?.endsWith("/src/client/index.ts")) {
            return { id: "./client-stream.mjs", external: true };
          }
          if (importer?.endsWith("/src/sync.ts")) {
            return { id: "./stream.mjs", external: true };
          }
        },
      },
    ],
    dts: true,
    clean: true,
    onSuccess() {
      if (existsSync("src/xml/scanner.wasm")) {
        copyFileSync("src/xml/scanner.wasm", "dist/scanner.wasm");
      }
    },
  },
  {
    ...common,
    entry: {
      index: "src/async-inline.ts",
      ...syncCore,
      ...compatEntries,
    },
    outDir: "dist/workerd",
    format: "esm",
    platform: "neutral",
    deps: { neverBundle: [/^node:/] },
    plugins: [
      {
        name: "workerd-wasm",
        resolveId(id, importer) {
          if (
            id === "./stream" &&
            (importer?.endsWith("/src/sync.ts") || importer?.endsWith("/src/async-inline.ts"))
          ) {
            return { id: "./stream.mjs", external: true };
          }
          if (id === "./wasm-scanner-module" && importer?.endsWith("/src/xml/wasm-simd.ts")) {
            return path.resolve("src/xml/wasm-scanner-module.workerd.ts");
          }
          if (id.endsWith("scanner.wasm")) {
            return { id: "../scanner.wasm", external: true };
          }
        },
      },
    ],
    dts: true,
  },
  {
    ...common,
    entry: {
      index: "src/index.ts",
      ...syncCore,
      ...compatEntries,
    },
    format: "cjs",
    platform: "node",
    dts: true,
    outputOptions: { exports: "named" },
  },
  {
    ...common,
    entry: { "client-worker": "src/client/worker.ts" },
    format: "esm",
    platform: "browser",
    dts: false,
    minify: true,
  },
  {
    ...common,
    entry: { "parallel-threads-worker": "src/parallel/threads-worker.ts" },
    format: "esm",
    platform: "node",
    dts: false,
    minify: true,
  },
  {
    ...common,
    entry: { cli: "src/cli.ts" },
    format: "esm",
    platform: "node",
    deps: { neverBundle: [/^node:/] },
    dts: false,
    outputOptions: { banner: "#!/usr/bin/env node" },
  },
]);
