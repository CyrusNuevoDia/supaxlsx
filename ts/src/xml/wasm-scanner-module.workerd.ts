import scannerModule from "./scanner.wasm";

export function getWasmScannerModule(): WebAssembly.Module {
  return scannerModule;
}
