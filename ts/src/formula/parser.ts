import type { TokenKind } from "./lexer";
import { EXCEL_MAX_COLS, EXCEL_MAX_ROWS, EMPTY_VAL, boolVal, errVal, numVal, strVal } from "./types";
import type {
  BinaryOp,
  FormulaAST,
  FormulaErrorCode,
  ParsedSheetRef,
  TableRefQualifier,
  TableRefSpec,
  TrimMode,
} from "./types";

function trimModeFromColonText(text: string): TrimMode | undefined {
  if (text === ".:") {return 1;}
  if (text === ":.") {return 2;}
  if (text === ".:.") {return 3;}
  return undefined;
}

function makeRangeNode(
  r0: number,
  c0: number,
  r1: number,
  c1: number,
  sheet: ParsedSheetRef | undefined,
  trimMode: TrimMode | undefined,
): FormulaAST {
  if (sheet !== undefined && trimMode !== undefined) {
    return { type: "range", sheet, r0, c0, r1, c1, trimMode };
  }
  if (sheet !== undefined) {
    return { type: "range", sheet, r0, c0, r1, c1 };
  }
  if (trimMode !== undefined) {
    return { type: "range", r0, c0, r1, c1, trimMode };
  }
  return { type: "range", r0, c0, r1, c1 };
}

const VALID_ERRORS = new Set<string>([
  "#NULL!",
  "#DIV/0!",
  "#VALUE!",
  "#REF!",
  "#NAME?",
  "#NUM!",
  "#N/A",
  "#SPILL!",
  "#CALC!",
]);

function normalizeErrCode(raw: string): FormulaErrorCode {
  const up = raw.toUpperCase();
  if (VALID_ERRORS.has(up)) {
    return up as FormulaErrorCode;
  }
  return "#VALUE!";
}

function colLettersToZeroBased(raw: string): number | null {
  let clean = raw;
  if (clean.startsWith("$")) {clean = clean.slice(1);}
  if (clean.length === 0 || clean.length > 3) {return null;}
  let col = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
    } else {
      return null;
    }
  }
  const idx = col - 1;
  return idx >= 0 && idx < EXCEL_MAX_COLS ? idx : null;
}

function rowDigitsToZeroBased(raw: string): number | null {
  let clean = raw;
  if (clean.startsWith("$")) {clean = clean.slice(1);}
  if (clean.length === 0 || clean.length > 7) {return null;}
  let val = 0;
  for (let i = 0; i < clean.length; i++) {
    const d = clean.charCodeAt(i) - 48;
    if (d < 0 || d > 9) {return null;}
    val = val * 10 + d;
  }
  const idx = val - 1;
  return idx >= 0 && idx < EXCEL_MAX_ROWS ? idx : null;
}

export function tryParseCellRefIdent(raw: string): { row: number; col: number } | null {
  const len = raw.length;
  let i = 0;
  if (i < len && raw.charCodeAt(i) === 0x24) {i++;}
  const colStart = i;
  let col = 0;
  while (i < len) {
    const c = raw.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
      i++;
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
      i++;
    } else {
      break;
    }
  }
  const colLen = i - colStart;
  if (colLen < 1 || colLen > 3 || col - 1 >= EXCEL_MAX_COLS || i >= len) {return null;}
  if (raw.charCodeAt(i) === 0x24) {i++;}
  if (i >= len || len - i > 7) {return null;}
  let row = 0;
  while (i < len) {
    const d = raw.charCodeAt(i) - 48;
    if (d < 0 || d > 9) {return null;}
    row = row * 10 + d;
    i++;
  }
  const rowIdx = row - 1;
  if (rowIdx < 0 || rowIdx >= EXCEL_MAX_ROWS) {return null;}
  return { row: rowIdx, col: col - 1 };
}

function prefixBP(op: string): number {
  if (op === "@") {return 85;}
  if (op === "+" || op === "-") {return 60;}
  return 0;
}

function unescapeTableIdent(raw: string): string {
  if (!raw.includes("'")) {return raw;}
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 0x27 && i + 1 < raw.length) {
      out += raw[++i]!;
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

function normalizeTableQualifier(raw: string): TableRefQualifier | null {
  const up = raw.trim().toUpperCase();
  if (
    up === "#ALL" ||
    up === "#DATA" ||
    up === "#HEADERS" ||
    up === "#TOTALS" ||
    up === "#THIS ROW"
  ) {
    return up;
  }
  return null;
}

function stripOuterBrackets(s: string): string {
  const t = s.trim();
  if (t.startsWith("[") && t.endsWith("]")) {
    return t.slice(1, -1);
  }
  return t;
}

function splitTopLevelTableParts(inner: string): Array<string> {
  const parts: Array<string> = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charCodeAt(i);
    if (ch === 0x27 && i + 1 < inner.length) {
      i++;
      continue;
    }
    if (ch === 0x5b) {depth++;}
    else if (ch === 0x5d) {depth--;}
    else if (ch === 0x2c && depth === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(inner.slice(start).trim());
  return parts;
}

function splitTopLevelColon(part: string): [string, string] | null {
  let depth = 0;
  for (let i = 0; i < part.length; i++) {
    const ch = part.charCodeAt(i);
    if (ch === 0x27 && i + 1 < part.length) {
      i++;
      continue;
    }
    if (ch === 0x5b) {depth++;}
    else if (ch === 0x5d) {depth--;}
    else if (ch === 0x3a && depth === 0) {
      return [part.slice(0, i).trim(), part.slice(i + 1).trim()];
    }
  }
  return null;
}

function parseTableRefSpec(rawBracket: string): TableRefSpec {
  const inner = rawBracket.slice(1, -1).trim();
  if (inner.length === 0) {
    return { qualifiers: ["#DATA"], colStart: null, colEnd: null };
  }
  // Shorthand [@Col] or [@[Unit Price]] or [@[Col1]:[Col2]] or [@]
  if (inner.startsWith("@")) {
    const rest = inner.slice(1).trim();
    if (rest.length === 0) {
      return { qualifiers: ["#THIS ROW"], colStart: null, colEnd: null };
    }
    const colonPair = splitTopLevelColon(rest);
    if (colonPair) {
      return {
        qualifiers: ["#THIS ROW"],
        colStart: unescapeTableIdent(stripOuterBrackets(colonPair[0])),
        colEnd: unescapeTableIdent(stripOuterBrackets(colonPair[1])),
      };
    }
    return {
      qualifiers: ["#THIS ROW"],
      colStart: unescapeTableIdent(stripOuterBrackets(rest)),
      colEnd: null,
    };
  }

  // Single simple item (no nested brackets, e.g. [Col] or [#Totals])
  if (!inner.includes("[")) {
    const qual = normalizeTableQualifier(inner);
    if (qual) {
      return { qualifiers: [qual], colStart: null, colEnd: null };
    }
    return { qualifiers: ["#DATA"], colStart: unescapeTableIdent(inner), colEnd: null };
  }

  // Compound form: [[#Headers],[Col]], [[Col1]:[Col2]], [[#Data],[Col1]:[Col2]], etc.
  const parts = splitTopLevelTableParts(inner);
  const qualifiers: Array<TableRefQualifier> = [];
  let colStart: string | null = null;
  let colEnd: string | null = null;

  for (const part of parts) {
    if (!part) {continue;}
    if (part.startsWith("@")) {
      qualifiers.push("#THIS ROW");
      const rest = part.slice(1).trim();
      if (rest) {
        const colonPair = splitTopLevelColon(rest);
        if (colonPair) {
          colStart = unescapeTableIdent(stripOuterBrackets(colonPair[0]));
          colEnd = unescapeTableIdent(stripOuterBrackets(colonPair[1]));
        } else {
          colStart = unescapeTableIdent(stripOuterBrackets(rest));
        }
      }
      continue;
    }
    const colonPair = splitTopLevelColon(part);
    if (colonPair) {
      colStart = unescapeTableIdent(stripOuterBrackets(colonPair[0]));
      colEnd = unescapeTableIdent(stripOuterBrackets(colonPair[1]));
      continue;
    }
    const stripped = stripOuterBrackets(part);
    const qual = normalizeTableQualifier(stripped);
    if (qual) {
      qualifiers.push(qual);
    } else {
      colStart = unescapeTableIdent(stripped);
    }
  }

  return {
    qualifiers: qualifiers.length > 0 ? qualifiers : ["#DATA"],
    colStart,
    colEnd,
  };
}

function infixBP(op: string): [number, number] | null {
  switch (op) {
    case "=":
    case "<>":
    case "<":
    case "<=":
    case ">":
    case ">=":
      return [10, 11];
    case "&":
      return [20, 21];
    case "+":
    case "-":
      return [30, 31];
    case "*":
    case "/":
      return [40, 41];
    case "^":
      // Excel exponentiation is LEFT-associative (2^3^2 == 64), and unary binds tighter (-2^2 == 4)
      return [50, 51];
    default:
      return null;
  }
}

interface CursorToken {
  kind: TokenKind;
  text: string;
  num: number;
  boolVal: boolean;
  errCode: FormulaErrorCode;
  sheetEnd: string | undefined;
}

function makeCursorSlot(): CursorToken {
  return {
    kind: "eof",
    text: "",
    num: 0,
    boolVal: false,
    errCode: "#VALUE!",
    sheetEnd: undefined,
  };
}

function assignSheet3D(slot: CursorToken, raw: string): void {
  const colon = raw.indexOf(":");
  slot.kind = "sheetPrefix";
  if (colon > 0 && colon < raw.length - 1) {
    slot.text = raw.slice(0, colon);
    slot.sheetEnd = raw.slice(colon + 1);
  } else {
    slot.text = raw;
    slot.sheetEnd = undefined;
  }
}

/**
 * Single-pass zero-Token-array streaming Pratt parser operating directly on `src`
 * with two reused cursor token slots (`cur` and `next`).
 */
class StreamingParser {
  private readonly src: string;
  private readonly len: number;
  private idx = 0;
  private lastScannedKind: TokenKind = "eof";
  private cur: CursorToken = makeCursorSlot();
  private nxt: CursorToken = makeCursorSlot();
  private depth = 0;
  private readonly maxDepth = 128;

  constructor(src: string) {
    if (src.length > 32_768) {
      throw new Error("Formula exceeds maximum tokenizable length");
    }
    this.src = src;
    this.len = src.length;
    while (this.idx < this.len && src.charCodeAt(this.idx) <= 32) {this.idx++;}
    if (this.idx < this.len && src.charCodeAt(this.idx) === 0x3d) {this.idx++;}
    this.scanInto(this.cur);
    this.scanInto(this.nxt);
  }

  private scanInto(slot: CursorToken): void {
    const src = this.src;
    const len = this.len;
    slot.sheetEnd = undefined;

    while (this.idx < len) {
      const c = src.charCodeAt(this.idx);
      if (c <= 32) {
        while (this.idx < len && src.charCodeAt(this.idx) <= 32) {this.idx++;}
        if (
          this.idx < len &&
          (this.lastScannedKind === "ident" ||
            this.lastScannedKind === "rparen" ||
            this.lastScannedKind === "hash" ||
            this.lastScannedKind === "structRef" ||
            this.lastScannedKind === "num")
        ) {
          slot.kind = "space";
          slot.text = " ";
          this.lastScannedKind = "space";
          return;
        }
        continue;
      }

      // Double-quoted string "..."
      if (c === 0x22) {
        this.idx++;
        const firstSegStart = this.idx;
        let out = "";
        let hasEscapes = false;
        let closed = false;
        while (this.idx < len) {
          const ch = src.charCodeAt(this.idx);
          if (ch === 0x22) {
            if (this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x22) {
              if (!hasEscapes) {
                out = src.slice(firstSegStart, this.idx);
                hasEscapes = true;
              }
              out += '"';
              this.idx += 2;
              const nextSegStart = this.idx;
              while (this.idx < len && src.charCodeAt(this.idx) !== 0x22) {this.idx++;}
              out += src.slice(nextSegStart, this.idx);
              continue;
            }
            if (!hasEscapes) {
              out = src.slice(firstSegStart, this.idx);
            }
            this.idx++;
            closed = true;
            break;
          }
          this.idx++;
        }
        if (!closed) {
          throw new Error("Unterminated string literal in formula");
        }
        slot.kind = "str";
        slot.text = out;
        this.lastScannedKind = "str";
        return;
      }

      // Quoted sheet name '...'! or 'A:B'!
      if (c === 0x27) {
        this.idx++;
        const firstSegStart = this.idx;
        let name = "";
        let hasEscapes = false;
        let closed = false;
        while (this.idx < len) {
          const ch = src.charCodeAt(this.idx);
          if (ch === 0x27) {
            if (this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x27) {
              if (!hasEscapes) {
                name = src.slice(firstSegStart, this.idx);
                hasEscapes = true;
              }
              name += "'";
              this.idx += 2;
              const nextSegStart = this.idx;
              while (this.idx < len && src.charCodeAt(this.idx) !== 0x27) {this.idx++;}
              name += src.slice(nextSegStart, this.idx);
              continue;
            }
            if (!hasEscapes) {
              name = src.slice(firstSegStart, this.idx);
            }
            this.idx++;
            closed = true;
            break;
          }
          this.idx++;
        }
        if (!closed) {
          throw new Error("Unterminated quoted sheet name in formula");
        }
        while (this.idx < len && src.charCodeAt(this.idx) <= 32) {this.idx++;}
        if (this.idx < len && src.charCodeAt(this.idx) === 0x21) {
          this.idx++;
          assignSheet3D(slot, name);
          this.lastScannedKind = "sheetPrefix";
        } else {
          slot.kind = "ident";
          slot.text = name;
          this.lastScannedKind = "ident";
        }
        return;
      }

      // Postfix spill '#' vs Error literal #DIV/0!, #SPILL!, #CALC!, #N/A...
      if (c === 0x23) {
        const nextCh = this.idx + 1 < len ? src.charCodeAt(this.idx + 1) : 0;
        const startsAlpha = (nextCh >= 65 && nextCh <= 90) || (nextCh >= 97 && nextCh <= 122);
        if (
          this.lastScannedKind === "ident" ||
          this.lastScannedKind === "rparen" ||
          !startsAlpha
        ) {
          slot.kind = "hash";
          slot.text = "#";
          this.idx++;
          this.lastScannedKind = "hash";
          return;
        }
        const start = this.idx++;
        while (this.idx < len) {
          const ch = src.charCodeAt(this.idx);
          if (
            (ch >= 65 && ch <= 90) ||
            (ch >= 97 && ch <= 122) ||
            (ch >= 48 && ch <= 57) ||
            ch === 0x2f ||
            ch === 0x5f
          ) {
            this.idx++;
          } else if (ch === 0x21 || ch === 0x3f) {
            this.idx++;
            break;
          } else {
            break;
          }
        }
        const rawErr = src.slice(start, this.idx);
        slot.kind = "err";
        slot.text = rawErr;
        slot.errCode = normalizeErrCode(rawErr);
        this.lastScannedKind = "err";
        return;
      }

      // Trim-ref operators '.:.' and '.:' (check before number literal '.5')
      if (c === 0x2e && this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x3a) {
        slot.kind = "colon";
        if (this.idx + 2 < len && src.charCodeAt(this.idx + 2) === 0x2e) {
          slot.text = ".:.";
          this.idx += 3;
        } else {
          slot.text = ".:";
          this.idx += 2;
        }
        this.lastScannedKind = "colon";
        return;
      }

      // Number literal
      if (
        (c >= 48 && c <= 57) ||
        (c === 0x2e && this.idx + 1 < len && src.charCodeAt(this.idx + 1) >= 48 && src.charCodeAt(this.idx + 1) <= 57)
      ) {
        const start = this.idx;
        let seenDot = c === 0x2e;
        this.idx++;
        while (this.idx < len) {
          const ch = src.charCodeAt(this.idx);
          if (ch >= 48 && ch <= 57) {
            this.idx++;
          } else if (ch === 0x2e && !seenDot && !(this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x3a)) {
            seenDot = true;
            this.idx++;
          } else if (ch === 0x45 || ch === 0x65) {
            const nextCh = this.idx + 1 < len ? src.charCodeAt(this.idx + 1) : 0;
            if ((nextCh >= 48 && nextCh <= 57) || nextCh === 0x2b || nextCh === 0x2d) {
              this.idx++;
              if (src.charCodeAt(this.idx) === 0x2b || src.charCodeAt(this.idx) === 0x2d) {
                this.idx++;
              }
              while (this.idx < len && src.charCodeAt(this.idx) >= 48 && src.charCodeAt(this.idx) <= 57) {
                this.idx++;
              }
            } else {
              break;
            }
          } else {
            break;
          }
        }
        const raw = src.slice(start, this.idx);
        slot.kind = "num";
        slot.text = raw;
        slot.num = Number(raw);
        this.lastScannedKind = "num";
        return;
      }

      // Punctuation & operators
      if (c === 0x28) {
        slot.kind = "lparen";
        slot.text = "(";
        this.idx++;
        this.lastScannedKind = "lparen";
        return;
      }
      if (c === 0x29) {
        slot.kind = "rparen";
        slot.text = ")";
        this.idx++;
        this.lastScannedKind = "rparen";
        return;
      }
      if (c === 0x7b) {
        slot.kind = "lbrace";
        slot.text = "{";
        this.idx++;
        this.lastScannedKind = "lbrace";
        return;
      }
      if (c === 0x7d) {
        slot.kind = "rbrace";
        slot.text = "}";
        this.idx++;
        this.lastScannedKind = "rbrace";
        return;
      }
      if (c === 0x2c) {
        slot.kind = "comma";
        slot.text = ",";
        this.idx++;
        this.lastScannedKind = "comma";
        return;
      }
      if (c === 0x3b) {
        slot.kind = "semi";
        slot.text = ";";
        this.idx++;
        this.lastScannedKind = "semi";
        return;
      }
      if (c === 0x3a) {
        slot.kind = "colon";
        if (this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x2e) {
          slot.text = ":.";
          this.idx += 2;
        } else {
          slot.text = ":";
          this.idx++;
        }
        this.lastScannedKind = "colon";
        return;
      }
      if (c === 0x3c) {
        const n = this.idx + 1 < len ? src.charCodeAt(this.idx + 1) : 0;
        slot.kind = "op";
        if (n === 0x3d) {
          slot.text = "<=";
          this.idx += 2;
        } else if (n === 0x3e) {
          slot.text = "<>";
          this.idx += 2;
        } else {
          slot.text = "<";
          this.idx++;
        }
        this.lastScannedKind = "op";
        return;
      }
      if (c === 0x3e) {
        const n = this.idx + 1 < len ? src.charCodeAt(this.idx + 1) : 0;
        slot.kind = "op";
        if (n === 0x3d) {
          slot.text = ">=";
          this.idx += 2;
        } else {
          slot.text = ">";
          this.idx++;
        }
        this.lastScannedKind = "op";
        return;
      }
      if (c === 0x5b) {
        const start = this.idx++;
        let depth = 1;
        while (this.idx < len && depth > 0) {
          const ch = src.charCodeAt(this.idx);
          if (ch === 0x27 && this.idx + 1 < len) {
            this.idx += 2;
            continue;
          }
          if (ch === 0x5b) {depth++;}
          else if (ch === 0x5d) {depth--;}
          this.idx++;
        }
        if (depth !== 0) {
          throw new Error("Unterminated structured reference '[...]' in formula");
        }
        slot.kind = "structRef";
        slot.text = src.slice(start, this.idx);
        this.lastScannedKind = "structRef";
        return;
      }
      if (
        c === 0x3d ||
        c === 0x2b ||
        c === 0x2d ||
        c === 0x2a ||
        c === 0x2f ||
        c === 0x5e ||
        c === 0x26 ||
        c === 0x25 ||
        c === 0x40
      ) {
        slot.kind = "op";
        slot.text = src[this.idx]!;
        this.idx++;
        this.lastScannedKind = "op";
        return;
      }

      // Identifier, CellRef, Unquoted Sheet Prefix Sheet1!, Sheet1:Sheet3!
      if (c === 0x24 || c === 0x5f || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c >= 0x80) {
        const start = this.idx;
        this.idx++;
        while (this.idx < len) {
          const ch = src.charCodeAt(this.idx);
          if (
            ch === 0x24 ||
            ch === 0x5f ||
            (ch === 0x2e && !(this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x3a)) ||
            (ch >= 65 && ch <= 90) ||
            (ch >= 97 && ch <= 122) ||
            (ch >= 48 && ch <= 57) ||
            ch >= 0x80
          ) {
            this.idx++;
          } else {
            break;
          }
        }

        if (this.idx < len && src.charCodeAt(this.idx) === 0x3a && !(this.idx + 1 < len && src.charCodeAt(this.idx + 1) === 0x2e)) {
          let j = this.idx + 1;
          while (j < len) {
            const ch = src.charCodeAt(j);
            if (
              ch === 0x5f ||
              ch === 0x2e ||
              (ch >= 65 && ch <= 90) ||
              (ch >= 97 && ch <= 122) ||
              (ch >= 48 && ch <= 57) ||
              ch >= 0x80
            ) {
              j++;
            } else {
              break;
            }
          }
          if (j < len && src.charCodeAt(j) === 0x21) {
            slot.kind = "sheetPrefix";
            slot.text = src.slice(start, this.idx);
            slot.sheetEnd = src.slice(this.idx + 1, j);
            this.idx = j + 1;
            this.lastScannedKind = "sheetPrefix";
            return;
          }
        }

        if (this.idx < len && src.charCodeAt(this.idx) === 0x21) {
          slot.kind = "sheetPrefix";
          slot.text = src.slice(start, this.idx);
          slot.sheetEnd = undefined;
          this.idx++;
          this.lastScannedKind = "sheetPrefix";
          return;
        }

        const word = src.slice(start, this.idx);
        let look = this.idx;
        while (look < len && src.charCodeAt(look) <= 32) {look++;}
        if (
          (word.length === 4 && (word === "TRUE" || word === "true" || word.toUpperCase() === "TRUE")) &&
          (look >= len || src.charCodeAt(look) !== 0x28)
        ) {
          slot.kind = "bool";
          slot.text = "TRUE";
          slot.boolVal = true;
          this.lastScannedKind = "bool";
          return;
        }
        if (
          (word.length === 5 && (word === "FALSE" || word === "false" || word.toUpperCase() === "FALSE")) &&
          (look >= len || src.charCodeAt(look) !== 0x28)
        ) {
          slot.kind = "bool";
          slot.text = "FALSE";
          slot.boolVal = false;
          this.lastScannedKind = "bool";
          return;
        }
        slot.kind = "ident";
        slot.text = word;
        this.lastScannedKind = "ident";
        return;
      }

      throw new Error(`Unexpected character '${src[this.idx]!}' at position ${this.idx} in formula`);
    }

    slot.kind = "eof";
    slot.text = "";
    this.lastScannedKind = "eof";
  }

  private advance(): void {
    if (this.cur.kind === "eof") {return;}
    const tmp = this.cur;
    this.cur = this.nxt;
    this.nxt = tmp;
    this.scanInto(this.nxt);
  }

  private peekKind(): TokenKind {
    return this.cur.kind;
  }

  private peekNextKind(): TokenKind {
    return this.nxt.kind;
  }

  private skipSpaces(): void {
    while (this.cur.kind === "space") {this.advance();}
  }

  private isRefProducingAST(ast: FormulaAST): boolean {
    switch (ast.type) {
      case "cell":
      case "range":
      case "name":
      case "tableRef":
      case "call":
      case "invoke":
      case "spill":
      case "union":
        return true;
      case "binary":
        return ast.op === ":" || ast.op === " ";
      default:
        return false;
    }
  }

  private canFollowSpaceAsIntersect(): boolean {
    const k = this.cur.kind;
    if (k === "ident" || k === "lparen" || k === "sheetPrefix" || k === "structRef") {
      return true;
    }
    if (k === "num" && this.nxt.kind === "colon") {
      return true;
    }
    return false;
  }

  isEmpty(): boolean {
    return this.cur.kind === "eof";
  }

  parseExpr(minBP: number): FormulaAST {
    if (++this.depth > this.maxDepth) {
      throw new Error("Formula nesting depth exceeded limit");
    }
    try {
      let left = this.parsePrefix();

      for (;;) {
        const k = this.cur.kind;
        if (k === "eof") {break;}

        // Postfix spill range '#' (bp 95)
        if (k === "hash") {
          if (95 < minBP) {break;}
          this.advance();
          left = { type: "spill", target: left };
          continue;
        }

        // Immediate call/lambda invocation `expr(arg1, ...)` (bp 92)
        if (k === "lparen") {
          if (92 < minBP) {break;}
          const args = this.parseArgList("LAMBDA");
          left = { type: "invoke", callee: left, args };
          continue;
        }

        // Range operator ':' and trim-ref operators '.:', ':.', '.:.' (bp 90/91)
        if (k === "colon") {
          if (90 < minBP) {break;}
          const trimMode = trimModeFromColonText(this.cur.text);
          this.advance();
          const right = this.parseExpr(91);
          left = this.combineRange(left, right, trimMode);
          continue;
        }

        // Intersection operator ' ' (bp 80/81) only if both sides are reference-producing
        if (k === "space") {
          if (80 < minBP) {
            break;
          }
          while (this.cur.kind === "space") {this.advance();}
          if (!this.isRefProducingAST(left) || !this.canFollowSpaceAsIntersect()) {
            continue;
          }
          const right = this.parseExpr(81);
          left = { type: "binary", op: " ", left, right };
          continue;
        }

        // Postfix '%' (bp 70)
        if (k === "op" && this.cur.text === "%") {
          if (70 < minBP) {break;}
          this.advance();
          left = { type: "percent", arg: left };
          continue;
        }

        // Standard infix binary operators
        if (k === "op") {
          const bp = infixBP(this.cur.text);
          if (!bp) {break;}
          const [lBP, rBP] = bp;
          if (lBP < minBP) {break;}
          const opText = this.cur.text as BinaryOp;
          this.advance();
          const right = this.parseExpr(rBP);
          left = { type: "binary", op: opText, left, right };
          continue;
        }

        break;
      }

      return left;
    } finally {
      this.depth--;
    }
  }

  private parsePrefix(): FormulaAST {
    this.skipSpaces();
    const k = this.cur.kind;

    if (k === "num") {
      const nVal = this.cur.num;
      this.advance();
      // Full-row range N:M (e.g. 1:5 or 1:.100)
      if (this.cur.kind === "colon") {
        const trimMode = trimModeFromColonText(this.cur.text);
        const n1 = Math.trunc(nVal) - 1;
        if (n1 >= 0 && n1 < EXCEL_MAX_ROWS && (this.nxt.kind === "num" || this.nxt.kind === "ident")) {
          const n2 =
            this.nxt.kind === "num"
              ? Math.trunc(this.nxt.num) - 1
              : rowDigitsToZeroBased(this.nxt.text);
          if (n2 !== null && n2 >= 0 && n2 < EXCEL_MAX_ROWS) {
            this.advance(); // ':'
            this.advance(); // M
            return makeRangeNode(
              Math.min(n1, n2),
              0,
              Math.max(n1, n2),
              EXCEL_MAX_COLS - 1,
              undefined,
              trimMode,
            );
          }
        }
      }
      return { type: "lit", val: numVal(nVal) };
    }

    if (k === "str") {
      const txt = this.cur.text;
      this.advance();
      return { type: "lit", val: strVal(txt) };
    }

    if (k === "bool") {
      const bv = this.cur.boolVal;
      this.advance();
      return { type: "lit", val: boolVal(bv) };
    }

    if (k === "err") {
      const ec = this.cur.errCode;
      this.advance();
      return { type: "lit", val: errVal(ec) };
    }

    if (k === "op" && (this.cur.text === "+" || this.cur.text === "-" || this.cur.text === "@")) {
      const op = this.cur.text;
      this.advance();
      const arg = this.parseExpr(prefixBP(op));
      return { type: "unary", op, arg };
    }

    if (k === "structRef") {
      const raw = this.cur.text;
      this.advance();
      return { type: "tableRef", tableName: null, spec: parseTableRefSpec(raw) };
    }

    if (k === "lparen") {
      this.advance();
      const inner = this.parseExpr(0);
      this.skipSpaces();
      if (this.cur.kind === "comma") {
        const items: Array<FormulaAST> = [inner];
        while (this.cur.kind === "comma") {
          this.advance();
          items.push(this.parseExpr(0));
          this.skipSpaces();
        }
        if (this.cur.kind !== "rparen") {
          throw new Error("Missing closing parenthesis ')' in formula");
        }
        this.advance();
        return { type: "union", items };
      }
      if (this.cur.kind !== "rparen") {
        throw new Error("Missing closing parenthesis ')' in formula");
      }
      this.advance();
      return inner;
    }

    if (k === "lbrace") {
      return this.parseArrayLiteral();
    }

    if (k === "sheetPrefix") {
      const sheetRef: ParsedSheetRef = { sheetStart: this.cur.text };
      if (this.cur.sheetEnd !== undefined) {
        sheetRef.sheetEnd = this.cur.sheetEnd;
      }
      this.advance();
      return this.parsePostSheetRef(sheetRef);
    }

    if (k === "ident") {
      const ident = this.cur.text;
      this.advance();
      if (this.cur.kind === "structRef") {
        const raw = this.cur.text;
        this.advance();
        return { type: "tableRef", tableName: ident, spec: parseTableRefSpec(raw) };
      }
      if (this.cur.kind === "lparen") {
        const upFn = ident.toUpperCase();
        const args = this.parseArgList(upFn);
        return { type: "call", fn: upFn, args };
      }
      // Full-col range A:C or $A:$C or full-row range $1:$5 (including trim-ref variants)
      if (this.cur.kind === "colon") {
        const trimMode = trimModeFromColonText(this.cur.text);
        const c1 = colLettersToZeroBased(ident);
        if (c1 !== null && this.nxt.kind === "ident") {
          const c2 = colLettersToZeroBased(this.nxt.text);
          if (c2 !== null && tryParseCellRefIdent(this.nxt.text) === null) {
            this.advance(); // ':'
            this.advance(); // second col
            return makeRangeNode(
              0,
              Math.min(c1, c2),
              EXCEL_MAX_ROWS - 1,
              Math.max(c1, c2),
              undefined,
              trimMode,
            );
          }
        }
        const r1 = rowDigitsToZeroBased(ident);
        if (r1 !== null && (this.nxt.kind === "ident" || this.nxt.kind === "num")) {
          const r2 =
            this.nxt.kind === "num"
              ? Math.trunc(this.nxt.num) - 1
              : rowDigitsToZeroBased(this.nxt.text);
          if (r2 !== null && r2 >= 0 && r2 < EXCEL_MAX_ROWS) {
            this.advance(); // ':'
            this.advance(); // second row
            return makeRangeNode(
              Math.min(r1, r2),
              0,
              Math.max(r1, r2),
              EXCEL_MAX_COLS - 1,
              undefined,
              trimMode,
            );
          }
        }
      }
      const cell = tryParseCellRefIdent(ident);
      if (cell) {
        return { type: "cell", row: cell.row, col: cell.col };
      }
      return { type: "name", name: ident };
    }

    throw new Error(`Unexpected token '${this.cur.text || this.cur.kind}' in formula`);
  }

  private parsePostSheetRef(sheet: ParsedSheetRef): FormulaAST {
    if (this.peekKind() === "ident") {
      const ident = this.cur.text;
      this.advance();
      if (this.peekKind() === "colon") {
        const trimMode = trimModeFromColonText(this.cur.text);
        const c1 = colLettersToZeroBased(ident);
        if (c1 !== null && this.peekNextKind() === "ident" && tryParseCellRefIdent(this.nxt.text) === null) {
          const c2 = colLettersToZeroBased(this.nxt.text);
          if (c2 !== null) {
            this.advance();
            this.advance();
            return makeRangeNode(
              0,
              Math.min(c1, c2),
              EXCEL_MAX_ROWS - 1,
              Math.max(c1, c2),
              sheet,
              trimMode,
            );
          }
        }
        const r1 = rowDigitsToZeroBased(ident);
        if (r1 !== null && (this.peekNextKind() === "ident" || this.peekNextKind() === "num")) {
          const r2 =
            this.peekNextKind() === "num"
              ? Math.trunc(this.nxt.num) - 1
              : rowDigitsToZeroBased(this.nxt.text);
          if (r2 !== null && r2 >= 0 && r2 < EXCEL_MAX_ROWS) {
            this.advance();
            this.advance();
            return makeRangeNode(
              Math.min(r1, r2),
              0,
              Math.max(r1, r2),
              EXCEL_MAX_COLS - 1,
              sheet,
              trimMode,
            );
          }
        }
      }
      const cell = tryParseCellRefIdent(ident);
      if (cell) {
        return { type: "cell", sheet, row: cell.row, col: cell.col };
      }
      return { type: "name", name: ident, sheet };
    }
    if (this.peekKind() === "num" && this.peekNextKind() === "colon") {
      const n1 = Math.trunc(this.cur.num) - 1;
      this.advance(); // num
      const trimMode = trimModeFromColonText(this.cur.text);
      this.advance(); // ':'
      if (n1 >= 0 && n1 < EXCEL_MAX_ROWS && (this.peekKind() === "num" || this.peekKind() === "ident")) {
        const n2 =
          this.peekKind() === "num"
            ? Math.trunc(this.cur.num) - 1
            : rowDigitsToZeroBased(this.cur.text);
        if (n2 !== null && n2 >= 0 && n2 < EXCEL_MAX_ROWS) {
          this.advance();
          return makeRangeNode(
            Math.min(n1, n2),
            0,
            Math.max(n1, n2),
            EXCEL_MAX_COLS - 1,
            sheet,
            trimMode,
          );
        }
      }
    }
    throw new Error(`Expected cell or range reference after '${sheet.sheetStart}!'`);
  }

  private parseArgList(fnLabel: string): Array<FormulaAST> {
    this.advance(); // consume '('
    const args: Array<FormulaAST> = [];
    this.skipSpaces();
    if (this.peekKind() === "rparen") {
      this.advance();
      return args;
    }
    for (;;) {
      this.skipSpaces();
      if (this.peekKind() === "comma" || this.peekKind() === "rparen") {
        args.push({ type: "lit", val: EMPTY_VAL });
      } else {
        args.push(this.parseExpr(0));
      }
      this.skipSpaces();
      if (this.peekKind() === "comma") {
        this.advance();
        continue;
      }
      if (this.peekKind() === "rparen") {
        this.advance();
        break;
      }
      throw new Error(`Expected ',' or ')' in call to ${fnLabel}`);
    }
    return args;
  }

  private parseArrayLiteral(): FormulaAST {
    this.advance(); // consume '{'
    const rows: Array<Array<FormulaAST>> = [];
    let currentRow: Array<FormulaAST> = [];
    for (;;) {
      this.skipSpaces();
      if (this.peekKind() === "rbrace") {
        this.advance();
        if (currentRow.length > 0) {rows.push(currentRow);}
        break;
      }
      currentRow.push(this.parseExpr(0));
      this.skipSpaces();
      if (this.peekKind() === "comma") {
        this.advance();
      } else if (this.peekKind() === "semi") {
        this.advance();
        rows.push(currentRow);
        currentRow = [];
      } else if (this.peekKind() === "rbrace") {
        this.advance();
        rows.push(currentRow);
        break;
      } else {
        throw new Error("Malformed array literal '{...}' in formula");
      }
    }
    return { type: "array", rows };
  }

  private combineRange(left: FormulaAST, right: FormulaAST, trimMode?: TrimMode): FormulaAST {
    if (left.type === "cell" && right.type === "cell") {
      const sheet = left.sheet ?? right.sheet;
      const rMin = Math.min(left.row, right.row);
      const cMin = Math.min(left.col, right.col);
      const rMax = Math.max(left.row, right.row);
      const cMax = Math.max(left.col, right.col);
      return makeRangeNode(rMin, cMin, rMax, cMax, sheet, trimMode);
    }
    if (trimMode !== undefined) {
      return { type: "binary", op: ":", left, right, trimMode };
    }
    return { type: "binary", op: ":", left, right };
  }

  expectEOF(): void {
    this.skipSpaces();
    if (this.cur.kind !== "eof") {
      throw new Error(`Unexpected trailing token '${this.cur.text}' in formula`);
    }
  }
}

export function parseFormulaAST(src: string): FormulaAST {
  const parser = new StreamingParser(src);
  if (parser.isEmpty()) {
    return { type: "lit", val: EMPTY_VAL };
  }
  const ast = parser.parseExpr(0);
  parser.expectEOF();
  return ast;
}
