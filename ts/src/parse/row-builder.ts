import type { CellValue, XLSXObjectRow } from "../types";

export type RowObjectBuilder = (cells: Array<CellValue>) => XLSXObjectRow;

const FORBIDDEN_LITERAL_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BUILDER_CACHE = new Map<string, RowObjectBuilder>();
const MAX_CACHE = 64;

/**
 * Compile a fast monomorphic object-literal builder for a fixed header list.
 * Falls back safely to Object.defineProperty when headers contain __proto__/constructor/prototype
 * or when CSP blocks `new Function`.
 */
export function createRowBuilder(headers: ReadonlyArray<string>): RowObjectBuilder {
  const cacheKey = headers.join("\0");
  const cached = BUILDER_CACHE.get(cacheKey);
  if (cached) {return cached;}

  let hasForbidden = false;
  for (let i = 0; i < headers.length; i++) {
    if (FORBIDDEN_LITERAL_KEYS.has(headers[i]!)) {
      hasForbidden = true;
      break;
    }
  }

  let builder: RowObjectBuilder;
  if (!hasForbidden && headers.length <= 256) {
    try {
      const props = headers.map((h, i) => `${JSON.stringify(h)}:c[${i}]??null`).join(",");
      builder = new Function("c", `return {${props}};`) as RowObjectBuilder;
    } catch {
      builder = createFallbackRowBuilder(headers);
    }
  } else {
    builder = createFallbackRowBuilder(headers);
  }

  if (BUILDER_CACHE.size >= MAX_CACHE) {
    const firstKey = BUILDER_CACHE.keys().next().value;
    if (firstKey !== undefined) {BUILDER_CACHE.delete(firstKey);}
  }
  BUILDER_CACHE.set(cacheKey, builder);
  return builder;
}

function createFallbackRowBuilder(headers: ReadonlyArray<string>): RowObjectBuilder {
  const keys = Array.from(headers);
  return (cells: Array<CellValue>): XLSXObjectRow => {
    const obj: Record<string, CellValue> = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const v = i < cells.length ? cells[i]! : null;
      if (FORBIDDEN_LITERAL_KEYS.has(k)) {
        Object.defineProperty(obj, k, {
          value: v,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        obj[k] = v;
      }
    }
    return obj;
  };
}
