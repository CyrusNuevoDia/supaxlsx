import { WASM_SIMD_BYTES } from "./wasm-simd-bytes";

let cachedModule: WebAssembly.Module | null = null;

export function getWasmScannerModule(): WebAssembly.Module {
  if (!cachedModule) {
    cachedModule = new WebAssembly.Module(WASM_SIMD_BYTES);
  }
  return cachedModule;
}
