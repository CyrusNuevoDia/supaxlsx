import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { XLSXFormatError } from "./errors";
import { createFormulaEngine, parse, workbook } from "./sync";
import type { EncodeCell } from "./types";
import { StreamingXMLScanner } from "./xml/scanner";
import { ZipReader } from "./zip/reader";

function stdout(msg: string): void {
  process.stdout.write(`${msg}\n`);
}

function stderr(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

function formatCellText(val: unknown): string {
  if (val === null || val === undefined) {return "";}
  if (val instanceof Date) {return val.toISOString();}
  if (typeof val === "object" && "value" in val) {
    return formatCellText(val.value);
  }
  return String(val);
}

function escapeCsvCell(val: unknown): string {
  const s = formatCellText(val);
  if (s === "") {return "";}
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function coerceCsvValue(raw: string, wasQuoted: boolean): string | number | boolean | null {
  if (!wasQuoted && raw === "") {return null;}
  if (!wasQuoted) {
    if (raw === "true") {return true;}
    if (raw === "false") {return false;}
    const num = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(num)) {return num;}
  }
  return raw;
}

function parseCsvRows(text: string): Array<Array<string | number | boolean | null>> {
  const rows: Array<Array<string | number | boolean | null>> = [];
  let row: Array<string | number | boolean | null> = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  let quoted = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      quoted = true;
      i++;
      continue;
    }
    if (ch === ",") {
      row.push(coerceCsvValue(field, quoted));
      field = "";
      quoted = false;
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && i + 1 < text.length && text[i + 1] === "\n") {i++;}
      row.push(coerceCsvValue(field, quoted));
      rows.push(row);
      row = [];
      field = "";
      quoted = false;
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(coerceCsvValue(field, quoted));
    rows.push(row);
  }
  return rows;
}

function parseSheetSelector(raw: string | undefined): number | string | undefined {
  if (raw === undefined) {return undefined;}
  if (/^-?\d+$/.test(raw)) {return Number(raw);}
  return raw;
}

interface ValidateResult {
  valid: boolean;
  sheets: Array<string>;
  entries: number;
  error?: string;
}

function asEncodeRows(rows: unknown): Array<Array<EncodeCell>> {
  return Array.isArray(rows) ? (rows as Array<Array<EncodeCell>>) : [];
}

function assertWellFormedXML(entryName: string, xmlBytes: Uint8Array): void {
  const tagStack: Array<string> = [];
  let sawRoot = false;
  const scanner = new StreamingXMLScanner({
    onOpenTag(name, _attrs, selfClosing) {
      sawRoot = true;
      if (!selfClosing) {
        tagStack.push(name);
      }
    },
    onCloseTag(name) {
      const expected = tagStack.pop();
      if (expected !== name) {
        throw new XLSXFormatError(
          `Malformed XML in ${entryName}: expected </${expected ?? "EOF"}>, got </${name}>`,
        );
      }
    },
  }, false);
  scanner.push(xmlBytes);
  scanner.finish();
  if (!sawRoot || tagStack.length > 0) {
    throw new XLSXFormatError(`Malformed or unclosed XML in ${entryName}`);
  }
}

function validateXlsxBytes(buf: Uint8Array): ValidateResult {
  try {
    const zip = new ZipReader(buf);
    const info = workbook.inspect(buf);
    const wb = workbook.parse(buf, { header: false });
    if (wb.sheets.length === 0) {
      return { valid: false, sheets: [], entries: zip.entries.size, error: "Workbook contains no worksheets" };
    }
    for (const [name] of zip.entries) {
      const entryBytes = zip.readEntry(name);
      if (entryBytes && (name.endsWith(".xml") || name.endsWith(".rels"))) {
        assertWellFormedXML(name, entryBytes);
      }
    }
    return { valid: true, sheets: info.sheetNames, entries: zip.entries.size };
  } catch (error) {
    return {
      valid: false,
      sheets: [],
      entries: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function printHelp(): void {
  stdout("Usage: supaxlsx <inspect|convert|eval|validate> [options]");
}

function cmdInspect(args: Array<string>): number {
  const file = args.find((a) => !a.startsWith("-"));
  if (!file) {
    stderr("inspect requires <file>");
    return 1;
  }
  const asJson = args.includes("--json");
  const buf = new Uint8Array(readFileSync(file));
  const info = workbook.inspect(buf);
  if (asJson) {
    stdout(JSON.stringify(info, null, 2));
  } else {
    stdout(`Sheets (${info.sheets.length}): ${info.sheetNames.join(", ")} (date1904=${info.date1904})`);
  }
  return 0;
}

function cmdConvert(args: Array<string>): number {
  const pos: Array<string> = [];
  let sheetArg: string | undefined;
  let evalFlag = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--eval") {evalFlag = true;}
    else if (a === "--sheet" && i + 1 < args.length) {sheetArg = args[++i];}
    else if (a.startsWith("--sheet=")) {sheetArg = a.slice(8);}
    else if (!a.startsWith("-")) {pos.push(a);}
  }
  if (pos.length < 2) {
    stderr("convert requires <input> <output>");
    return 1;
  }
  const inputPath = pos[0]!;
  const outputPath = pos[1]!;
  const inExt = path.extname(inputPath).toLowerCase();
  const outExt = path.extname(outputPath).toLowerCase();

  if (inExt === ".xlsx") {
    const raw = new Uint8Array(readFileSync(inputPath));
    const sel = parseSheetSelector(sheetArg);
    if (outExt === ".csv") {
      const rows = parse(raw, { sheet: sel, header: false, evaluate: evalFlag, dates: "iso" }) as Array<Array<unknown>>;
      writeFileSync(outputPath, `${rows.map((r) => r.map(escapeCsvCell).join(",")).join("\n")}\n`, "utf8");
      return 0;
    }
    if (outExt === ".json" || outExt === ".jsonl") {
      const rows = parse(raw, { sheet: sel, header: true, evaluate: evalFlag, dates: "iso" });
      if (outExt === ".jsonl") {
        writeFileSync(outputPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
      } else {
        writeFileSync(outputPath, `${JSON.stringify(rows, null, 2)}\n`, "utf8");
      }
      return 0;
    }
    if (outExt === ".xlsx") {
      if (evalFlag) {
        writeFileSync(outputPath, createFormulaEngine(raw).toBytes());
      } else {
        const wb = workbook.parse(raw, { header: false, formulas: true });
        writeFileSync(
          outputPath,
          workbook.bytes(
            wb.sheets.map((s) => ({
              name: s.name,
              header: false,
              data: asEncodeRows(s.rows),
            })),
            { date1904: wb.date1904 },
          ),
        );
      }
      return 0;
    }
  } else if (outExt === ".xlsx") {
    const text = readFileSync(inputPath, "utf8");
    const sheetName = sheetArg ?? "Sheet1";
    if (inExt === ".csv") {
      const aoa = parseCsvRows(text);
      writeFileSync(outputPath, workbook.bytes([{ name: sheetName, header: false, data: aoa }], { evaluate: evalFlag }));
      return 0;
    }
    if (inExt === ".json") {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error("JSON input must be an array of rows or objects");
      }
      const isAoa = Array.isArray(parsed[0]);
      writeFileSync(
        outputPath,
        workbook.bytes([{ name: sheetName, header: !isAoa, data: parsed as Array<Record<string, never>> }], { evaluate: evalFlag }),
      );
      return 0;
    }
    if (inExt === ".jsonl") {
      const objs = text
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, never>);
      writeFileSync(outputPath, workbook.bytes([{ name: sheetName, header: true, data: objs }], { evaluate: evalFlag }));
      return 0;
    }
  }

  stderr(`Unsupported conversion: ${inExt} -> ${outExt}`);
  return 1;
}

function cmdEval(args: Array<string>): number {
  let inputPath: string | undefined;
  let outPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if ((a === "-o" || a === "--output") && i + 1 < args.length) {
      outPath = args[++i];
    } else if (!a.startsWith("-") && !inputPath) {
      inputPath = a;
    }
  }
  if (!inputPath) {
    stderr("eval requires <input.xlsx>");
    return 1;
  }
  const raw = new Uint8Array(readFileSync(inputPath));
  const engine = createFormulaEngine(raw);
  const outBytes = engine.toBytes();
  writeFileSync(outPath ?? inputPath, outBytes);
  stdout(`Evaluated ${engine.sheetNames.length} sheet(s) -> ${outPath ?? inputPath}`);
  return 0;
}

function cmdValidate(args: Array<string>): number {
  const file = args.find((a) => !a.startsWith("-"));
  if (!file) {
    stderr("validate requires <file>");
    return 1;
  }
  const asJson = args.includes("--json");
  const raw = new Uint8Array(readFileSync(file));
  const result = validateXlsxBytes(raw);
  if (asJson) {
    stdout(JSON.stringify(result, null, 2));
  } else if (result.valid) {
    stdout(`VALID (${result.entries} entries, ${result.sheets.length} sheets)`);
  } else {
    stderr(`INVALID: ${result.error ?? "unknown error"}`);
  }
  return result.valid ? 0 : 1;
}

export function runCLI(argv: Array<string>): number {
  const cmd = argv[0];
  if (!cmd || cmd === "--help" || cmd === "-h") {
    printHelp();
    return 0;
  }
  const rest = argv.slice(1);
  try {
    switch (cmd) {
      case "inspect":
        return cmdInspect(rest);
      case "convert":
        return cmdConvert(rest);
      case "eval":
        return cmdEval(rest);
      case "validate":
        return cmdValidate(rest);
      default:
        stderr(`Unknown command: ${cmd}`);
        printHelp();
        return 1;
    }
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  const code = runCLI(process.argv.slice(2));
  process.exitCode = code;
}
