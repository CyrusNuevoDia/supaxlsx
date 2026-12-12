import { XLSXFormatError } from "../errors";

const AMP_RE = /&(?:#x([0-9A-Fa-f]+)|#([0-9]+)|([a-zA-Z]+));/g;
const EXCEL_X_ESCAPE_RE = /_x([0-9A-Fa-f]{4})_/g;

export function decodeXMLEntities(str: string): string {
  if (!str.includes("&")) {return str;}
  return str.replaceAll(AMP_RE, (full, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) {
      switch (name) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return full;
      }
    }
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10_ff_ff || (code >= 0xd8_00 && code <= 0xdf_ff)) {
      throw new XLSXFormatError(`Invalid XML character reference: ${full}`);
    }
    return String.fromCodePoint(code);
  });
}

export function decodeExcelEscapes(str: string): string {
  if (!str.includes("_x")) {return str;}
  return str.replaceAll(EXCEL_X_ESCAPE_RE, (_full, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (code === 0x00_5f) {return "_";}
    if (code <= 0xd7_ff || (code >= 0xe0_00 && code <= 0xff_ff)) {
      return String.fromCharCode(code);
    }
    return _full;
  });
}

export function decodeXMLAndExcel(str: string): string {
  const unescaped = decodeXMLEntities(str);
  return decodeExcelEscapes(unescaped);
}

export function assertNoLoneSurrogates(str: string): void {
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd8_00 && c <= 0xdb_ff) {
      if (i + 1 >= len) {
        throw new XLSXFormatError("Invalid lone UTF-16 high surrogate in string");
      }
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc_00 || next > 0xdf_ff) {
        throw new XLSXFormatError("Invalid lone UTF-16 high surrogate in string");
      }
      i++;
    } else if (c >= 0xdc_00 && c <= 0xdf_ff) {
      throw new XLSXFormatError("Invalid lone UTF-16 low surrogate in string");
    }
  }
}

export function escapeXMLText(str: string, escapeExcelX = true): string {
  let out = "";
  let last = 0;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd8_00 && c <= 0xdb_ff) {
      if (i + 1 >= len) {
        throw new XLSXFormatError("Invalid lone UTF-16 high surrogate in string");
      }
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc_00 || next > 0xdf_ff) {
        throw new XLSXFormatError("Invalid lone UTF-16 high surrogate in string");
      }
      i++;
      continue;
    }
    if (c >= 0xdc_00 && c <= 0xdf_ff) {
      throw new XLSXFormatError("Invalid lone UTF-16 low surrogate in string");
    }
    if (c === 0x26 || c === 0x3c || c === 0x3e || c === 0x22) {
      if (i > last) {out += str.slice(last, i);}
      out += c === 0x26 ? "&amp;" : c === 0x3c ? "&lt;" : c === 0x3e ? "&gt;" : "&quot;";
      last = i + 1;
    } else if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) {
      if (i > last) {out += str.slice(last, i);}
      out += `_x${c.toString(16).toUpperCase().padStart(4, "0")}_`;
      last = i + 1;
    } else if (
      escapeExcelX &&
      c === 0x5f &&
      i + 6 < len &&
      str.charCodeAt(i + 1) === 0x78 &&
      str.charCodeAt(i + 6) === 0x5f &&
      isHex4(str, i + 2)
    ) {
      if (i > last) {out += str.slice(last, i);}
      out += "_x005F_";
      last = i + 1;
    }
  }
  if (last === 0) {return str;}
  if (last < len) {out += str.slice(last);}
  return out;
}

function isHex4(s: string, off: number): boolean {
  for (let i = 0; i < 4; i++) {
    const c = s.charCodeAt(off + i);
    const ok =
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x41 && c <= 0x46) ||
      (c >= 0x61 && c <= 0x66);
    if (!ok) {return false;}
  }
  return true;
}
