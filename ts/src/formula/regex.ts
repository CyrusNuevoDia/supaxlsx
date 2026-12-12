import { evalNumArg, evalStrArg } from "./functions";
import type { EvalContext } from "./functions";
import { MAX_ARRAY_CELLS, arrVal, boolVal, errVal, strVal } from "./types";
import type { ErrorVal, FormulaAST, FormulaScalar, FormulaValue } from "./types";

const MAX_REGEX_LEN = 4096;
const MAX_REGEX_CACHE_ENTRIES = 512;
const REGEX_CACHE = new Map<string, RegExp | ErrorVal>();

/**
 * Structural ReDoS guard: detects nested quantifiers (e.g. `(a+)+`, `(a*)*`, `([a-z]+)+`, `(a|a)+`)
 * that can trigger exponential backtracking in JS's backtracking RegExp engine.
 */
function hasCatastrophicQuantifier(pattern: string): boolean {
  if (pattern.length > MAX_REGEX_LEN) {return true;}

  // Stack tracks for each open group whether it contains any repeating quantifier
  const groupHasRepeat: Array<boolean> = [];
  let inCharClass = false;
  let i = 0;
  const len = pattern.length;

  const isQuantifierAt = (pos: number): { isRepeat: boolean; end: number } | null => {
    if (pos >= len) {return null;}
    const ch = pattern[pos]!;
    if (ch === "+" || ch === "*") {
      let end = pos + 1;
      if (end < len && pattern[end] === "?") {end++;}
      return { isRepeat: true, end };
    }
    if (ch === "?") {
      let end = pos + 1;
      if (end < len && pattern[end] === "?") {end++;}
      return { isRepeat: false, end };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(pos));
      if (m) {
        const min = Number(m[1]);
        const maxStr = m[2];
        const isRepeat = maxStr === undefined ? min > 1 : maxStr === "" || Number(maxStr) > 1;
        return { isRepeat, end: pos + m[0].length };
      }
    }
    return null;
  };

  while (i < len) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i += 2;
      const q = isQuantifierAt(i);
      if (q) {
        if (q.isRepeat && groupHasRepeat.length > 0) {
          groupHasRepeat[groupHasRepeat.length - 1] = true;
        }
        i = q.end;
      }
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        i++;
        const q = isQuantifierAt(i);
        if (q) {
          if (q.isRepeat && groupHasRepeat.length > 0) {
            groupHasRepeat[groupHasRepeat.length - 1] = true;
          }
          i = q.end;
        }
        continue;
      }
      i++;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i++;
      continue;
    }
    if (ch === "(") {
      groupHasRepeat.push(false);
      i++;
      continue;
    }
    if (ch === ")") {
      const innerHadRepeat = groupHasRepeat.pop() ?? false;
      i++;
      const q = isQuantifierAt(i);
      if (q) {
        if (q.isRepeat) {
          if (innerHadRepeat) {return true;}
          if (groupHasRepeat.length > 0) {
            groupHasRepeat[groupHasRepeat.length - 1] = true;
          }
        }
        i = q.end;
      } else if (innerHadRepeat && groupHasRepeat.length > 0) {
        groupHasRepeat[groupHasRepeat.length - 1] = true;
      }
      continue;
    }
    i++;
    const q = isQuantifierAt(i);
    if (q) {
      if (q.isRepeat && groupHasRepeat.length > 0) {
        groupHasRepeat[groupHasRepeat.length - 1] = true;
      }
      i = q.end;
    }
  }
  return false;
}

function compileSafeRegex(pattern: string, flags: string): RegExp | ErrorVal {
  const cacheKey = `${flags}\0${pattern}`;
  const cached = REGEX_CACHE.get(cacheKey);
  if (cached !== undefined) {
    if (cached instanceof RegExp) {
      cached.lastIndex = 0;
    }
    return cached;
  }

  let result: RegExp | ErrorVal;
  if (hasCatastrophicQuantifier(pattern)) {
    result = errVal("#VALUE!");
  } else {
    try {
      result = new RegExp(pattern, flags);
    } catch {
      result = errVal("#VALUE!");
    }
  }

  if (REGEX_CACHE.size >= MAX_REGEX_CACHE_ENTRIES) {
    const oldest = REGEX_CACHE.keys().next().value;
    if (oldest !== undefined) {
      REGEX_CACHE.delete(oldest);
    }
  }
  REGEX_CACHE.set(cacheKey, result);
  return result;
}

function expandReplacement(template: string, match: RegExpExecArray): string {
  if (!template.includes("$")) {return template;}
  let out = "";
  for (let i = 0; i < template.length; i++) {
    const ch = template[i]!;
    if (ch === "$" && i + 1 < template.length) {
      const nxt = template[i + 1]!;
      if (nxt === "$") {
        out += "$";
        i++;
        continue;
      }
      if (nxt === "&") {
        out += match[0] ?? "";
        i++;
        continue;
      }
      if (nxt >= "0" && nxt <= "9") {
        let j = i + 1;
        while (j < template.length && j < i + 3 && template[j]! >= "0" && template[j]! <= "9") {
          j++;
        }
        const idx = Number(template.slice(i + 1, j));
        if (idx >= 1 && idx < match.length) {
          out += match[idx] ?? "";
          i = j - 1;
          continue;
        }
        // Try single-digit group if 2-digit didn't exist
        if (j === i + 3) {
          const idx1 = Number(template[i + 1]!);
          if (idx1 >= 1 && idx1 < match.length) {
            out += match[idx1] ?? "";
            i++;
            continue;
          }
        }
      }
    }
    out += ch;
  }
  return out;
}

function parseCaseSensitivity(ctx: EvalContext, ast: FormulaAST | undefined): string | ErrorVal {
  const raw = evalNumArg(ctx, ast, 0);
  if (typeof raw !== "number") {return raw;}
  const v = Math.trunc(raw);
  if (v !== 0 && v !== 1) {return errVal("#VALUE!");}
  return v === 1 ? "i" : "";
}

export function evalRegexFunction(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | null {
  switch (fnName) {
    case "REGEXTEST": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const pattern = evalStrArg(ctx, args[1]);
      if (typeof pattern !== "string") {return pattern;}
      const ci = parseCaseSensitivity(ctx, args[2]);
      if (typeof ci !== "string") {return ci;}
      const re = compileSafeRegex(pattern, ci);
      if (!(re instanceof RegExp)) {return re;}
      return boolVal(re.test(text));
    }

    case "REGEXEXTRACT": {
      if (args.length < 2 || args.length > 4) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const pattern = evalStrArg(ctx, args[1]);
      if (typeof pattern !== "string") {return pattern;}
      const modeRaw = evalNumArg(ctx, args[2], 0);
      if (typeof modeRaw !== "number") {return modeRaw;}
      const mode = Math.trunc(modeRaw);
      if (mode < 0 || mode > 2) {return errVal("#VALUE!");}
      const ci = parseCaseSensitivity(ctx, args[3]);
      if (typeof ci !== "string") {return ci;}

      if (mode === 0) {
        const re = compileSafeRegex(pattern, ci);
        if (!(re instanceof RegExp)) {return re;}
        const m = re.exec(text);
        if (!m) {return errVal("#N/A");}
        return strVal(m[0]);
      }

      if (mode === 1) {
        const re = compileSafeRegex(pattern, `g${ci}`);
        if (!(re instanceof RegExp)) {return re;}
        const matches: Array<FormulaScalar> = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          matches.push(strVal(m[0]));
          if (matches.length > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
          if (m[0].length === 0) {
            re.lastIndex++;
          }
        }
        if (matches.length === 0) {return errVal("#N/A");}
        return arrVal(1, matches.length, matches);
      }

      // mode === 2: capturing groups of first match
      const re = compileSafeRegex(pattern, ci);
      if (!(re instanceof RegExp)) {return re;}
      const m = re.exec(text);
      if (!m) {return errVal("#N/A");}
      if (m.length <= 1) {
        return strVal(m[0]);
      }
      const groups: Array<FormulaScalar> = new Array<FormulaScalar>(m.length - 1);
      for (let i = 1; i < m.length; i++) {
        groups[i - 1] = strVal(m[i] ?? "");
      }
      return arrVal(1, groups.length, groups);
    }

    case "REGEXREPLACE": {
      if (args.length < 3 || args.length > 5) {return errVal("#VALUE!");}
      const text = evalStrArg(ctx, args[0]);
      if (typeof text !== "string") {return text;}
      const pattern = evalStrArg(ctx, args[1]);
      if (typeof pattern !== "string") {return pattern;}
      const replacement = evalStrArg(ctx, args[2]);
      if (typeof replacement !== "string") {return replacement;}
      const occRaw = evalNumArg(ctx, args[3], 0);
      if (typeof occRaw !== "number") {return occRaw;}
      const occ = Math.trunc(occRaw);
      const ci = parseCaseSensitivity(ctx, args[4]);
      if (typeof ci !== "string") {return ci;}

      const re = compileSafeRegex(pattern, `g${ci}`);
      if (!(re instanceof RegExp)) {return re;}

      if (occ === 0) {
        let out = "";
        let lastEnd = 0;
        let matched = false;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          matched = true;
          out += text.slice(lastEnd, m.index);
          out += expandReplacement(replacement, m);
          lastEnd = m.index + m[0].length;
          if (m[0].length === 0) {
            re.lastIndex++;
          }
        }
        if (!matched) {return strVal(text);}
        out += text.slice(lastEnd);
        return strVal(out);
      }

      const allMatches: Array<RegExpExecArray> = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        allMatches.push(m);
        if (m[0].length === 0) {
          re.lastIndex++;
        }
      }
      if (allMatches.length === 0) {return strVal(text);}

      const targetIdx = occ > 0 ? occ - 1 : allMatches.length + occ;
      if (targetIdx < 0 || targetIdx >= allMatches.length) {
        return strVal(text);
      }
      const target = allMatches[targetIdx]!;
      const replaced = expandReplacement(replacement, target);
      return strVal(
        text.slice(0, target.index) + replaced + text.slice(target.index + target[0].length),
      );
    }

    default:
      return null;
  }
}
