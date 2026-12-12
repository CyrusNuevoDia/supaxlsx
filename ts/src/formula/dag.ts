import type { FormulaAST, ParsedSheetRef, TableRefSpec } from "./types";

export interface DepTarget {
  sheetStart: number;
  sheetEnd: number;
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

export interface SheetLookupContext {
  currentSheet: number;
  currentRow: number;
  currentCol: number;
  resolveSheetRange: (ref?: ParsedSheetRef) => { s0: number; s1: number } | null;
  getUsedBounds: (sheetIdx: number) => { maxRow: number; maxCol: number };
  resolveDefinedName: (name: string, sheetIdx: number) => FormulaAST | null;
  resolveTableRef?: (
    tableName: string | null,
    spec: TableRefSpec,
    sheetIdx: number,
    row: number,
    col: number,
  ) => DepTarget | null;
}

export interface DepStackEntry {
  node: FormulaAST;
  sheetCtx: number;
  shadowed: ReadonlySet<string> | null;
}

/** Collect dependencies into caller-reused arrays to avoid heap churn on large DAGs. */
export function collectDependenciesInto(
  root: FormulaAST,
  ctx: SheetLookupContext,
  deps: Array<DepTarget>,
  stack: Array<DepStackEntry>,
  rowOffset = 0,
): void {
  deps.length = 0;
  stack.length = 0;
  stack.push({ node: root, sheetCtx: ctx.currentSheet, shadowed: null });
  const visitedNames = new Set<string>();

  while (stack.length > 0) {
    const { node, sheetCtx, shadowed } = stack.pop()!;
    switch (node.type) {
      case "cell": {
        const sr = ctx.resolveSheetRange(node.sheet);
        const s0 = sr ? sr.s0 : sheetCtx;
        const s1 = sr ? sr.s1 : sheetCtx;
        const r = node.row + (node.rowDelta ? node.rowDelta * rowOffset : 0);
        if (s0 >= 0 && s1 >= s0) {
          deps.push({ sheetStart: s0, sheetEnd: s1, r0: r, c0: node.col, r1: r, c1: node.col });
        }
        break;
      }
      case "range": {
        const sr = ctx.resolveSheetRange(node.sheet);
        const s0 = sr ? sr.s0 : sheetCtx;
        const s1 = sr ? sr.s1 : sheetCtx;
        if (s0 >= 0 && s1 >= s0) {
          const r0 = node.r0 + (node.r0Delta ? node.r0Delta * rowOffset : 0);
          const maxR = node.r1 + (node.r1Delta ? node.r1Delta * rowOffset : 0);
          const maxC = node.c1;
          if (maxR >= r0 && maxC >= node.c0) {
            deps.push({ sheetStart: s0, sheetEnd: s1, r0, c0: node.c0, r1: maxR, c1: maxC });
          }
        }
        break;
      }
      case "name": {
        const up = node.name.toUpperCase();
        if (!node.sheet && shadowed?.has(up)) {break;}
        const sr = ctx.resolveSheetRange(node.sheet);
        const s = sr ? sr.s0 : sheetCtx;
        const dnKey = `${s}:${up}`;
        if (visitedNames.has(dnKey)) {break;}
        visitedNames.add(dnKey);
        const resolved = ctx.resolveDefinedName(node.name, s);
        if (resolved) {
          stack.push({ node: resolved, sheetCtx: s, shadowed: null });
        }
        break;
      }
      case "tableRef": {
        const resolved = ctx.resolveTableRef?.(
          node.tableName,
          node.spec,
          sheetCtx,
          ctx.currentRow,
          ctx.currentCol,
        );
        if (resolved) {
          deps.push(resolved);
        }
        break;
      }
      case "union": {
        for (let i = node.items.length - 1; i >= 0; i--) {
          stack.push({ node: node.items[i]!, sheetCtx, shadowed });
        }
        break;
      }
      case "unary":
      case "percent":
        stack.push({ node: node.arg, sheetCtx, shadowed });
        break;
      case "spill":
        stack.push({ node: node.target, sheetCtx, shadowed });
        break;
      case "binary":
        stack.push(
          { node: node.right, sheetCtx, shadowed },
          { node: node.left, sheetCtx, shadowed },
        );
        break;
      case "call": {
        if (node.fn === "LET") {
          // Sequential lexical scoping: LET(k1, v1, k2, v2, ..., body)
          // Each vi sees bindings before ki; body sees all bindings.
          const scopeSets: Array<ReadonlySet<string> | null> = [];
          let curScope: Set<string> | null = shadowed ? new Set(shadowed) : null;
          for (let i = 0; i < node.args.length; i++) {
            if (i + 1 < node.args.length && (i & 1) === 0) {
              // Parameter name slot
              scopeSets.push(curScope);
              const param = node.args[i];
              if (param?.type === "name") {
                curScope = curScope ? new Set(curScope) : new Set<string>();
                curScope.add(param.name.toUpperCase());
              }
            } else if ((i & 1) === 1 && i + 1 < node.args.length) {
              // Value expression slot sees scope BEFORE this pair's name (or wait: in Excel LET(x, expr, body), expr cannot reference x itself)
              const prevScope = i > 0 ? scopeSets[i - 1]! : shadowed;
              scopeSets.push(prevScope);
            } else {
              // Final body expression sees all bound names
              scopeSets.push(curScope);
            }
          }
          for (let i = node.args.length - 1; i >= 0; i--) {
            if (i + 1 < node.args.length && (i & 1) === 0) {continue;}
            stack.push({ node: node.args[i]!, sheetCtx, shadowed: scopeSets[i] ?? null });
          }
        } else if (node.fn === "LAMBDA") {
          if (node.args.length > 0) {
            const bodyScope = shadowed ? new Set(shadowed) : new Set<string>();
            for (let i = 0; i + 1 < node.args.length; i++) {
              const param = node.args[i];
              if (param?.type === "name") {
                bodyScope.add(param.name.toUpperCase());
              }
            }
            stack.push({ node: node.args.at(-1)!, sheetCtx, shadowed: bodyScope });
          }
        } else {
          for (let i = node.args.length - 1; i >= 0; i--) {
            stack.push({ node: node.args[i]!, sheetCtx, shadowed });
          }
        }
        break;
      }
      case "invoke":
        for (let i = node.args.length - 1; i >= 0; i--) {
          stack.push({ node: node.args[i]!, sheetCtx, shadowed });
        }
        stack.push({ node: node.callee, sheetCtx, shadowed });
        break;
      case "array":
        for (const r of node.rows) {
          for (const item of r) {
            stack.push({ node: item, sheetCtx, shadowed });
          }
        }
        break;
      case "lit":
        break;
    }
  }
}

/** Collect all cell & clamped range dependencies of an AST (iterative DFS over AST). */
export function collectDependencies(
  root: FormulaAST,
  ctx: SheetLookupContext,
): Array<DepTarget> {
  const deps: Array<DepTarget> = [];
  const stack: Array<DepStackEntry> = [];
  collectDependenciesInto(root, ctx, deps, stack);
  return deps;
}

export interface TopoResult {
  /** Formula node IDs (0..n-1) in bottom-up evaluation order (only acyclic nodes). */
  order: Array<number>;
  /** Set of node IDs belonging to cycles or directly on self-loops. */
  cyclicNodes: Uint8Array;
}

/**
 * Iterative Tarjan SCC algorithm over formula nodes (0..n-1).
 * Any SCC of size > 1 or with a self-edge is marked cyclic (`#REF!`);
 * Tarjan emits SCCs directly in reverse topological order (dependencies first!).
 */
export function computeEvaluationOrder(
  numNodes: number,
  adj: Array<Array<number>>,
): TopoResult {
  const index = new Int32Array(numNodes).fill(-1);
  const lowlink = new Int32Array(numNodes).fill(0);
  const onStack = new Uint8Array(numNodes);
  const cyclicNodes = new Uint8Array(numNodes);
  const tarjanStack: Array<number> = [];
  const order: Array<number> = [];
  let nextIndex = 0;

  const dfsNode = new Int32Array(numNodes);
  const dfsEdge = new Int32Array(numNodes);

  for (let start = 0; start < numNodes; start++) {
    if (index[start] !== -1) {continue;}

    let sp = 0;
    dfsNode[0] = start;
    dfsEdge[0] = 0;
    index[start] = nextIndex;
    lowlink[start] = nextIndex;
    nextIndex++;
    tarjanStack.push(start);
    onStack[start] = 1;

    while (sp >= 0) {
      const u = dfsNode[sp]!;
      const neighbors = adj[u]!;
      const ei = dfsEdge[sp]!;

      if (ei < neighbors.length) {
        dfsEdge[sp] = ei + 1;
        const v = neighbors[ei]!;
        if (u === v) {
          cyclicNodes[u] = 1;
        }
        if (index[v] === -1) {
          sp++;
          dfsNode[sp] = v;
          dfsEdge[sp] = 0;
          index[v] = nextIndex;
          lowlink[v] = nextIndex;
          nextIndex++;
          tarjanStack.push(v);
          onStack[v] = 1;
        } else if (onStack[v] === 1 && index[v]! < lowlink[u]!) {
          lowlink[u] = index[v]!;
        }
      } else {
        if (lowlink[u] === index[u]) {
          const top = tarjanStack.pop()!;
          onStack[top] = 0;
          if (top === u) {
            if (cyclicNodes[u] === 0) {
              order.push(u);
            }
          } else {
            cyclicNodes[top] = 1;
            for (;;) {
              const w = tarjanStack.pop()!;
              onStack[w] = 0;
              cyclicNodes[w] = 1;
              if (w === u) {break;}
            }
          }
        }
        sp--;
        if (sp >= 0) {
          const parent = dfsNode[sp]!;
          if (lowlink[u]! < lowlink[parent]!) {
            lowlink[parent] = lowlink[u]!;
          }
        }
      }
    }
  }

  return { order, cyclicNodes };
}
