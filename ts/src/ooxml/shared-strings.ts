import { XLSXFormatError, XLSXLimitError, XLSXSecurityError } from "../errors";
import { assertNoLoneSurrogates, decodeExcelEscapes, decodeXMLEntities, escapeXMLText } from "../xml/entities";
import type { ZipReader } from "../zip/reader";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const latin1Decoder = new TextDecoder("latin1");

function decodeBytes(buf: Uint8Array, start: number, end: number): string {
  const len = end - start;
  if (len <= 0) {return "";}
  for (let i = start; i < end; i++) {
    if (buf[i]! >= 0x80) {
      try {
        return utf8FatalDecoder.decode(buf.subarray(start, end));
      } catch {
        throw new XLSXSecurityError("Invalid UTF-8 in sharedStrings.xml");
      }
    }
  }
  if (len <= 32) {
    let out = "";
    let i = start;
    while (i + 8 <= end) {
      out += String.fromCharCode(
        buf[i]!,
        buf[i + 1]!,
        buf[i + 2]!,
        buf[i + 3]!,
        buf[i + 4]!,
        buf[i + 5]!,
        buf[i + 6]!,
        buf[i + 7]!,
      );
      i += 8;
    }
    while (i < end) {
      out += String.fromCharCode(buf[i++]!);
    }
    return out;
  }
  return latin1Decoder.decode(buf.subarray(start, end));
}

function matchTagName(buf: Uint8Array, nameStart: number, nameEnd: number, target: string): boolean {
  // Strip namespace prefix if present (e.g. x:si -> si)
  let s = nameStart;
  for (let i = nameStart; i < nameEnd; i++) {
    if (buf[i] === 0x3a) {
      s = i + 1;
      break;
    }
  }
  if (nameEnd - s !== target.length) {return false;}
  for (let i = 0; i < target.length; i++) {
    if (buf[s + i] !== target.charCodeAt(i)) {return false;}
  }
  return true;
}

function findSafeUtf8End(buf: Uint8Array, limit: number): number {
  if (limit <= 0) {return 0;}
  let i = limit - 1;
  const minStart = Math.max(0, limit - 4);
  while (i > minStart && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  const lead = buf[i]!;
  if (lead < 0x80) {return limit;}
  const expected = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  return i + expected > limit ? i : limit;
}

class SharedStringsState {
  readonly strings: Array<string> = [];
  private readonly maxStrings: number;
  private carry: Uint8Array | null = null;
  private carryLen = 0;
  private inComment = false;
  private inPI = false;
  private inCdata = false;
  private inTag = false;
  private inTagQuote = 0;
  private tagScanOffset = 0;
  private inSi = false;
  private inT = false;
  private phoneticDepth = 0;
  private currentParts: Array<string> = [];
  private currentText = "";

  constructor(maxStrings: number) {
    this.maxStrings = maxStrings;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) {return;}
    let buf: Uint8Array;
    let totalLen: number;
    if (this.carry && this.carryLen > 0) {
      totalLen = this.carryLen + chunk.length;
      if (this.carry.length < totalLen) {
        const grown = new Uint8Array(Math.max(totalLen, this.carry.length * 2));
        grown.set(this.carry.subarray(0, this.carryLen));
        this.carry = grown;
      }
      this.carry.set(chunk, this.carryLen);
      buf = this.carry.subarray(0, totalLen);
      this.carryLen = 0;
    } else {
      buf = chunk;
      totalLen = chunk.length;
    }

    const consumed = this.scanBuffer(buf, totalLen, false);
    if (consumed < totalLen) {
      const rem = totalLen - consumed;
      if (!this.carry || this.carry.length < rem) {
        this.carry = new Uint8Array(Math.max(rem, 4096));
      }
      this.carry.set(buf.subarray(consumed, totalLen), 0);
      this.carryLen = rem;
    }
  }

  finish(): Array<string> {
    if (this.carryLen > 0 && this.carry) {
      const buf = this.carry.subarray(0, this.carryLen);
      const consumed = this.scanBuffer(buf, this.carryLen, true);
      if (consumed < this.carryLen) {
        for (let i = consumed; i < this.carryLen; i++) {
          if (buf[i]! > 32) {
            throw new XLSXFormatError("Truncated XML in sharedStrings.xml");
          }
        }
      }
      this.carryLen = 0;
    }
    if (this.inComment || this.inPI || this.inCdata || this.inTag) {
      throw new XLSXFormatError("Truncated XML in sharedStrings.xml");
    }
    return this.strings;
  }

  private pushSiString(): void {
    if (this.strings.length >= this.maxStrings) {
      throw new XLSXLimitError(`Shared strings count exceeds maxSharedStrings (${this.maxStrings})`);
    }
    const raw =
      this.currentParts.length > 0
        ? this.currentParts.join("") + this.currentText
        : this.currentText;
    this.strings.push(raw.includes("_x") ? decodeExcelEscapes(raw) : raw);
    this.currentParts.length = 0;
    this.currentText = "";
  }

  private appendCdataSlice(buf: Uint8Array, start: number, end: number): void {
    if (end > start && this.inT && this.phoneticDepth === 0) {
      const cdata = decodeBytes(buf, start, end);
      if (this.currentText.length === 0) {this.currentText = cdata;}
      else {
        this.currentParts.push(this.currentText);
        this.currentText = cdata;
      }
    }
  }

  private processTagBytes(buf: Uint8Array, lt: number, gt: number, len: number): number {
    const next = buf[lt + 1]!;
    if (next === 0x2f) {
      let nameStart = lt + 2;
      while (nameStart < gt && buf[nameStart]! <= 32) {nameStart++;}
      let nameEnd = gt;
      while (nameEnd > nameStart && buf[nameEnd - 1]! <= 32) {nameEnd--;}

      if (matchTagName(buf, nameStart, nameEnd, "t")) {
        this.inT = false;
      } else if (matchTagName(buf, nameStart, nameEnd, "rPh")) {
        if (this.phoneticDepth > 0) {this.phoneticDepth--;}
      } else if (matchTagName(buf, nameStart, nameEnd, "si")) {
        if (this.inSi) {
          this.pushSiString();
          this.inSi = false;
        }
      }
      return gt + 1;
    }

    const selfClosing = buf[gt - 1] === 0x2f;
    const contentEnd = selfClosing ? gt - 1 : gt;
    const nameStart = lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < contentEnd && buf[nameEnd]! > 32) {nameEnd++;}

    if (matchTagName(buf, nameStart, nameEnd, "si")) {
      if (selfClosing) {
        this.currentParts.length = 0;
        this.currentText = "";
        this.pushSiString();
      } else if (
        gt + 3 < len &&
        buf[gt + 1] === 0x3c &&
        buf[gt + 2] === 0x74 &&
        buf[gt + 3] === 0x3e
      ) {
        const textStart = gt + 4;
        const closeLt = buf.indexOf(0x3c, textStart);
        if (
          closeLt >= textStart &&
          closeLt + 8 < len &&
          buf[closeLt + 1] === 0x2f &&
          buf[closeLt + 2] === 0x74 &&
          buf[closeLt + 3] === 0x3e &&
          buf[closeLt + 4] === 0x3c &&
          buf[closeLt + 5] === 0x2f &&
          buf[closeLt + 6] === 0x73 &&
          buf[closeLt + 7] === 0x69 &&
          buf[closeLt + 8] === 0x3e
        ) {
          const raw = decodeBytes(buf, textStart, closeLt);
          const decoded = raw.includes("&") ? decodeXMLEntities(raw) : raw;
          if (this.strings.length >= this.maxStrings) {
            throw new XLSXLimitError(
              `Shared strings count exceeds maxSharedStrings (${this.maxStrings})`,
            );
          }
          this.strings.push(decoded.includes("_x") ? decodeExcelEscapes(decoded) : decoded);
          return closeLt + 9;
        }
        this.inSi = true;
        this.currentParts.length = 0;
        this.currentText = "";
        this.phoneticDepth = 0;
        this.inT = false;
      } else {
        this.inSi = true;
        this.currentParts.length = 0;
        this.currentText = "";
        this.phoneticDepth = 0;
        this.inT = false;
      }
    } else if (matchTagName(buf, nameStart, nameEnd, "rPh")) {
      if (!selfClosing) {this.phoneticDepth++;}
    } else if (matchTagName(buf, nameStart, nameEnd, "t")) {
      if (!selfClosing && this.inSi) {this.inT = true;}
    }
    return gt + 1;
  }

  private scanBuffer(buf: Uint8Array, len: number, isFinal: boolean): number {
    let pos = 0;
    if (this.inComment) {
      let close = -1;
      for (let i = 0; i + 2 < len; i++) {
        if (buf[i] === 0x2d && buf[i + 1] === 0x2d && buf[i + 2] === 0x3e) {
          close = i;
          break;
        }
      }
      if (close === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML in sharedStrings.xml");}
        return Math.max(0, len - 2);
      }
      this.inComment = false;
      pos = close + 3;
    } else if (this.inPI) {
      let close = -1;
      for (let i = 0; i + 1 < len; i++) {
        if (buf[i] === 0x3f && buf[i + 1] === 0x3e) {
          close = i;
          break;
        }
      }
      if (close === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML in sharedStrings.xml");}
        return Math.max(0, len - 1);
      }
      this.inPI = false;
      pos = close + 2;
    } else if (this.inCdata) {
      let close = -1;
      for (let i = 0; i + 2 < len; i++) {
        if (buf[i] === 0x5d && buf[i + 1] === 0x5d && buf[i + 2] === 0x3e) {
          close = i;
          break;
        }
      }
      if (close === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML in sharedStrings.xml");}
        const safeEnd = findSafeUtf8End(buf, Math.max(0, len - 2));
        this.appendCdataSlice(buf, 0, safeEnd);
        return safeEnd;
      }
      this.appendCdataSlice(buf, 0, close);
      this.inCdata = false;
      pos = close + 3;
    } else if (this.inTag) {
      let quote = this.inTagQuote;
      let gt = -1;
      for (let i = this.tagScanOffset; i < len; i++) {
        const b = buf[i]!;
        if (quote !== 0) {
          if (b === quote) {quote = 0;}
        } else if (b === 0x22 || b === 0x27) {
          quote = b;
        } else if (b === 0x3e) {
          gt = i;
          break;
        }
      }
      if (gt === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML in sharedStrings.xml");}
        this.tagScanOffset = len;
        this.inTagQuote = quote;
        return 0;
      }
      this.inTag = false;
      this.tagScanOffset = 0;
      this.inTagQuote = 0;
      pos = this.processTagBytes(buf, 0, gt, len);
    }

    while (pos < len) {
      const lt = buf.indexOf(0x3c, pos);
      if (lt === -1 || lt >= len) {break;}

      if (lt > pos && this.inT && this.phoneticDepth === 0) {
        const raw = decodeBytes(buf, pos, lt);
        const decoded = raw.includes("&") ? decodeXMLEntities(raw) : raw;
        if (this.currentText.length === 0) {
          this.currentText = decoded;
        } else {
          this.currentParts.push(this.currentText);
          this.currentText = decoded;
        }
      }

      if (lt + 1 >= len) {
        pos = lt;
        break;
      }

      const next = buf[lt + 1]!;
      if (next === 0x21) {
        if (lt + 4 <= len && buf[lt + 2] === 0x2d && buf[lt + 3] === 0x2d) {
          let close = -1;
          for (let i = lt + 4; i + 2 < len; i++) {
            if (buf[i] === 0x2d && buf[i + 1] === 0x2d && buf[i + 2] === 0x3e) {
              close = i;
              break;
            }
          }
          if (close === -1) {
            if (!isFinal) {
              this.inComment = true;
              pos = Math.max(lt + 4, len - 2);
            } else {
              pos = lt;
            }
            break;
          }
          pos = close + 3;
          continue;
        }
        if (lt + 9 <= len) {
          const head = latin1Decoder.decode(buf.subarray(lt + 2, lt + 9)).toUpperCase();
          if (head.startsWith("DOCTYPE") || head.startsWith("ENTITY")) {
            throw new XLSXSecurityError("XML DTD/DOCTYPE/ENTITY declarations are forbidden");
          }
        } else if (!isFinal) {
          pos = lt;
          break;
        }
        if (lt + 9 <= len && latin1Decoder.decode(buf.subarray(lt + 2, lt + 9)) === "[CDATA[") {
          let close = -1;
          for (let i = lt + 9; i + 2 < len; i++) {
            if (buf[i] === 0x5d && buf[i + 1] === 0x5d && buf[i + 2] === 0x3e) {
              close = i;
              break;
            }
          }
          if (close === -1) {
            if (!isFinal) {
              this.inCdata = true;
              const safeEnd = findSafeUtf8End(buf, Math.max(lt + 9, len - 2));
              this.appendCdataSlice(buf, lt + 9, safeEnd);
              pos = Math.max(lt + 9, safeEnd);
            } else {
              pos = lt;
            }
            break;
          }
          this.appendCdataSlice(buf, lt + 9, close);
          pos = close + 3;
          continue;
        }
      }

      if (next === 0x3f) {
        let close = -1;
        for (let i = lt + 2; i + 1 < len; i++) {
          if (buf[i] === 0x3f && buf[i + 1] === 0x3e) {
            close = i;
            break;
          }
        }
        if (close === -1) {
          if (!isFinal) {
            this.inPI = true;
            pos = Math.max(lt + 2, len - 1);
          } else {
            pos = lt;
          }
          break;
        }
        pos = close + 2;
        continue;
      }

      // Find '>' respecting quotes
      let quote = 0;
      let gt = -1;
      for (let i = lt + 1; i < len; i++) {
        const b = buf[i]!;
        if (quote !== 0) {
          if (b === quote) {quote = 0;}
        } else if (b === 0x22 || b === 0x27) {
          quote = b;
        } else if (b === 0x3e) {
          gt = i;
          break;
        }
      }
      if (gt === -1) {
        if (!isFinal) {
          this.inTag = true;
          this.tagScanOffset = len - lt;
          this.inTagQuote = quote;
        }
        pos = lt;
        break;
      }

      pos = this.processTagBytes(buf, lt, gt, len);
    }
    return pos;
  }
}

export function parseSharedStringsSync(
  zip: ZipReader,
  path: string | null,
  maxStrings: number,
): Array<string> {
  if (!path) {return [];}
  const state = new SharedStringsState(maxStrings);
  const found = zip.streamEntrySync(path, (chunk) => {
    state.push(chunk);
  });
  return found ? state.finish() : [];
}

export async function parseSharedStringsAsync(
  zip: ZipReader,
  path: string | null,
  maxStrings: number,
): Promise<Array<string>> {
  if (!path) {return [];}
  const state = new SharedStringsState(maxStrings);
  const found = await zip.streamEntryAsync(path, (chunk) => {
    state.push(chunk);
  });
  return found ? state.finish() : [];
}

export class SharedStringsBuilder {
  private readonly list: Array<string> = [];
  private readonly map = new Map<string, number>();
  private totalCount = 0;

  intern(value: string): number {
    assertNoLoneSurrogates(value);
    this.totalCount++;
    const existing = this.map.get(value);
    if (existing !== undefined) {return existing;}
    const idx = this.list.length;
    this.list.push(value);
    this.map.set(value, idx);
    return idx;
  }

  get uniqueCount(): number {
    return this.list.length;
  }

  buildXML(): Uint8Array {
    const parts: Array<string> = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n',
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${this.totalCount}" uniqueCount="${this.list.length}">`,
    ];
    for (const s of this.list) {
      const escaped = escapeXMLText(s, true);
      const needsPreserve =
        s.length > 0 &&
        (s.charCodeAt(0) <= 32 || s.charCodeAt(s.length - 1) <= 32 || s.includes("\n"));
      if (needsPreserve) {
        parts.push(`<si><t xml:space="preserve">${escaped}</t></si>`);
      } else {
        parts.push(`<si><t>${escaped}</t></si>`);
      }
    }
    parts.push("</sst>");
    return new TextEncoder().encode(parts.join(""));
  }
}
