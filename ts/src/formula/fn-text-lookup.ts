import { colIndexToLetters } from "../ooxml/cell-ref";
import {
  asScalar,
  coerceToBool,
  coerceToNumber,
  coerceToString,
  compareScalars,
  evalNumArg,
  evalStrArg,
  forEachArgScalar,
  getMatrix,
  isOmittedEmpty,
  roundHalfAwayFromZero,
  toArrayValue,
} from "./functions";
import type { EvalContext } from "./functions";
import {
  EXCEL_MAX_COLS,
  EXCEL_MAX_ROWS,
  MAX_ARRAY_CELLS,
  arrVal,
  boolVal,
  errVal,
  numVal,
  strVal,
} from "./types";
import type { ErrorVal, FormulaAST, FormulaScalar, FormulaValue } from "./types";

function formatFixedNumber(val: number, decimals: number, noCommas: boolean): string {
  const rounded = roundHalfAwayFromZero(val, decimals);
  const absVal = Math.abs(rounded);
  const fixed = decimals > 0 ? absVal.toFixed(decimals) : Math.round(absVal).toFixed(0);
  const dotIdx = fixed.indexOf(".");
  let intPart = dotIdx === -1 ? fixed : fixed.slice(0, dotIdx);
  const fracPart = dotIdx === -1 ? "" : fixed.slice(dotIdx);
  if (!noCommas && intPart.length > 3) {
    intPart = intPart.replaceAll(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
  const sign = rounded < 0 && absVal !== 0 ? "-" : "";
  return `${sign}${intPart}${fracPart}`;
}

function formatScalarValueToText(sc: FormulaScalar, strict: boolean): string {
  switch (sc.kind) {
    case "empty":
      return "";
    case "error":
      return sc.code;
    case "bool":
      return sc.value ? "TRUE" : "FALSE";
    case "number":
      return Object.is(sc.value, -0) ? "0" : String(sc.value);
    case "string":
      if (strict) {
        return `"${sc.value.replaceAll('"', '""')}"`;
      }
      return sc.value;
  }
}

function countAreas(ctx: EvalContext, ast: FormulaAST): number | ErrorVal {
  if (ast.type === "union") {
    let total = 0;
    for (const item of ast.items) {
      const sub = countAreas(ctx, item);
      if (typeof sub !== "number") {return sub;}
      total += sub;
    }
    return total;
  }
  const ref = ctx.resolveRef(ast);
  if (!ref) {return errVal("#VALUE!");}
  if ("kind" in ref) {return ref;}
  return 1;
}

function sumNumericArg(ctx: EvalContext, ast: FormulaAST): number | ErrorVal {
  let sum = 0;
  const err = forEachArgScalar(ctx, ast, (v, fromRange) => {
    if (v.kind === "empty" && fromRange) {return;}
    if (v.kind === "number") {
      sum += v.value;
    } else if (!fromRange) {
      const n = coerceToNumber(v);
      if (typeof n !== "number") {return n;}
      sum += n;
    }
  });
  return err ?? sum;
}

export function evalTextLookupFunction(
  ctx: EvalContext,
  fnName: string,
  args: ReadonlyArray<FormulaAST>,
): FormulaValue | null {
  switch (fnName) {
    case "LOOKUP": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const needle = asScalar(ctx.evalExpr(args[0]!));
      if (needle.kind === "error") {return needle;}
      const lookupMat = getMatrix(ctx, args[1]!);
      if ("kind" in lookupMat) {return lookupMat;}

      let vecLen: number;
      let getLookup: (i: number) => FormulaScalar;
      let getResult: (i: number) => FormulaScalar;

      if (args.length === 3) {
        const resMat = getMatrix(ctx, args[2]!);
        if ("kind" in resMat) {return resMat;}
        const lookupHoriz = lookupMat.rows === 1 && lookupMat.cols > 1;
        vecLen = lookupHoriz ? lookupMat.cols : lookupMat.rows;
        getLookup = lookupHoriz
          ? (i) => lookupMat.get(0, i)
          : (i) => lookupMat.get(i, 0);
        const resHoriz = resMat.rows === 1 && resMat.cols > 1;
        const resLen = resHoriz ? resMat.cols : resMat.rows;
        getResult = (i) => {
          if (i >= resLen) {return errVal("#N/A");}
          return resHoriz ? resMat.get(0, i) : resMat.get(i, 0);
        };
      } else {
        // 2-argument array form
        if (lookupMat.rows >= lookupMat.cols) {
          vecLen = lookupMat.rows;
          getLookup = (i) => lookupMat.get(i, 0);
          const lastCol = lookupMat.cols - 1;
          getResult = (i) => lookupMat.get(i, lastCol);
        } else {
          vecLen = lookupMat.cols;
          getLookup = (i) => lookupMat.get(0, i);
          const lastRow = lookupMat.rows - 1;
          getResult = (i) => lookupMat.get(lastRow, i);
        }
      }

      let bestIdx = -1;
      for (let i = 0; i < vecLen; i++) {
        const cand = getLookup(i);
        if (cand.kind === "error" || cand.kind === "empty") {continue;}
        if (cand.kind !== needle.kind) {continue;}
        const cmp = compareScalars(cand, needle);
        if (typeof cmp === "number") {
          if (cmp <= 0) {
            bestIdx = i;
          } else if (bestIdx !== -1) {
            break;
          }
        }
      }
      if (bestIdx === -1) {return errVal("#N/A");}
      return getResult(bestIdx);
    }

    case "ADDRESS": {
      if (args.length < 2 || args.length > 5) {return errVal("#VALUE!");}
      const rowRaw = evalNumArg(ctx, args[0]);
      if (typeof rowRaw !== "number") {return rowRaw;}
      const colRaw = evalNumArg(ctx, args[1]);
      if (typeof colRaw !== "number") {return colRaw;}
      const absRaw = evalNumArg(ctx, args[2], 1);
      if (typeof absRaw !== "number") {return absRaw;}

      let a1 = true;
      if (args.length >= 4 && !isOmittedEmpty(args[3]!)) {
        const b = coerceToBool(asScalar(ctx.evalExpr(args[3]!)));
        if (typeof b !== "boolean") {return b;}
        a1 = b;
      }
      let sheetText = "";
      if (args.length >= 5 && !isOmittedEmpty(args[4]!)) {
        const s = evalStrArg(ctx, args[4]);
        if (typeof s !== "string") {return s;}
        sheetText = s;
      }

      const row = Math.trunc(rowRaw);
      const col = Math.trunc(colRaw);
      const abs = Math.trunc(absRaw);
      if (row < 1 || row > EXCEL_MAX_ROWS || col < 1 || col > EXCEL_MAX_COLS || abs < 1 || abs > 4) {
        return errVal("#VALUE!");
      }

      let addr: string;
      if (a1) {
        const colLetters = colIndexToLetters(col - 1);
        const colPrefix = abs === 1 || abs === 3 ? "$" : "";
        const rowPrefix = abs === 1 || abs === 2 ? "$" : "";
        addr = `${colPrefix}${colLetters}${rowPrefix}${row}`;
      } else {
        const rPart = abs === 1 || abs === 2 ? `R${row}` : `R[${row}]`;
        const cPart = abs === 1 || abs === 3 ? `C${col}` : `C[${col}]`;
        addr = `${rPart}${cPart}`;
      }

      if (sheetText.length > 0) {
        const needsQuotes = !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(sheetText);
        const prefix = needsQuotes ? `'${sheetText.replaceAll("'", "''")}'` : sheetText;
        return strVal(`${prefix}!${addr}`);
      }
      return strVal(addr);
    }

    case "FORMULATEXT": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const ref = ctx.resolveRef(args[0]!);
      if (!ref) {return errVal("#N/A");}
      if ("kind" in ref) {return ref;}
      const f = ctx.getCellFormula(ref.sheetStart, ref.r0, ref.c0);
      if (f === null) {return errVal("#N/A");}
      return strVal(f.startsWith("=") ? f : `=${f}`);
    }

    case "ISFORMULA": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const ref = ctx.resolveRef(args[0]!);
      if (!ref) {return errVal("#VALUE!");}
      if ("kind" in ref) {return ref;}
      return boolVal(ctx.getCellFormula(ref.sheetStart, ref.r0, ref.c0) !== null);
    }

    case "SHEET": {
      if (args.length > 1) {return errVal("#VALUE!");}
      if (args.length === 0 || isOmittedEmpty(args[0]!)) {
        return numVal(ctx.currentSheet + 1);
      }
      const ref = ctx.resolveRef(args[0]!);
      if (ref) {
        if ("kind" in ref) {return ref;}
        return numVal(ref.sheetStart + 1);
      }
      const name = evalStrArg(ctx, args[0]);
      if (typeof name !== "string") {return name;}
      const idx = ctx.getSheetIndex(name);
      return idx >= 0 ? numVal(idx + 1) : errVal("#N/A");
    }

    case "SHEETS": {
      if (args.length > 1) {return errVal("#VALUE!");}
      if (args.length === 0 || isOmittedEmpty(args[0]!)) {
        return numVal(ctx.getSheetCount());
      }
      const ref = ctx.resolveRef(args[0]!);
      if (!ref) {return errVal("#VALUE!");}
      if ("kind" in ref) {return ref;}
      return numVal(ref.sheetEnd - ref.sheetStart + 1);
    }

    case "AREAS": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const cnt = countAreas(ctx, args[0]!);
      return typeof cnt === "number" ? numVal(cnt) : cnt;
    }

    case "HYPERLINK": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      if (args.length === 2 && !isOmittedEmpty(args[1]!)) {
        return ctx.evalExpr(args[1]!);
      }
      return ctx.evalExpr(args[0]!);
    }

    case "NUMBERVALUE": {
      if (args.length < 1 || args.length > 3) {return errVal("#VALUE!");}
      const rawText = evalStrArg(ctx, args[0]);
      if (typeof rawText !== "string") {return rawText;}
      const decSepArg = args.length >= 2 && !isOmittedEmpty(args[1]!) ? evalStrArg(ctx, args[1]) : ".";
      if (typeof decSepArg !== "string") {return decSepArg;}
      const defaultGrp = decSepArg[0] === "," ? "." : ",";
      const grpSepArg = args.length >= 3 && !isOmittedEmpty(args[2]!) ? evalStrArg(ctx, args[2]) : defaultGrp;
      if (typeof grpSepArg !== "string") {return grpSepArg;}

      if (decSepArg.length === 0 || grpSepArg.length === 0) {return errVal("#VALUE!");}
      const decSep = decSepArg[0]!;
      const grpSep = grpSepArg[0]!;
      if (decSep === grpSep) {return errVal("#VALUE!");}

      // Remove all whitespace
      let s = rawText.replaceAll(/\s+/g, "");
      if (s.length === 0) {return numVal(0);}

      let pctCount = 0;
      while (s.endsWith("%")) {
        pctCount++;
        s = s.slice(0, -1);
      }
      if (s.length === 0) {return errVal("#VALUE!");}

      const firstDec = s.indexOf(decSep);
      if (firstDec !== -1) {
        if (s.indexOf(decSep, firstDec + 1) !== -1) {return errVal("#VALUE!");}
        const afterDec = s.slice(firstDec + 1);
        if (afterDec.includes(grpSep)) {return errVal("#VALUE!");}
        const beforeDec = s.slice(0, firstDec).replaceAll(grpSep, "");
        s = `${beforeDec}.${afterDec}`;
      } else {
        s = s.replaceAll(grpSep, "");
      }

      const n = Number(s);
      if (!Number.isFinite(n)) {return errVal("#VALUE!");}
      return numVal(pctCount > 0 ? n / 100 ** pctCount : n);
    }

    case "FIXED": {
      if (args.length < 1 || args.length > 3) {return errVal("#VALUE!");}
      const val = evalNumArg(ctx, args[0]);
      if (typeof val !== "number") {return val;}
      const decRaw = evalNumArg(ctx, args[1], 2);
      if (typeof decRaw !== "number") {return decRaw;}
      let noCommas = false;
      if (args.length >= 3 && !isOmittedEmpty(args[2]!)) {
        const b = coerceToBool(asScalar(ctx.evalExpr(args[2]!)));
        if (typeof b !== "boolean") {return b;}
        noCommas = b;
      }
      return strVal(formatFixedNumber(val, Math.trunc(decRaw), noCommas));
    }

    case "DOLLAR": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const val = evalNumArg(ctx, args[0]);
      if (typeof val !== "number") {return val;}
      const decRaw = evalNumArg(ctx, args[1], 2);
      if (typeof decRaw !== "number") {return decRaw;}
      const dec = Math.trunc(decRaw);
      const rounded = roundHalfAwayFromZero(val, dec);
      const absFormatted = formatFixedNumber(Math.abs(rounded), dec, false);
      if (rounded < 0 && Math.abs(rounded) !== 0) {
        return strVal(`($${absFormatted})`);
      }
      return strVal(`$${absFormatted}`);
    }

    case "UNICHAR": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const codeRaw = evalNumArg(ctx, args[0]);
      if (typeof codeRaw !== "number") {return codeRaw;}
      const code = Math.trunc(codeRaw);
      if (code < 1 || code > 0x10_FF_FF) {return errVal("#VALUE!");}
      return strVal(String.fromCodePoint(code));
    }

    case "UNICODE": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const txt = evalStrArg(ctx, args[0]);
      if (typeof txt !== "string") {return txt;}
      if (txt.length === 0) {return errVal("#VALUE!");}
      return numVal(txt.codePointAt(0)!);
    }

    case "VALUETOTEXT": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const val = asScalar(ctx.evalExpr(args[0]!));
      const fmtRaw = evalNumArg(ctx, args[1], 0);
      if (typeof fmtRaw !== "number") {return fmtRaw;}
      const fmt = Math.trunc(fmtRaw);
      if (fmt !== 0 && fmt !== 1) {return errVal("#VALUE!");}
      return strVal(formatScalarValueToText(val, fmt === 1));
    }

    case "ARRAYTOTEXT": {
      if (args.length < 1 || args.length > 2) {return errVal("#VALUE!");}
      const av = toArrayValue(ctx, args[0]!, true);
      if (av.kind === "error") {return av;}
      const fmtRaw = evalNumArg(ctx, args[1], 0);
      if (typeof fmtRaw !== "number") {return fmtRaw;}
      const fmt = Math.trunc(fmtRaw);
      if (fmt !== 0 && fmt !== 1) {return errVal("#VALUE!");}
      if (fmt === 0) {
        const parts: Array<string> = [];
        for (const item of av.items) {
          parts.push(formatScalarValueToText(item, false));
        }
        return strVal(parts.join(", "));
      }
      const rowStrs: Array<string> = [];
      for (let r = 0; r < av.rows; r++) {
        const cols: Array<string> = [];
        for (let c = 0; c < av.cols; c++) {
          cols.push(formatScalarValueToText(av.items[r * av.cols + c]!, true));
        }
        rowStrs.push(cols.join(","));
      }
      return strVal(`{${rowStrs.join(";")}}`);
    }

    case "ENCODEURL": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const txt = evalStrArg(ctx, args[0]);
      if (typeof txt !== "string") {return txt;}
      const encoded = encodeURIComponent(txt).replaceAll(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      return strVal(encoded);
    }

    case "ISEVEN":
    case "ISODD": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const sc = asScalar(ctx.evalExpr(args[0]!));
      if (sc.kind === "error") {return sc;}
      if (sc.kind === "bool") {return errVal("#VALUE!");}
      const n = coerceToNumber(sc);
      if (typeof n !== "number") {return n;}
      const t = Math.trunc(n);
      const isEven = t % 2 === 0;
      return boolVal(fnName === "ISEVEN" ? isEven : !isEven);
    }

    case "ISREF": {
      if (args.length !== 1) {return errVal("#VALUE!");}
      const arg = args[0]!;
      if (arg.type === "union") {return boolVal(true);}
      const ref = ctx.resolveRef(arg);
      return boolVal(ref !== null && !("kind" in ref));
    }

    case "WRAPROWS":
    case "WRAPCOLS": {
      if (args.length < 2 || args.length > 3) {return errVal("#VALUE!");}
      const av = toArrayValue(ctx, args[0]!, true);
      if (av.kind === "error") {return av;}
      if (av.rows > 1 && av.cols > 1) {return errVal("#VALUE!");}
      const wrapRaw = evalNumArg(ctx, args[1]);
      if (typeof wrapRaw !== "number") {return wrapRaw;}
      const wrap = Math.trunc(wrapRaw);
      if (wrap < 1) {return errVal("#NUM!");}
      const pad: FormulaScalar =
        args.length >= 3 && !isOmittedEmpty(args[2]!)
          ? asScalar(ctx.evalExpr(args[2]!))
          : errVal("#N/A");

      const n = av.items.length;
      const groups = Math.ceil(n / wrap);
      if (groups * wrap > MAX_ARRAY_CELLS) {return errVal("#NUM!");}

      if (fnName === "WRAPROWS") {
        const outRows = groups;
        const outCols = wrap;
        const items: Array<FormulaScalar> = new Array<FormulaScalar>(outRows * outCols);
        for (let i = 0; i < outRows * outCols; i++) {
          items[i] = i < n ? av.items[i]! : pad;
        }
        return arrVal(outRows, outCols, items);
      }
      const outRows = wrap;
      const outCols = groups;
      const items: Array<FormulaScalar> = new Array<FormulaScalar>(outRows * outCols);
      for (let c = 0; c < outCols; c++) {
        for (let r = 0; r < outRows; r++) {
          const srcIdx = c * wrap + r;
          items[r * outCols + c] = srcIdx < n ? av.items[srcIdx]! : pad;
        }
      }
      return arrVal(outRows, outCols, items);
    }

    case "EXPAND": {
      if (args.length < 2 || args.length > 4) {return errVal("#VALUE!");}
      const av = toArrayValue(ctx, args[0]!, true);
      if (av.kind === "error") {return av;}
      const targetRowsRaw =
        args[1] && !isOmittedEmpty(args[1]) ? evalNumArg(ctx, args[1]) : av.rows;
      if (typeof targetRowsRaw !== "number") {return targetRowsRaw;}
      const targetColsRaw =
        args[2] && !isOmittedEmpty(args[2]) ? evalNumArg(ctx, args[2]) : av.cols;
      if (typeof targetColsRaw !== "number") {return targetColsRaw;}

      const targetRows = Math.trunc(targetRowsRaw);
      const targetCols = Math.trunc(targetColsRaw);
      if (targetRows < av.rows || targetCols < av.cols) {return errVal("#VALUE!");}
      if (targetRows * targetCols > MAX_ARRAY_CELLS) {return errVal("#NUM!");}
      const pad: FormulaScalar =
        args.length >= 4 && !isOmittedEmpty(args[3]!)
          ? asScalar(ctx.evalExpr(args[3]!))
          : errVal("#N/A");

      const items: Array<FormulaScalar> = new Array<FormulaScalar>(targetRows * targetCols);
      for (let r = 0; r < targetRows; r++) {
        for (let c = 0; c < targetCols; c++) {
          items[r * targetCols + c] =
            r < av.rows && c < av.cols ? av.items[r * av.cols + c]! : pad;
        }
      }
      return arrVal(targetRows, targetCols, items);
    }

    case "PERCENTOF": {
      if (args.length !== 2) {return errVal("#VALUE!");}
      const sub = sumNumericArg(ctx, args[0]!);
      if (typeof sub !== "number") {return sub;}
      const all = sumNumericArg(ctx, args[1]!);
      if (typeof all !== "number") {return all;}
      if (all === 0) {return errVal("#DIV/0!");}
      return numVal(sub / all);
    }

    default:
      return null;
  }
}

export { coerceToString };
