import type { CellStyle } from "../types";
import { StreamingXMLScanner } from "../xml/scanner";
import { escapeXMLText } from "../xml/entities";
import type { ZipReader } from "../zip/reader";
import { isBuiltinDateNumFmtId, isDateFormatCode } from "./dates";

export interface ParsedStyles {
  /** Bitmask/byte per cellXfs index: 1 if date/time format, 0 otherwise. */
  xfIsDate: Uint8Array;
  /** numFmtId per cellXfs index. */
  xfNumFmtIds: Uint16Array;
}

const EMPTY_STYLES: ParsedStyles = {
  xfIsDate: new Uint8Array(0),
  xfNumFmtIds: new Uint16Array(0),
};

export function parseStylesFromBytes(bytes: Uint8Array | null): ParsedStyles {
  if (!bytes) {return EMPTY_STYLES;}

  const customFmtIsDate = new Map<number, boolean>();
  const xfNumFmtIdsList: Array<number> = [];
  let inCellXfs = false;

  const scanner = new StreamingXMLScanner({
    onOpenTag(name, attrs) {
      if (name === "numFmt") {
        const id = Number(attrs.numFmtId);
        const code = attrs.formatCode ?? "";
        if (Number.isFinite(id)) {
          customFmtIsDate.set(id, isDateFormatCode(code));
        }
      } else if (name === "cellXfs") {
        inCellXfs = true;
      } else if (name === "xf" && inCellXfs) {
        const numFmtId = attrs.numFmtId ? Number(attrs.numFmtId) : 0;
        const applyNumberFormat = attrs.applyNumberFormat;
        // Per ECMA-376, applyNumberFormat defaults to true when numFmtId != 0 unless explicitly "0"/"false"
        if (applyNumberFormat === "0" || applyNumberFormat === "false") {
          xfNumFmtIdsList.push(0);
        } else {
          xfNumFmtIdsList.push(Number.isFinite(numFmtId) ? numFmtId : 0);
        }
      }
    },
    onCloseTag(name) {
      if (name === "cellXfs") {
        inCellXfs = false;
      }
    },
  }, false);

  scanner.push(bytes);
  scanner.finish();

  const xfCount = xfNumFmtIdsList.length;
  const xfIsDate = new Uint8Array(xfCount);
  const xfNumFmtIds = new Uint16Array(xfCount);
  for (let i = 0; i < xfCount; i++) {
    const id = xfNumFmtIdsList[i]!;
    xfNumFmtIds[i] = id;
    const custom = customFmtIsDate.get(id);
    if (custom !== undefined) {
      xfIsDate[i] = custom ? 1 : 0;
    } else if (isBuiltinDateNumFmtId(id)) {
      xfIsDate[i] = 1;
    }
  }
  return { xfIsDate, xfNumFmtIds };
}

export function parseStyles(zip: ZipReader, stylesPath: string | null): ParsedStyles {
  if (!stylesPath) {return EMPTY_STYLES;}
  return parseStylesFromBytes(zip.readEntry(stylesPath));
}

export async function parseStylesAsync(
  zip: ZipReader,
  stylesPath: string | null,
): Promise<ParsedStyles> {
  if (!stylesPath) {return EMPTY_STYLES;}
  return parseStylesFromBytes(await zip.readEntryAsync(stylesPath));
}

function formatBorderEdge(tag: string, e?: { style?: string; color?: string }): string {
  if (!e) {return `<${tag}/>`;}
  const st = escapeXMLText(e.style ?? "thin", false);
  if (e.color) {
    return `<${tag} style="${st}"><color rgb="${normalizeARGB(e.color)}"/></${tag}>`;
  }
  return `<${tag} style="${st}"/>`;
}

function normalizeARGB(color: string): string {
  const clean = color.startsWith("#") ? color.slice(1) : color;
  if (clean.length === 6) {return `FF${clean.toUpperCase()}`;}
  if (clean.length === 8) {return clean.toUpperCase();}
  return "FF000000";
}

/** Deduplicating OOXML styles.xml builder for writer. */
export class StylesBuilder {
  private readonly numFmts: Array<{ id: number; code: string }> = [];
  private readonly numFmtMap = new Map<string, number>();
  private nextNumFmtId = 164;

  private readonly fonts: Array<string> = [
    `<font><sz val="11"/><name val="Calibri"/></font>`,
  ];
  private readonly fontMap = new Map<string, number>();

  private readonly fills: Array<string> = [
    `<fill><patternFill patternType="none"/></fill>`,
    `<fill><patternFill patternType="gray125"/></fill>`,
  ];
  private readonly fillMap = new Map<string, number>();

  private readonly borders: Array<string> = [
    `<border><left/><right/><top/><bottom/><diagonal/></border>`,
  ];
  private readonly borderMap = new Map<string, number>();

  private readonly xfs: Array<string> = [
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
  ];
  private readonly xfMap = new Map<string, number>();
  readonly dateXfIndex: number;

  constructor() {
    // Reserve xf index 1 as standard ISO-style Excel date format (numFmtId="14" m/d/yyyy or yyyy-mm-dd)
    this.dateXfIndex = this.internStyle({ numFmt: "yyyy-mm-dd" });
  }

  private internNumFmt(code: string): number {
    if (code === "General") {return 0;}
    const existing = this.numFmtMap.get(code);
    if (existing !== undefined) {return existing;}
    const id = this.nextNumFmtId++;
    this.numFmtMap.set(code, id);
    this.numFmts.push({ id, code });
    return id;
  }

  private internFont(style: CellStyle["font"]): number {
    if (!style) {return 0;}
    let xml = "<font>";
    if (style.bold) {xml += "<b/>";}
    if (style.italic) {xml += "<i/>";}
    if (style.underline) {xml += "<u/>";}
    xml += `<sz val="${style.size ?? 11}"/>`;
    if (style.color) {xml += `<color rgb="${normalizeARGB(style.color)}"/>`;}
    xml += `<name val="${escapeXMLText(style.name ?? "Calibri", false)}"/>`;
    xml += "</font>";
    const existing = this.fontMap.get(xml);
    if (existing !== undefined) {return existing;}
    const idx = this.fonts.length;
    this.fonts.push(xml);
    this.fontMap.set(xml, idx);
    return idx;
  }

  private internFill(style: CellStyle["fill"]): number {
    if (!style) {return 0;}
    const xml = `<fill><patternFill patternType="solid"><fgColor rgb="${normalizeARGB(style.color)}"/></patternFill></fill>`;
    const existing = this.fillMap.get(xml);
    if (existing !== undefined) {return existing;}
    const idx = this.fills.length;
    this.fills.push(xml);
    this.fillMap.set(xml, idx);
    return idx;
  }

  private internBorder(style: CellStyle["border"]): number {
    if (!style) {return 0;}
    const xml = `<border>${formatBorderEdge("left", style.left)}${formatBorderEdge("right", style.right)}${formatBorderEdge("top", style.top)}${formatBorderEdge("bottom", style.bottom)}<diagonal/></border>`;
    const existing = this.borderMap.get(xml);
    if (existing !== undefined) {return existing;}
    const idx = this.borders.length;
    this.borders.push(xml);
    this.borderMap.set(xml, idx);
    return idx;
  }

  internStyle(style: CellStyle): number {
    const numFmtId = style.numFmt ? this.internNumFmt(style.numFmt) : 0;
    const fontId = this.internFont(style.font);
    const fillId = this.internFill(style.fill);
    const borderId = this.internBorder(style.border);

    let alignXml = "";
    if (style.alignment) {
      const attrs: Array<string> = [];
      if (style.alignment.horizontal) {
        attrs.push(`horizontal="${escapeXMLText(style.alignment.horizontal, false)}"`);
      }
      if (style.alignment.vertical) {
        attrs.push(`vertical="${escapeXMLText(style.alignment.vertical, false)}"`);
      }
      if (style.alignment.wrapText) {attrs.push(`wrapText="1"`);}
      if (attrs.length > 0) {alignXml = `<alignment ${attrs.join(" ")}/>`;}
    }

    const applyNum = numFmtId > 0 ? ' applyNumberFormat="1"' : "";
    const applyFont = fontId > 0 ? ' applyFont="1"' : "";
    const applyFill = fillId > 0 ? ' applyFill="1"' : "";
    const applyBorder = borderId > 0 ? ' applyBorder="1"' : "";
    const applyAlign = alignXml ? ' applyAlignment="1"' : "";

    const xfXml = alignXml
      ? `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${applyNum}${applyFont}${applyFill}${applyBorder}${applyAlign}>${alignXml}</xf>`
      : `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"${applyNum}${applyFont}${applyFill}${applyBorder}/>`;

    const existing = this.xfMap.get(xfXml);
    if (existing !== undefined) {return existing;}
    const idx = this.xfs.length;
    this.xfs.push(xfXml);
    this.xfMap.set(xfXml, idx);
    return idx;
  }

  buildXML(): Uint8Array {
    const parts: Array<string> = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n',
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    ];
    if (this.numFmts.length > 0) {
      parts.push(`<numFmts count="${this.numFmts.length}">`);
      for (const nf of this.numFmts) {
        parts.push(`<numFmt numFmtId="${nf.id}" formatCode="${escapeXMLText(nf.code, false)}"/>`);
      }
      parts.push("</numFmts>");
    }
    parts.push(
      `<fonts count="${this.fonts.length}">${this.fonts.join("")}</fonts>`,
      `<fills count="${this.fills.length}">${this.fills.join("")}</fills>`,
      `<borders count="${this.borders.length}">${this.borders.join("")}</borders>`,
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
      `<cellXfs count="${this.xfs.length}">${this.xfs.join("")}</cellXfs>`,
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
      "</styleSheet>",
    );
    return new TextEncoder().encode(parts.join(""));
  }
}
