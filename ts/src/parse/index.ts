import { createFormulaEngine } from "../formula/engine";
import { parseSharedStringsSync } from "../ooxml/shared-strings";
import { readSheetAsync, readSheetSync } from "../ooxml/sheet-reader";
import { parseStyles } from "../ooxml/styles";
import { inspectWorkbook, resolveSheetMeta } from "../ooxml/workbook";
import { DEFAULT_SECURITY_LIMITS } from '../types';
import type { CellValue, ParseOptions, SheetData, Workbook, WorkbookInfo, WorkbookParseOptions, XLSXColumnarResult, XLSXInput, XLSXObjectRow, XLSXRow } from '../types';
import { ZipReader } from "../zip/reader";
import { ColumnarCollector, createColumnProjection } from './analytics';
import type { ColumnProjection } from './analytics';
import { createRowBuilder } from './row-builder';
import type { RowObjectBuilder } from './row-builder';

function toUint8Array(input: XLSXInput): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

export function toHeaderNames(cells: ReadonlyArray<CellValue>, len: number): Array<string> {
  const names = new Array<string>(len);
  const seen = new Map<string, number>();
  for (let i = 0; i < len; i++) {
    const raw = cells[i];
    const resolved =
      raw !== null && raw !== undefined && typeof raw === "object" && !(raw instanceof Date) && "value" in raw
        ? raw.value
        : raw;
    const base =
      resolved === null || resolved === undefined || resolved === ""
        ? `col_${i}`
        : resolved instanceof Date
          ? resolved.toISOString()
          : String(resolved);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    names[i] = count === 0 ? base : `${base}_${count}`;
  }
  return names;
}

export function inspect(input: XLSXInput, options?: { limits?: ParseOptions["limits"] }): WorkbookInfo {
  const zip = new ZipReader(toUint8Array(input), options?.limits);
  return inspectWorkbook(zip).info;
}

interface ParsedSheetResult {
  rows: Array<XLSXObjectRow | XLSXRow> | XLSXColumnarResult;
  metadata?: SheetData["metadata"];
}

function parseSingleSheetWithContext(
  zip: ZipReader,
  target: string,
  sharedStrings: ReadonlyArray<string>,
  styles: ReturnType<typeof parseStyles>,
  date1904: boolean,
  options?: ParseOptions,
): ParsedSheetResult {
  const headerOpt = options?.header ?? true;
  const layout = options?.layout ?? "rows";
  const skip = Math.max(0, options?.skip ?? 0);
  const limit = options?.limit;
  const datesMode = options?.dates ?? "date";
  const includeFormulas = options?.formulas ?? false;
  const includeMetadata = options?.includeMetadata ?? false;
  const useWASM = options?.useWASM ?? "auto";
  const columnsOpt = options?.columns;

  let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
  let projection: ColumnProjection | null =
    headers && columnsOpt ? createColumnProjection(headers, columnsOpt) : null;

  let keepMask: Uint8Array | null = projection ? projection.keepMask : null;
  let numericKeepSet: Set<number> | null = null;
  if (headerOpt === false && columnsOpt) {
    numericKeepSet = new Set<number>();
    for (const c of columnsOpt) {
      if (typeof c === "number" && c >= 0) {numericKeepSet.add(c);}
    }
  }

  let rowBuilder: RowObjectBuilder | null = null;
  if (headerOpt !== false && headers) {
    rowBuilder = createRowBuilder(projection ? projection.names : headers);
  }

  const outRows: Array<XLSXObjectRow | XLSXRow> = [];
  const collector =
    layout === "columns" ? new ColumnarCollector(headerOpt !== false) : null;
  if (collector && headers && headerOpt !== false) {
    collector.initHeaders(headers, projection);
  }

  let needHeaderFromFirstRow = headerOpt === true;
  let skipped = 0;
  let emitted = 0;

  let ctxKeepMask: Uint8Array | null = keepMask;
  if (!ctxKeepMask && numericKeepSet && columnsOpt) {
    let maxIdx = -1;
    for (const idx of numericKeepSet) {
      if (idx > maxIdx) {maxIdx = idx;}
    }
    ctxKeepMask = new Uint8Array(Math.max(0, maxIdx + 1));
    for (const idx of numericKeepSet) {
      ctxKeepMask[idx] = 1;
    }
    if (collector && headerOpt === false) {
      const src = new Int32Array(columnsOpt.length);
      const names = new Array<string>(columnsOpt.length);
      for (let i = 0; i < columnsOpt.length; i++) {
        const c = columnsOpt[i]!;
        const idx = typeof c === "number" && c >= 0 ? c : -1;
        src[i] = idx;
        names[i] = `col_${i}`;
      }
      collector.initHeaders(names, {
        names,
        sourceIndices: src,
        keepMask: ctxKeepMask,
        maxSourceIndex: maxIdx,
      });
    }
  }

  const sheetCtx = {
    zip,
    target,
    sharedStrings,
    styles,
    date1904,
    datesMode,
    includeFormulas,
    includeMetadata,
    useWASM,
    keepMask: ctxKeepMask,
    awaitingHeader: needHeaderFromFirstRow,
    shouldKeepCol: (colIdx: number) => {
      if (needHeaderFromFirstRow) {return true;}
      if (keepMask) {return colIdx < keepMask.length && keepMask[colIdx] === 1;}
      if (numericKeepSet) {return numericKeepSet.has(colIdx);}
      return true;
    },
    onWasmBatch:
      collector !== null
        ? (wasm: Parameters<ColumnarCollector["pushWasmBatch"]>[0], numRows: number) => {
            const limLeft = limit !== undefined ? Math.max(0, limit - emitted) : Infinity;
            const res = collector.pushWasmBatch(
              wasm,
              numRows,
              sharedStrings,
              date1904,
              datesMode,
              Math.max(0, skip - skipped),
              limLeft,
            );
            skipped += res.skipped;
            emitted += res.emitted;
            return !res.stopped;
          }
        : undefined,
    onRow: (rowCells: Array<CellValue>, rowLen: number) => {
      if (needHeaderFromFirstRow) {
        needHeaderFromFirstRow = false;
        sheetCtx.awaitingHeader = false;
        headers = toHeaderNames(rowCells, rowLen);
        if (columnsOpt) {
          projection = createColumnProjection(headers, columnsOpt);
          keepMask = projection.keepMask;
          sheetCtx.keepMask = keepMask;
        }
        if (collector) {
          collector.initHeaders(headers, projection);
        } else {
          rowBuilder = createRowBuilder(projection ? projection.names : headers);
        }
        if (limit === 0) {return false;}
        return;
      }

      if (skipped < skip) {
        skipped++;
        return;
      }
      if (limit !== undefined && emitted >= limit) {
        return false;
      }

      if (collector) {
        collector.pushRow(rowCells, rowLen);
      } else if (rowBuilder) {
        if (projection) {
          const src = projection.sourceIndices;
          const projected = new Array<CellValue>(src.length);
          for (let i = 0; i < src.length; i++) {
            const idx = src[i]!;
            projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
          }
          outRows.push(rowBuilder(projected));
        } else {
          outRows.push(rowBuilder(rowCells));
        }
      } else if (numericKeepSet && columnsOpt) {
        const projected = new Array<CellValue>(columnsOpt.length);
        for (let i = 0; i < columnsOpt.length; i++) {
          const c = columnsOpt[i]!;
          const idx = typeof c === "number" ? c : -1;
          projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
        }
        outRows.push(projected);
      } else {
        const rowCopy = new Array<CellValue>(rowLen);
        for (let i = 0; i < rowLen; i++) {rowCopy[i] = rowCells[i] ?? null;}
        outRows.push(rowCopy);
      }

      emitted++;
      if (limit !== undefined && emitted >= limit) {
        return false;
      }
    },
  };

  const metadata = readSheetSync(sheetCtx);

  if (collector) {
    if (needHeaderFromFirstRow && headerOpt === true) {
      collector.initHeaders([], null);
    }
    return {
      rows: collector.finish() as XLSXColumnarResult,
      metadata: includeMetadata ? metadata : undefined,
    };
  }
  return {
    rows: outRows,
    metadata: includeMetadata ? metadata : undefined,
  };
}

function formatEvaluatedSheetRows(
  rawRows: ReadonlyArray<ReadonlyArray<CellValue>>,
  options?: ParseOptions,
  metadata?: SheetData["metadata"],
): ParsedSheetResult {
  const headerOpt = options?.header ?? true;
  const layout = options?.layout ?? "rows";
  const skip = Math.max(0, options?.skip ?? 0);
  const limit = options?.limit;
  const includeMetadata = options?.includeMetadata ?? false;
  const columnsOpt = options?.columns;

  let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
  let projection: ColumnProjection | null =
    headers && columnsOpt ? createColumnProjection(headers, columnsOpt) : null;
  let numericKeepSet: Set<number> | null = null;
  if (headerOpt === false && columnsOpt) {
    numericKeepSet = new Set<number>();
    for (const c of columnsOpt) {
      if (typeof c === "number" && c >= 0) {numericKeepSet.add(c);}
    }
  }

  let rowBuilder: RowObjectBuilder | null =
    headerOpt !== false && headers
      ? createRowBuilder(projection ? projection.names : headers)
      : null;

  const outRows: Array<XLSXObjectRow | XLSXRow> = [];
  const collector = layout === "columns" ? new ColumnarCollector(headerOpt !== false) : null;
  if (collector && headers && headerOpt !== false) {
    collector.initHeaders(headers, projection);
  }

  let needHeaderFromFirstRow = headerOpt === true;
  let skipped = 0;
  let emitted = 0;

  for (let r = 0; r < rawRows.length; r++) {
    const rowCells = rawRows[r]!;
    let rowLen = 0;
    for (let c = rowCells.length - 1; c >= 0; c--) {
      if (rowCells[c] !== null && rowCells[c] !== undefined) {
        rowLen = c + 1;
        break;
      }
    }
    if (rowLen === 0) {continue;}

    if (needHeaderFromFirstRow) {
      needHeaderFromFirstRow = false;
      headers = toHeaderNames(rowCells, rowLen);
      if (columnsOpt) {
        projection = createColumnProjection(headers, columnsOpt);
      }
      if (collector) {
        collector.initHeaders(headers, projection);
      } else {
        rowBuilder = createRowBuilder(projection ? projection.names : headers);
      }
      if (limit === 0) {break;}
      continue;
    }

    if (skipped < skip) {
      skipped++;
      continue;
    }
    if (limit !== undefined && emitted >= limit) {break;}

    if (collector) {
      if (numericKeepSet && columnsOpt) {
        const projected: Array<CellValue> = [];
        for (const c of columnsOpt) {
          const idx = typeof c === "number" ? c : -1;
          projected.push(idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null);
        }
        collector.pushRow(projected, projected.length);
      } else {
        collector.pushRow(rowCells, rowLen);
      }
    } else if (rowBuilder) {
      if (projection) {
        const src = projection.sourceIndices;
        const projected = new Array<CellValue>(src.length);
        for (let i = 0; i < src.length; i++) {
          const idx = src[i]!;
          projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
        }
        outRows.push(rowBuilder(projected));
      } else {
        outRows.push(rowBuilder(rowCells as Array<CellValue>));
      }
    } else if (numericKeepSet && columnsOpt) {
      const projected = new Array<CellValue>(columnsOpt.length);
      for (let i = 0; i < columnsOpt.length; i++) {
        const c = columnsOpt[i]!;
        const idx = typeof c === "number" ? c : -1;
        projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
      }
      outRows.push(projected);
    } else {
      const rowCopy = new Array<CellValue>(rowLen);
      for (let i = 0; i < rowLen; i++) {rowCopy[i] = rowCells[i] ?? null;}
      outRows.push(rowCopy);
    }

    emitted++;
    if (limit !== undefined && emitted >= limit) {break;}
  }

  if (collector) {
    if (needHeaderFromFirstRow && headerOpt === true) {
      collector.initHeaders([], null);
    }
    return {
      rows: collector.finish() as XLSXColumnarResult,
      metadata: includeMetadata ? metadata : undefined,
    };
  }
  return {
    rows: outRows,
    metadata: includeMetadata ? metadata : undefined,
  };
}

export function parse(
  input: XLSXInput,
  options: ParseOptions & { layout: "columns" },
): XLSXColumnarResult;
export function parse(
  input: XLSXInput,
  options: ParseOptions & { header: false },
): Array<XLSXRow>;
export function parse<T = XLSXObjectRow>(
  input: XLSXInput,
  options?: ParseOptions,
): Array<T>;
export function parse(
  input: XLSXInput,
  options?: ParseOptions,
): Array<XLSXObjectRow | XLSXRow> | XLSXColumnarResult {
  const raw = toUint8Array(input);
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
  const zip = new ZipReader(raw, limits);
  const pkg = inspectWorkbook(zip);
  const sheetMeta = resolveSheetMeta(pkg.info, options?.sheet);

  if (options?.evaluate) {
    const engine = createFormulaEngine(raw, {
      dates: options.dates ?? "date",
      formulas: options.formulas,
    });
    const sheetIdx = pkg.info.sheets.indexOf(sheetMeta);
    const rawRows = engine.getSheetValues(sheetIdx, options.formulas ?? false);
    return formatEvaluatedSheetRows(rawRows, options).rows;
  }

  const styles = parseStyles(zip, pkg.stylesPath);
  const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings);

  return parseSingleSheetWithContext(
    zip,
    sheetMeta.target,
    sharedStrings,
    styles,
    pkg.info.date1904,
    options,
  ).rows;
}

/** Streaming-inflate async single-sheet parser avoiding full-sheet uncompressed XML buffers in RAM. */
export async function parseAsync(
  input: XLSXInput,
  options?: ParseOptions,
): Promise<Array<XLSXObjectRow | XLSXRow> | XLSXColumnarResult> {
  const raw = toUint8Array(input);
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
  const zip = new ZipReader(raw, limits);
  const pkg = inspectWorkbook(zip);
  const sheetMeta = resolveSheetMeta(pkg.info, options?.sheet);

  if (options?.evaluate) {
    return parse(raw, options as ParseOptions & { header: false });
  }

  const styles = parseStyles(zip, pkg.stylesPath);
  const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings);

  const headerOpt = options?.header ?? true;
  const layout = options?.layout ?? "rows";
  const skip = Math.max(0, options?.skip ?? 0);
  const limit = options?.limit;
  const datesMode = options?.dates ?? "date";
  const includeFormulas = options?.formulas ?? false;
  const includeMetadata = options?.includeMetadata ?? false;
  const useWASM = options?.useWASM ?? "auto";
  const columnsOpt = options?.columns;

  let headers: Array<string> | null = Array.isArray(headerOpt) ? Array.from(headerOpt) : null;
  let projection: ColumnProjection | null =
    headers && columnsOpt ? createColumnProjection(headers, columnsOpt) : null;
  let keepMask: Uint8Array | null = projection ? projection.keepMask : null;
  let numericKeepSet: Set<number> | null = null;
  if (headerOpt === false && columnsOpt) {
    numericKeepSet = new Set<number>();
    for (const c of columnsOpt) {
      if (typeof c === "number" && c >= 0) {numericKeepSet.add(c);}
    }
  }

  let rowBuilder: RowObjectBuilder | null =
    headerOpt !== false && headers
      ? createRowBuilder(projection ? projection.names : headers)
      : null;

  const outRows: Array<XLSXObjectRow | XLSXRow> = [];
  const collector = layout === "columns" ? new ColumnarCollector(headerOpt !== false) : null;
  if (collector && headers && headerOpt !== false) {
    collector.initHeaders(headers, projection);
  }

  let needHeaderFromFirstRow = headerOpt === true;
  let skipped = 0;
  let emitted = 0;

  let ctxKeepMask: Uint8Array | null = keepMask;
  if (!ctxKeepMask && numericKeepSet && columnsOpt) {
    let maxIdx = -1;
    for (const idx of numericKeepSet) {
      if (idx > maxIdx) {maxIdx = idx;}
    }
    ctxKeepMask = new Uint8Array(Math.max(0, maxIdx + 1));
    for (const idx of numericKeepSet) {ctxKeepMask[idx] = 1;}
    if (collector && headerOpt === false) {
      const src = new Int32Array(columnsOpt.length);
      const names = new Array<string>(columnsOpt.length);
      for (let i = 0; i < columnsOpt.length; i++) {
        const c = columnsOpt[i]!;
        const idx = typeof c === "number" && c >= 0 ? c : -1;
        src[i] = idx;
        names[i] = `col_${i}`;
      }
      collector.initHeaders(names, {
        names,
        sourceIndices: src,
        keepMask: ctxKeepMask,
        maxSourceIndex: maxIdx,
      });
    }
  }

  const sheetCtx = {
    zip,
    target: sheetMeta.target,
    sharedStrings,
    styles,
    date1904: pkg.info.date1904,
    datesMode,
    includeFormulas,
    includeMetadata,
    useWASM,
    keepMask: ctxKeepMask,
    awaitingHeader: needHeaderFromFirstRow,
    shouldKeepCol: (colIdx: number) => {
      if (needHeaderFromFirstRow) {return true;}
      if (keepMask) {return colIdx < keepMask.length && keepMask[colIdx] === 1;}
      if (numericKeepSet) {return numericKeepSet.has(colIdx);}
      return true;
    },
    onWasmBatch:
      collector !== null
        ? (wasm: Parameters<ColumnarCollector["pushWasmBatch"]>[0], numRows: number) => {
            const limLeft = limit !== undefined ? Math.max(0, limit - emitted) : Infinity;
            const res = collector.pushWasmBatch(
              wasm,
              numRows,
              sharedStrings,
              pkg.info.date1904,
              datesMode,
              Math.max(0, skip - skipped),
              limLeft,
            );
            skipped += res.skipped;
            emitted += res.emitted;
            return !res.stopped;
          }
        : undefined,
    onRow: (rowCells: Array<CellValue>, rowLen: number) => {
      if (needHeaderFromFirstRow) {
        needHeaderFromFirstRow = false;
        sheetCtx.awaitingHeader = false;
        headers = toHeaderNames(rowCells, rowLen);
        if (columnsOpt) {
          projection = createColumnProjection(headers, columnsOpt);
          keepMask = projection.keepMask;
          sheetCtx.keepMask = keepMask;
        }
        if (collector) {
          collector.initHeaders(headers, projection);
        } else {
          rowBuilder = createRowBuilder(projection ? projection.names : headers);
        }
        if (limit === 0) {return false;}
        return;
      }
      if (skipped < skip) {
        skipped++;
        return;
      }
      if (limit !== undefined && emitted >= limit) {return false;}

      if (collector) {
        collector.pushRow(rowCells, rowLen);
      } else if (rowBuilder) {
        if (projection) {
          const src = projection.sourceIndices;
          const projected = new Array<CellValue>(src.length);
          for (let i = 0; i < src.length; i++) {
            const idx = src[i]!;
            projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
          }
          outRows.push(rowBuilder(projected));
        } else {
          outRows.push(rowBuilder(rowCells));
        }
      } else if (numericKeepSet && columnsOpt) {
        const projected = new Array<CellValue>(columnsOpt.length);
        for (let i = 0; i < columnsOpt.length; i++) {
          const c = columnsOpt[i]!;
          const idx = typeof c === "number" ? c : -1;
          projected[i] = idx >= 0 && idx < rowLen ? (rowCells[idx] ?? null) : null;
        }
        outRows.push(projected);
      } else {
        const rowCopy = new Array<CellValue>(rowLen);
        for (let i = 0; i < rowLen; i++) {rowCopy[i] = rowCells[i] ?? null;}
        outRows.push(rowCopy);
      }
      emitted++;
      if (limit !== undefined && emitted >= limit) {return false;}
    },
  };

  await readSheetAsync(sheetCtx);

  if (collector) {
    if (needHeaderFromFirstRow && headerOpt === true) {
      collector.initHeaders([], null);
    }
    return collector.finish() as XLSXColumnarResult;
  }
  return outRows;
}

export function parseWorkbook<T = XLSXObjectRow>(
  input: XLSXInput,
  options?: WorkbookParseOptions,
): Workbook<T> {
  const raw = toUint8Array(input);
  const limits = { ...DEFAULT_SECURITY_LIMITS, ...options?.limits };
  const zip = new ZipReader(raw, limits);
  const pkg = inspectWorkbook(zip);

  const selectedIndices = options?.sheets
    ? options.sheets.map((sel) => {
        const m = resolveSheetMeta(pkg.info, sel);
        return pkg.info.sheets.indexOf(m);
      })
    : pkg.info.sheets.map((_, idx) => idx);

  if (options?.evaluate) {
    const engine = createFormulaEngine(raw, {
      dates: options.dates ?? "date",
      formulas: options.formulas,
    });
    const includeMetadata = options.includeMetadata ?? false;
    const styles = includeMetadata ? parseStyles(zip, pkg.stylesPath) : null;
    const sharedStrings = includeMetadata
      ? parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings)
      : null;

    const sheets: Array<SheetData<T>> = [];
    for (const idx of selectedIndices) {
      const meta = pkg.info.sheets[idx]!;
      let metadata: SheetData["metadata"] | undefined;
      if (includeMetadata && styles && sharedStrings) {
        metadata = readSheetSync({
          zip,
          target: meta.target,
          sharedStrings,
          styles,
          date1904: pkg.info.date1904,
          datesMode: "serial",
          includeFormulas: false,
          includeMetadata: true,
          useWASM: options.useWASM ?? "auto",
          shouldKeepCol: () => false,
          onRow: () => {},
        });
      }
      const rawRows = engine.getSheetValues(idx, options.formulas ?? false);
      const parsed = formatEvaluatedSheetRows(rawRows, options, metadata);
      const entry: SheetData<T> = {
        name: meta.name,
        index: idx,
        state: meta.state,
        rows: parsed.rows as Array<T> | XLSXColumnarResult,
      };
      if (parsed.metadata) {entry.metadata = parsed.metadata;}
      sheets.push(entry);
    }
    return {
      date1904: pkg.info.date1904,
      sheets,
    };
  }

  const styles = parseStyles(zip, pkg.stylesPath);
  const sharedStrings = parseSharedStringsSync(zip, pkg.sharedStringsPath, limits.maxSharedStrings);

  const sheets: Array<SheetData<T>> = [];
  for (const idx of selectedIndices) {
    const meta = pkg.info.sheets[idx]!;
    const parsed = parseSingleSheetWithContext(
      zip,
      meta.target,
      sharedStrings,
      styles,
      pkg.info.date1904,
      options,
    );
    const entry: SheetData<T> = {
      name: meta.name,
      index: idx,
      state: meta.state,
      rows: parsed.rows as Array<T> | XLSXColumnarResult,
    };
    if (parsed.metadata) {entry.metadata = parsed.metadata;}
    sheets.push(entry);
  }

  return {
    date1904: pkg.info.date1904,
    sheets,
  };
}
