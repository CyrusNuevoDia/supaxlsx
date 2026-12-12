import type { FormulaErrorCode } from "./types";

export type TokenKind =
  | "num"
  | "str"
  | "bool"
  | "err"
  | "ident"
  | "sheetPrefix"
  | "structRef"
  | "op"
  | "lparen"
  | "rparen"
  | "lbrace"
  | "rbrace"
  | "comma"
  | "semi"
  | "colon"
  | "hash"
  | "space"
  | "eof";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly num?: number;
  readonly boolVal?: boolean;
  readonly errCode?: FormulaErrorCode;
  readonly sheetEnd?: string;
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

interface Sheet3DSplit {
  s0: string;
  s1?: string;
}

function splitSheet3D(raw: string): Sheet3DSplit {
  // Handle optional Sheet1:Sheet3
  const colon = raw.indexOf(":");
  if (colon > 0 && colon < raw.length - 1) {
    return { s0: raw.slice(0, colon), s1: raw.slice(colon + 1) };
  }
  return { s0: raw };
}

export function tokenizeFormula(src: string): Array<Token> {
  if (src.length > 32_768) {
    throw new Error("Formula exceeds maximum tokenizable length");
  }
  const tokens: Array<Token> = [];
  let i = 0;
  const len = src.length;
  while (i < len && src.charCodeAt(i) <= 32) {i++;}
  if (i < len && src.charCodeAt(i) === 0x3d) {i++;} // leading '='

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c <= 32) {
      while (i < len && src.charCodeAt(i) <= 32) {i++;}
      // Preserve single space token only when adjacent to operands for intersection check
      if (tokens.length > 0 && i < len) {
        const prev = tokens.at(-1)!.kind;
        if (prev === "ident" || prev === "rparen" || prev === "hash" || prev === "structRef" || prev === "num") {
          tokens.push({ kind: "space", text: " " });
        }
      }
      continue;
    }

    // Double-quoted string "..."
    if (c === 0x22) {
      i++;
      let out = "";
      let closed = false;
      while (i < len) {
        const ch = src.charCodeAt(i);
        if (ch === 0x22) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 0x22) {
            out += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        out += src[i]!;
        i++;
      }
      if (!closed) {
        throw new Error("Unterminated string literal in formula");
      }
      tokens.push({ kind: "str", text: out });
      continue;
    }

    // Quoted sheet name '...'! or 'A:B'!
    if (c === 0x27) {
      i++;
      let name = "";
      let closed = false;
      while (i < len) {
        const ch = src.charCodeAt(i);
        if (ch === 0x27) {
          if (i + 1 < len && src.charCodeAt(i + 1) === 0x27) {
            name += "'";
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        name += src[i]!;
        i++;
      }
      if (!closed) {
        throw new Error("Unterminated quoted sheet name in formula");
      }
      while (i < len && src.charCodeAt(i) <= 32) {i++;}
      if (i < len && src.charCodeAt(i) === 0x21) {
        i++;
        const s3d = splitSheet3D(name);
        tokens.push({ kind: "sheetPrefix", text: s3d.s0, sheetEnd: s3d.s1 });
      } else {
        tokens.push({ kind: "ident", text: name });
      }
      continue;
    }

    // Postfix spill operator '#' vs Error literal (#DIV/0!, #N/A, #SPILL!, #CALC!, ...)
    if (c === 0x23) {
      const prevKind = tokens.at(-1)?.kind;
      const nextCh = i + 1 < len ? src.charCodeAt(i + 1) : 0;
      const startsAlpha = (nextCh >= 65 && nextCh <= 90) || (nextCh >= 97 && nextCh <= 122);
      if (prevKind === "ident" || prevKind === "rparen" || !startsAlpha) {
        tokens.push({ kind: "hash", text: "#" });
        i++;
        continue;
      }
      const start = i++;
      while (i < len) {
        const ch = src.charCodeAt(i);
        if (
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          (ch >= 48 && ch <= 57) ||
          ch === 0x2f ||
          ch === 0x5f
        ) {
          i++;
        } else if (ch === 0x21 || ch === 0x3f) {
          i++;
          break;
        } else {
          break;
        }
      }
      const rawErr = src.slice(start, i);
      tokens.push({ kind: "err", text: rawErr, errCode: normalizeErrCode(rawErr) });
      continue;
    }

    // Trim-ref operators '.:.' and '.:' (check before number literal '.5')
    if (c === 0x2e && i + 1 < len && src.charCodeAt(i + 1) === 0x3a) {
      if (i + 2 < len && src.charCodeAt(i + 2) === 0x2e) {
        tokens.push({ kind: "colon", text: ".:." });
        i += 3;
      } else {
        tokens.push({ kind: "colon", text: ".:" });
        i += 2;
      }
      continue;
    }

    // Number literal
    if ((c >= 48 && c <= 57) || (c === 0x2e && i + 1 < len && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      const start = i;
      let seenDot = c === 0x2e;
      i++;
      while (i < len) {
        const ch = src.charCodeAt(i);
        if (ch >= 48 && ch <= 57) {
          i++;
        } else if (ch === 0x2e && !seenDot && !(i + 1 < len && src.charCodeAt(i + 1) === 0x3a)) {
          seenDot = true;
          i++;
        } else if (ch === 0x45 || ch === 0x65) {
          // Exponent
          const next = i + 1 < len ? src.charCodeAt(i + 1) : 0;
          if ((next >= 48 && next <= 57) || next === 0x2b || next === 0x2d) {
            i++;
            if (src.charCodeAt(i) === 0x2b || src.charCodeAt(i) === 0x2d) {i++;}
            while (i < len && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) {i++;}
          } else {
            break;
          }
        } else {
          break;
        }
      }
      const raw = src.slice(start, i);
      tokens.push({ kind: "num", text: raw, num: Number(raw) });
      continue;
    }

    // Punctuation & multi-char operators
    if (c === 0x28) {
      tokens.push({ kind: "lparen", text: "(" });
      i++;
      continue;
    }
    if (c === 0x29) {
      tokens.push({ kind: "rparen", text: ")" });
      i++;
      continue;
    }
    if (c === 0x7b) {
      tokens.push({ kind: "lbrace", text: "{" });
      i++;
      continue;
    }
    if (c === 0x7d) {
      tokens.push({ kind: "rbrace", text: "}" });
      i++;
      continue;
    }
    if (c === 0x2c) {
      tokens.push({ kind: "comma", text: "," });
      i++;
      continue;
    }
    if (c === 0x3b) {
      tokens.push({ kind: "semi", text: ";" });
      i++;
      continue;
    }
    if (c === 0x3a) {
      if (i + 1 < len && src.charCodeAt(i + 1) === 0x2e) {
        tokens.push({ kind: "colon", text: ":." });
        i += 2;
      } else {
        tokens.push({ kind: "colon", text: ":" });
        i++;
      }
      continue;
    }

    if (c === 0x3c) {
      // <, <=, <>
      const n = i + 1 < len ? src.charCodeAt(i + 1) : 0;
      if (n === 0x3d) {
        tokens.push({ kind: "op", text: "<=" });
        i += 2;
      } else if (n === 0x3e) {
        tokens.push({ kind: "op", text: "<>" });
        i += 2;
      } else {
        tokens.push({ kind: "op", text: "<" });
        i++;
      }
      continue;
    }
    if (c === 0x3e) {
      // >, >=
      const n = i + 1 < len ? src.charCodeAt(i + 1) : 0;
      if (n === 0x3d) {
        tokens.push({ kind: "op", text: ">=" });
        i += 2;
      } else {
        tokens.push({ kind: "op", text: ">" });
        i++;
      }
      continue;
    }
    if (c === 0x5b) {
      // Structured table reference '[...]' with balanced nested brackets and '\'' escapes
      const start = i++;
      let depth = 1;
      while (i < len && depth > 0) {
        const ch = src.charCodeAt(i);
        if (ch === 0x27 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === 0x5b) {depth++;}
        else if (ch === 0x5d) {depth--;}
        i++;
      }
      if (depth !== 0) {
        throw new Error("Unterminated structured reference '[...]' in formula");
      }
      tokens.push({ kind: "structRef", text: src.slice(start, i) });
      continue;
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
      tokens.push({ kind: "op", text: src[i]! });
      i++;
      continue;
    }

    // Identifier, CellRef, Unquoted Sheet Prefix Sheet1!, Sheet1:Sheet3!
    if (
      c === 0x24 ||
      c === 0x5f ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c >= 0x80
    ) {
      const start = i;
      i++;
      while (i < len) {
        const ch = src.charCodeAt(i);
        if (
          ch === 0x24 ||
          ch === 0x5f ||
          (ch === 0x2e && !(i + 1 < len && src.charCodeAt(i + 1) === 0x3a)) ||
          (ch >= 65 && ch <= 90) ||
          (ch >= 97 && ch <= 122) ||
          (ch >= 48 && ch <= 57) ||
          ch >= 0x80
        ) {
          i++;
        } else {
          break;
        }
      }

      // Check 3D unquoted sheet ref Sheet1:Sheet3!
      if (i < len && src.charCodeAt(i) === 0x3a && !(i + 1 < len && src.charCodeAt(i + 1) === 0x2e)) {
        let j = i + 1;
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
          const s0 = src.slice(start, i);
          const s1 = src.slice(i + 1, j);
          i = j + 1;
          tokens.push({ kind: "sheetPrefix", text: s0, sheetEnd: s1 });
          continue;
        }
      }

      if (i < len && src.charCodeAt(i) === 0x21) {
        const sheetName = src.slice(start, i);
        i++;
        tokens.push({ kind: "sheetPrefix", text: sheetName });
        continue;
      }

      const word = src.slice(start, i);
      const up = word.toUpperCase();
      // TRUE / FALSE literals only if NOT followed by '('
      let look = i;
      while (look < len && src.charCodeAt(look) <= 32) {look++;}
      if ((up === "TRUE" || up === "FALSE") && (look >= len || src.charCodeAt(look) !== 0x28)) {
        tokens.push({ kind: "bool", text: up, boolVal: up === "TRUE" });
      } else {
        tokens.push({ kind: "ident", text: word });
      }
      continue;
    }

    throw new Error(`Unexpected character '${src[i]!}' at position ${i} in formula`);
  }

  tokens.push({ kind: "eof", text: "" });
  return tokens;
}
