import { XLSXFormatError, XLSXSecurityError } from "../errors";
import { decodeXMLEntities } from "./entities";

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const latin1Decoder = new TextDecoder("latin1");

let cachedIsAscii: ((buf: Uint8Array) => boolean) | null | undefined;
function getNativeIsAscii(): ((buf: Uint8Array) => boolean) | null {
  if (cachedIsAscii !== undefined) {return cachedIsAscii;}
  try {
    const proc = globalThis.process as { getBuiltinModule?: (id: string) => unknown } | undefined;
    const mod = proc?.getBuiltinModule?.("node:buffer") as { isAscii?: (b: Uint8Array) => boolean } | undefined;
    if (mod && typeof mod.isAscii === "function") {
      cachedIsAscii = mod.isAscii;
      return cachedIsAscii;
    }
  } catch {
    // Browser/Workerd without node:buffer
  }
  cachedIsAscii = null;
  return null;
}

export interface XMLAttribute {
  name: string;
  value: string;
}

export interface XMLCallbacks {
  onOpenTag?: (name: string, attrs: Record<string, string>, selfClosing: boolean) => boolean | void;
  onCloseTag?: (name: string) => boolean | void;
  onText?: (text: string) => boolean | void;
}

/** Strip namespace prefix (`x:row` -> `row`). */
export function stripNSPrefix(name: string): string {
  const colon = name.indexOf(":");
  return colon === -1 ? name : name.slice(colon + 1);
}

function decodeSlice(buf: Uint8Array, start: number, end: number, hasNonAscii: boolean): string {
  if (start >= end) {return "";}
  const sub = buf.subarray(start, end);
  if (!hasNonAscii) {
    return latin1Decoder.decode(sub);
  }
  try {
    return utf8FatalDecoder.decode(sub);
  } catch {
    throw new XLSXSecurityError("Invalid UTF-8 byte sequence in XML stream");
  }
}

function parseAttributes(rawAttrs: string) {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = rawAttrs.length;
  while (i < len) {
    while (i < len && rawAttrs.charCodeAt(i) <= 32) {i++;}
    if (i >= len) {break;}
    const nameStart = i;
    while (i < len) {
      const c = rawAttrs.charCodeAt(i);
      if (c === 61 || c <= 32) {break;}
      i++;
    }
    const rawName = rawAttrs.slice(nameStart, i);
    while (i < len && rawAttrs.charCodeAt(i) <= 32) {i++;}
    if (i >= len || rawAttrs.charCodeAt(i) !== 61) {continue;}
    i++; // '='
    while (i < len && rawAttrs.charCodeAt(i) <= 32) {i++;}
    if (i >= len) {break;}
    const quote = rawAttrs.charCodeAt(i);
    if (quote !== 34 && quote !== 39) {
      throw new XLSXFormatError("Malformed XML attribute quote");
    }
    i++;
    const valStart = i;
    const valEnd = rawAttrs.indexOf(quote === 34 ? '"' : "'", valStart);
    if (valEnd === -1) {
      throw new XLSXFormatError("Unterminated XML attribute value");
    }
    const rawVal = rawAttrs.slice(valStart, valEnd);
    const val = rawVal.includes("&") ? decodeXMLEntities(rawVal) : rawVal;
    const name = stripNSPrefix(rawName);
    if (name === "__proto__" || name === "constructor" || name === "prototype") {
      Object.defineProperty(attrs, name, { value: val, enumerable: true, writable: true, configurable: true });
    } else {
      attrs[name] = val;
    }
    i = valEnd + 1;
  }
  return attrs;
}

function validateNoDTD(buf: Uint8Array, pos: number, end: number): void {
  // pos points right after "<!"
  if (pos + 7 <= end) {
    const c0 = buf[pos]!;
    if (c0 === 0x44 || c0 === 0x64 || c0 === 0x45 || c0 === 0x65) {
      const head = latin1Decoder.decode(buf.subarray(pos, Math.min(pos + 7, end))).toUpperCase();
      if (head.startsWith("DOCTYPE") || head.startsWith("ENTITY")) {
        throw new XLSXSecurityError("XML DTD/DOCTYPE/ENTITY declarations are forbidden");
      }
    }
  }
}

/**
 * Streaming rolling-chunk XML scanner.
 * Keeps incomplete tag/text tail across chunks so arbitrarily large XML files
 * run in O(chunk) memory without inflating the whole document into a string.
 */
export class StreamingXMLScanner {
  private carry: Uint8Array | null = null;
  private carryLen = 0;
  private stopped = false;
  private inComment = false;
  private inPI = false;
  private inCdata = false;
  private inTag = false;
  private inTagQuote = 0;
  private tagScanOffset = 0;
  private readonly useWASM: boolean | "auto";
  private readonly cb: XMLCallbacks;

  constructor(callbacks: XMLCallbacks, useWASM: boolean | "auto" = "auto") {
    this.cb = callbacks;
    this.useWASM = useWASM;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  push(chunk: Uint8Array): boolean {
    if (this.stopped || chunk.length === 0) {return !this.stopped;}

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
    if (!this.stopped && consumed < totalLen) {
      const rem = totalLen - consumed;
      if (!this.carry || this.carry.length < rem) {
        this.carry = new Uint8Array(Math.max(rem, 4096));
      }
      this.carry.set(buf.subarray(consumed, totalLen), 0);
      this.carryLen = rem;
    }
    return !this.stopped;
  }

  finish(): void {
    if (this.stopped) {return;}
    if (this.carry && this.carryLen > 0) {
      const buf = this.carry.subarray(0, this.carryLen);
      const consumed = this.scanBuffer(buf, this.carryLen, true);
      if (!this.stopped && consumed < this.carryLen) {
        // Check if remaining bytes are only whitespace
        for (let i = consumed; i < this.carryLen; i++) {
          if (buf[i]! > 32) {
            throw new XLSXFormatError("Truncated XML element at end of stream");
          }
        }
      }
      this.carryLen = 0;
    }
    if (!this.stopped && (this.inComment || this.inPI || this.inCdata || this.inTag)) {
      throw new XLSXFormatError("Truncated XML element at end of stream");
    }
  }

  private emitOpenOrCloseTag(buf: Uint8Array, lt: number, gt: number, hasNonAscii: boolean): void {
    const next = buf[lt + 1]!;
    if (next === 0x2f) {
      const rawName = decodeSlice(buf, lt + 2, gt, hasNonAscii).trim();
      const name = stripNSPrefix(rawName);
      if (this.cb.onCloseTag) {
        if (this.cb.onCloseTag(name) === false) {this.stopped = true;}
      }
      return;
    }
    const selfClosing = buf[gt - 1] === 0x2f;
    const contentEnd = selfClosing ? gt - 1 : gt;
    const rawTag = decodeSlice(buf, lt + 1, contentEnd, hasNonAscii);
    let spaceIdx = -1;
    for (let i = 0; i < rawTag.length; i++) {
      if (rawTag.charCodeAt(i) <= 32) {
        spaceIdx = i;
        break;
      }
    }
    const rawName = spaceIdx === -1 ? rawTag : rawTag.slice(0, spaceIdx);
    const name = stripNSPrefix(rawName);
    const attrs = spaceIdx === -1 ? {} : parseAttributes(rawTag.slice(spaceIdx + 1));
    if (this.cb.onOpenTag) {
      if (this.cb.onOpenTag(name, attrs, selfClosing) === false) {
        this.stopped = true;
      }
    }
  }

  private scanBuffer(buf: Uint8Array, len: number, isFinal: boolean): number {
    let offset = 0;
    if (this.inComment) {
      const closeIdx = findBytes(buf, 0, len, 0x2d, 0x2d, 0x3e);
      if (closeIdx === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML comment at end of stream");}
        return Math.max(0, len - 2);
      }
      this.inComment = false;
      offset = closeIdx + 3;
    } else if (this.inPI) {
      const closeIdx = findTwoBytes(buf, 0, len, 0x3f, 0x3e);
      if (closeIdx === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML processing instruction at end of stream");}
        return Math.max(0, len - 1);
      }
      if (hasHighByte(buf, 0, closeIdx)) {decodeSlice(buf, 0, closeIdx, true);}
      this.inPI = false;
      offset = closeIdx + 2;
    } else if (this.inCdata) {
      const closeIdx = findBytes(buf, 0, len, 0x5d, 0x5d, 0x3e);
      if (closeIdx === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML CDATA at end of stream");}
        const safeEnd = findSafeUtf8End(buf, Math.max(0, len - 2));
        if (safeEnd > 0 && this.cb.onText) {
          const text = decodeSlice(buf, 0, safeEnd, hasHighByte(buf, 0, safeEnd));
          if (this.cb.onText(text) === false) {this.stopped = true;}
        }
        return safeEnd;
      }
      if (closeIdx > 0 && this.cb.onText) {
        const text = decodeSlice(buf, 0, closeIdx, hasHighByte(buf, 0, closeIdx));
        if (this.cb.onText(text) === false) {this.stopped = true;}
      }
      this.inCdata = false;
      offset = closeIdx + 3;
    } else if (this.inTag) {
      const res = findTagEndQuote(buf, this.tagScanOffset, len, this.inTagQuote);
      if (res.gt === -1) {
        if (isFinal) {throw new XLSXFormatError("Truncated XML element at end of stream");}
        this.tagScanOffset = len;
        this.inTagQuote = res.quote;
        return 0;
      }
      this.emitOpenOrCloseTag(buf, 0, res.gt, hasHighByte(buf, 0, res.gt + 1));
      this.inTag = false;
      this.tagScanOffset = 0;
      this.inTagQuote = 0;
      offset = res.gt + 1;
    }

    while (offset < len && !this.stopped) {
      const hasNonAscii = hasHighByte(buf, offset, len);
      const consumedInSlice = this.parseSliceJS(
        buf,
        offset,
        len,
        hasNonAscii,
        isFinal,
        true,
      );
      if (consumedInSlice === 0) {
        break;
      }
      offset += consumedInSlice;
      if (this.inComment || this.inPI || this.inCdata || this.inTag) {
        break;
      }
    }
    return offset;
  }

  private parseSliceJS(
    buf: Uint8Array,
    base: number,
    end: number,
    hasNonAscii: boolean,
    isFinal: boolean,
    atBufferEnd: boolean,
  ): number {
    let pos = base;
    while (pos < end && !this.stopped) {
      const lt = buf.indexOf(0x3c, pos); // '<'
      if (lt === -1 || lt >= end) {
        if (!isFinal) {
          // Wait until we see the next '<' (unless buffer is huge, emit safe UTF-8 boundary text)
          break;
        }
        if (pos < end) {
          const text = decodeSlice(buf, pos, end, hasNonAscii);
          if (this.cb.onText && text.length > 0) {
            if (this.cb.onText(text) === false) {this.stopped = true;}
          }
          pos = end;
        }
        break;
      }

      if (lt > pos && this.cb.onText) {
        const text = decodeSlice(buf, pos, lt, hasNonAscii);
        if (this.cb.onText(text) === false) {
          this.stopped = true;
          pos = lt;
          break;
        }
      }

      if (lt + 1 >= end) {
        pos = lt;
        break;
      }

      const next = buf[lt + 1]!;
      if (next === 0x21) {
        // "<!" — reject DOCTYPE/ENTITY, handle comments and CDATA
        if (lt + 4 <= end && buf[lt + 2] === 0x2d && buf[lt + 3] === 0x2d) {
          // Comment <!-- ... -->
          const closeIdx = findBytes(buf, lt + 4, end, 0x2d, 0x2d, 0x3e);
          if (closeIdx === -1) {
            if (atBufferEnd && !isFinal) {
              this.inComment = true;
              pos = Math.max(lt + 4, end - 2);
            } else {
              pos = lt;
            }
            break;
          }
          pos = closeIdx + 3;
          continue;
        }
        validateNoDTD(buf, lt + 2, end);
        if (
          lt + 9 <= end &&
          buf[lt + 2] === 0x5b &&
          latin1Decoder.decode(buf.subarray(lt + 3, lt + 9)) === "CDATA["
        ) {
          const closeIdx = findBytes(buf, lt + 9, end, 0x5d, 0x5d, 0x3e);
          if (closeIdx === -1) {
            if (atBufferEnd && !isFinal) {
              this.inCdata = true;
              const safeEnd = findSafeUtf8End(buf, Math.max(lt + 9, end - 2));
              if (safeEnd > lt + 9 && this.cb.onText) {
                const text = decodeSlice(buf, lt + 9, safeEnd, hasNonAscii);
                if (this.cb.onText(text) === false) {this.stopped = true;}
              }
              pos = Math.max(lt + 9, safeEnd);
            } else {
              pos = lt;
            }
            break;
          }
          if (this.cb.onText) {
            const text = decodeSlice(buf, lt + 9, closeIdx, hasNonAscii);
            if (this.cb.onText(text) === false) {
              this.stopped = true;
            }
          }
          pos = closeIdx + 3;
          continue;
        }
        if (lt + 9 > end && !isFinal) {
          pos = lt;
          break;
        }
        throw new XLSXSecurityError("Unsupported XML declaration starting with <! ");
      }

      if (next === 0x3f) {
        // Processing instruction <? ... ?>
        const closeIdx = findTwoBytes(buf, lt + 2, end, 0x3f, 0x3e);
        if (closeIdx === -1) {
          if (atBufferEnd && !isFinal) {
            this.inPI = true;
            pos = Math.max(lt + 2, end - 1);
          } else {
            pos = lt;
          }
          break;
        }
        // Validate UTF-8 inside PI
        if (hasNonAscii) {decodeSlice(buf, lt + 2, closeIdx, true);}
        pos = closeIdx + 2;
        continue;
      }

      // Find closing '>' respecting quotes "..." / '...'
      const tagRes = findTagEndQuote(buf, lt + 1, end, 0);
      const gt = tagRes.gt;
      if (gt === -1) {
        if (atBufferEnd && !isFinal) {
          this.inTag = true;
          this.tagScanOffset = end - lt;
          this.inTagQuote = tagRes.quote;
        }
        pos = lt;
        break;
      }

      this.emitOpenOrCloseTag(buf, lt, gt, hasNonAscii);
      pos = gt + 1;
    }
    return pos - base;
  }
}

export function hasHighByte(buf: Uint8Array, start: number, end: number): boolean {
  if (start >= end) {return false;}
  const native = getNativeIsAscii();
  if (native !== null) {
    return !native(start === 0 && end === buf.length ? buf : buf.subarray(start, end));
  }
  for (let i = start; i < end; i++) {
    if (buf[i]! >= 0x80) {return true;}
  }
  return false;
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

interface TagEndResult {
  gt: number;
  quote: number;
}

function findTagEndQuote(
  buf: Uint8Array,
  start: number,
  end: number,
  initQuote: number,
): TagEndResult {
  let quote = initQuote;
  for (let i = start; i < end; i++) {
    const b = buf[i]!;
    if (quote !== 0) {
      if (b === quote) {quote = 0;}
    } else if (b === 0x22 || b === 0x27) {
      quote = b;
    } else if (b === 0x3e) {
      return { gt: i, quote: 0 };
    }
  }
  return { gt: -1, quote };
}

function findTwoBytes(buf: Uint8Array, start: number, end: number, b0: number, b1: number): number {
  for (let i = start; i + 1 < end; i++) {
    if (buf[i] === b0 && buf[i + 1] === b1) {return i;}
  }
  return -1;
}

function findBytes(
  buf: Uint8Array,
  start: number,
  end: number,
  b0: number,
  b1: number,
  b2: number,
): number {
  for (let i = start; i + 2 < end; i++) {
    if (buf[i] === b0 && buf[i + 1] === b1 && buf[i + 2] === b2) {return i;}
  }
  return -1;
}
