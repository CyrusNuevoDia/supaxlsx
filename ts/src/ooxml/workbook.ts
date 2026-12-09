import { XLSXFormatError, XLSXSecurityError } from "../errors";
import type { DefinedNameInfo, SheetMeta, WorkbookInfo } from "../types";
import type { ZipReader } from "../zip/reader";
import { StreamingXMLScanner } from "../xml/scanner";

export interface WorkbookPackage {
  info: WorkbookInfo;
  stylesPath: string | null;
  sharedStringsPath: string | null;
}

export function normalizeTargetPath(baseDir: string, target: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    throw new XLSXFormatError(`Invalid percent-encoding in OPC relationship Target: ${target}`);
  }
  const clean = decoded.replaceAll("\\", "/");
  const rawPath = clean.startsWith("/") ? clean.slice(1) : baseDir ? `${baseDir}/${clean}` : clean;
  const parts = rawPath.split("/");
  const stack: Array<string> = [];
  for (const p of parts) {
    if (!p || p === ".") {continue;}
    if (p === "..") {
      if (stack.length === 0) {
        throw new XLSXSecurityError(`Path traversal forbidden in OPC target: ${target}`);
      }
      stack.pop();
    } else {
      stack.push(p);
    }
  }
  return stack.join("/");
}

function dirname(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? "" : p.slice(0, idx);
}

function basename(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx === -1 ? p : p.slice(idx + 1);
}

function resolveWorkbookPathFromRootRels(rootRelsBytes: Uint8Array | null): string {
  let workbookPath = "xl/workbook.xml";
  if (rootRelsBytes) {
    const scanner = new StreamingXMLScanner({
      onOpenTag(name, attrs) {
        if (name === "Relationship") {
          if (attrs.TargetMode?.toLowerCase() === "external") {return;}
          const type = attrs.Type ?? "";
          if (type.endsWith("/officeDocument") && attrs.Target) {
            workbookPath = normalizeTargetPath("", attrs.Target);
          }
        }
      },
    }, false);
    scanner.push(rootRelsBytes);
    scanner.finish();
  }
  return workbookPath;
}

function buildWorkbookPackage(
  zip: ZipReader,
  wbDir: string,
  wbBytes: Uint8Array,
  wbRelsBytes: Uint8Array | null,
): WorkbookPackage {
  const rels = new Map<string, { target: string; type: string }>();
  let stylesPath: string | null = null;
  let sharedStringsPath: string | null = null;

  if (wbRelsBytes) {
    const scanner = new StreamingXMLScanner({
      onOpenTag(name, attrs) {
        if (name === "Relationship" && attrs.Id && attrs.Target) {
          if (attrs.TargetMode?.toLowerCase() === "external") {return;}
          const target = normalizeTargetPath(wbDir, attrs.Target);
          const type = attrs.Type ?? "";
          rels.set(attrs.Id, { target, type });
          if (type.endsWith("/styles")) {
            stylesPath = target;
          } else if (type.endsWith("/sharedStrings")) {
            sharedStringsPath = target;
          }
        }
      },
    }, false);
    scanner.push(wbRelsBytes);
    scanner.finish();
  }

  if (!stylesPath && zip.getEntry("xl/styles.xml")) {
    stylesPath = "xl/styles.xml";
  }
  if (!sharedStringsPath && zip.getEntry("xl/sharedStrings.xml")) {
    sharedStringsPath = "xl/sharedStrings.xml";
  }

  let date1904 = false;
  const sheets: Array<SheetMeta> = [];
  const definedNames: Array<DefinedNameInfo> = [];
  let inDefinedName = false;
  let activeDefinedName: DefinedNameInfo | null = null;
  let activeDefinedFormula = "";
  const wbScanner = new StreamingXMLScanner({
    onOpenTag(name, attrs, selfClosing) {
      if (name === "workbookPr") {
        const v = attrs.date1904;
        if (v === "1" || v === "true") {date1904 = true;}
      } else if (name === "sheet") {
        const sheetName = attrs.name ?? `Sheet${sheets.length + 1}`;
        const sheetId = attrs.sheetId ? Number(attrs.sheetId) : sheets.length + 1;
        const rId = attrs.id ?? "";
        const stateRaw = attrs.state;
        const state: SheetMeta["state"] =
          stateRaw === "hidden" || stateRaw === "veryHidden" ? stateRaw : "visible";
        const rel = rId ? rels.get(rId) : undefined;
        const fallbackTarget = `xl/worksheets/sheet${sheets.length + 1}.xml`;
        sheets.push({
          name: sheetName,
          sheetId,
          rId,
          target: rel?.target ?? fallbackTarget,
          state,
        });
      } else if (name === "definedName" && attrs.name) {
        activeDefinedName = {
          name: attrs.name,
          formula: "",
        };
        if (attrs.localSheetId !== undefined) {
          activeDefinedName.localSheetId = Number(attrs.localSheetId);
        }
        activeDefinedFormula = "";
        if (!selfClosing) {
          inDefinedName = true;
        } else {
          definedNames.push(activeDefinedName);
          activeDefinedName = null;
        }
      }
    },
    onText(text) {
      if (inDefinedName) {
        activeDefinedFormula += text;
      }
    },
    onCloseTag(name) {
      if (name === "definedName" && inDefinedName) {
        inDefinedName = false;
        if (activeDefinedName) {
          activeDefinedName.formula = activeDefinedFormula.trim();
          definedNames.push(activeDefinedName);
          activeDefinedName = null;
        }
      }
    },
  }, false);
  wbScanner.push(wbBytes);
  wbScanner.finish();

  const info: WorkbookInfo = {
    date1904,
    sheets,
    sheetNames: sheets.map((s) => s.name),
  };
  if (definedNames.length > 0) {
    info.definedNames = definedNames;
  }
  return {
    info,
    stylesPath,
    sharedStringsPath,
  };
}

export function inspectWorkbook(zip: ZipReader): WorkbookPackage {
  const workbookPath = resolveWorkbookPathFromRootRels(zip.readEntry("_rels/.rels"));
  const wbBytes = zip.readEntry(workbookPath);
  if (!wbBytes) {
    throw new XLSXFormatError(`Missing workbook XML entry: ${workbookPath}`);
  }
  const wbDir = dirname(workbookPath);
  const wbRelsPath = wbDir
    ? `${wbDir}/_rels/${basename(workbookPath)}.rels`
    : `_rels/${basename(workbookPath)}.rels`;
  const wbRelsBytes = zip.readEntry(wbRelsPath);
  return buildWorkbookPackage(zip, wbDir, wbBytes, wbRelsBytes);
}

export async function inspectWorkbookAsync(zip: ZipReader): Promise<WorkbookPackage> {
  const workbookPath = resolveWorkbookPathFromRootRels(await zip.readEntryAsync("_rels/.rels"));
  const wbBytes = await zip.readEntryAsync(workbookPath);
  if (!wbBytes) {
    throw new XLSXFormatError(`Missing workbook XML entry: ${workbookPath}`);
  }
  const wbDir = dirname(workbookPath);
  const wbRelsPath = wbDir
    ? `${wbDir}/_rels/${basename(workbookPath)}.rels`
    : `_rels/${basename(workbookPath)}.rels`;
  const wbRelsBytes = await zip.readEntryAsync(wbRelsPath);
  return buildWorkbookPackage(zip, wbDir, wbBytes, wbRelsBytes);
}

export function resolveSheetMeta(info: WorkbookInfo, selector?: number | string): SheetMeta {
  if (info.sheets.length === 0) {
    throw new XLSXFormatError("Workbook contains no worksheets");
  }
  if (selector === undefined) {
    return info.sheets[0]!;
  }
  if (typeof selector === "number") {
    const idx = selector < 0 ? info.sheets.length + selector : selector;
    const sheet = info.sheets[idx];
    if (!sheet) {
      throw new RangeError(`Sheet index out of range: ${selector}`);
    }
    return sheet;
  }
  const found = info.sheets.find((s) => s.name === selector);
  if (!found) {
    throw new RangeError(`Sheet not found: "${selector}"`);
  }
  return found;
}
