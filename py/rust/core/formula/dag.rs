use std::collections::HashSet;

use super::types::{Ast, SheetRef};

#[derive(Clone, Copy, Debug)]
pub struct DepTarget {
    pub sheet_start: usize,
    pub sheet_end: usize,
    pub r0: usize,
    pub c0: usize,
    pub r1: usize,
    pub c1: usize,
}

pub enum DagWork<'a> {
    Visit(&'a Ast, usize),
    PushShadow(&'a str),
    PopScope(usize),
}

#[allow(clippy::too_many_arguments)]
pub fn collect_dependencies_into<'a, F1, F2, F3, F4>(
    root: &'a Ast,
    current_sheet: usize,
    clamp_open_ranges: bool,
    resolve_sheet_range: &mut F1,
    get_used_bounds: &mut F2,
    resolve_defined_name: &mut F3,
    resolve_structured_ref: &mut F4,
    deps: &mut Vec<DepTarget>,
    stack: &mut Vec<DagWork<'a>>,
) where
    F1: FnMut(usize, Option<&SheetRef>) -> Option<(usize, usize)>,
    F2: FnMut(usize) -> (isize, isize),
    F3: FnMut(&str, usize) -> Option<&'a Ast>,
    F4: FnMut(Option<&str>, &str, usize) -> Option<DepTarget>,
{
    deps.clear();
    stack.clear();
    stack.push(DagWork::Visit(root, current_sheet));
    let mut visited_dns: Option<HashSet<(*const Ast, usize)>> = None;
    let mut shadowed: Vec<&'a str> = Vec::new();

    while let Some(work) = stack.pop() {
        match work {
            DagWork::PopScope(prev_len) => {
                shadowed.truncate(prev_len);
                continue;
            }
            DagWork::PushShadow(name) => {
                shadowed.push(name);
                continue;
            }
            DagWork::Visit(node, s_ctx) => match node {
                Ast::Cell { sheet, row, col } => {
                    let (s0, s1) = match resolve_sheet_range(s_ctx, sheet.as_ref()) {
                        Some(pair) => pair,
                        None => continue,
                    };
                    if s1 >= s0 {
                        deps.push(DepTarget {
                            sheet_start: s0,
                            sheet_end: s1,
                            r0: *row,
                            c0: *col,
                            r1: *row,
                            c1: *col,
                        });
                    }
                }
                Ast::Range {
                    sheet,
                    r0,
                    c0,
                    r1,
                    c1,
                } => {
                    let (s0, s1) = match resolve_sheet_range(s_ctx, sheet.as_ref()) {
                        Some(pair) => pair,
                        None => continue,
                    };
                    if s1 < s0 {
                        continue;
                    }
                    let mut max_r = *r1;
                    let mut max_c = *c1;
                    if clamp_open_ranges && (*r1 >= 1_000_000 || *c1 >= 16_000) {
                        let mut ub_r = *r0 as isize;
                        let mut ub_c = *c0 as isize;
                        for s in s0..=s1 {
                            let (mr, mc) = get_used_bounds(s);
                            if mr > ub_r {
                                ub_r = mr;
                            }
                            if mc > ub_c {
                                ub_c = mc;
                            }
                        }
                        max_r = (*r1).min(ub_r.max(0) as usize);
                        max_c = (*c1).min(ub_c.max(0) as usize);
                    }
                    if max_r >= *r0 && max_c >= *c0 {
                        deps.push(DepTarget {
                            sheet_start: s0,
                            sheet_end: s1,
                            r0: *r0,
                            c0: *c0,
                            r1: max_r,
                            c1: max_c,
                        });
                    }
                }
                Ast::Name { sheet, name } => {
                    if sheet.is_none() && shadowed.contains(&name.as_str()) {
                        continue;
                    }
                    let s = resolve_sheet_range(s_ctx, sheet.as_ref())
                        .map(|(a, _)| a)
                        .unwrap_or(s_ctx);
                    if let Some(resolved) = resolve_defined_name(name, s)
                        && visited_dns
                            .get_or_insert_with(HashSet::new)
                            .insert((resolved as *const Ast, s))
                    {
                        stack.push(DagWork::Visit(resolved, s));
                    }
                }
                Ast::Unary { arg, .. } | Ast::Percent { arg } => {
                    stack.push(DagWork::Visit(arg, s_ctx));
                }
                Ast::Spill { target } => {
                    stack.push(DagWork::Visit(target, s_ctx));
                }
                Ast::Binary { left, right, .. } => {
                    stack.push(DagWork::Visit(right, s_ctx));
                    stack.push(DagWork::Visit(left, s_ctx));
                }
                Ast::Call { target, args } => {
                    let fn_name = target.as_str();
                    if fn_name == "LET" && args.len() >= 3 {
                        stack.push(DagWork::PopScope(shadowed.len()));
                        if let Some(body) = args.last() {
                            stack.push(DagWork::Visit(body, s_ctx));
                        }
                        let pair_count = (args.len() - 1) / 2;
                        for pi in (0..pair_count).rev() {
                            if let Ast::Name { name, .. } = &args[pi * 2] {
                                stack.push(DagWork::PushShadow(name));
                            }
                            stack.push(DagWork::Visit(&args[pi * 2 + 1], s_ctx));
                        }
                    } else if fn_name == "LAMBDA" && args.len() > 1 {
                        stack.push(DagWork::PopScope(shadowed.len()));
                        stack.push(DagWork::Visit(args.last().unwrap(), s_ctx));
                        for a in &args[..args.len() - 1] {
                            if let Ast::Name { name, .. } = a {
                                stack.push(DagWork::PushShadow(name));
                            }
                        }
                    } else {
                        for a in args.iter().rev() {
                            stack.push(DagWork::Visit(a, s_ctx));
                        }
                    }
                }
                Ast::Invoke { callee, args } => {
                    for a in args.iter().rev() {
                        stack.push(DagWork::Visit(a, s_ctx));
                    }
                    stack.push(DagWork::Visit(callee, s_ctx));
                }
                Ast::Array { rows } => {
                    for r in rows {
                        for item in r {
                            stack.push(DagWork::Visit(item, s_ctx));
                        }
                    }
                }
                Ast::StructuredRef { table, spec } => {
                    if let Some(target) = resolve_structured_ref(table.as_deref(), spec, s_ctx) {
                        deps.push(target);
                    }
                }
                Ast::Union { areas } => {
                    for a in areas.iter().rev() {
                        stack.push(DagWork::Visit(a, s_ctx));
                    }
                }
                Ast::Lit(_) => {}
            },
        }
    }
}

/// Iterative Tarjan SCC over `0..num_nodes`. Returns `(topo_order, cyclic_bitmap)`.
pub fn compute_evaluation_order(num_nodes: usize, adj: &[Vec<usize>]) -> (Vec<usize>, Vec<bool>) {
    let mut index = vec![-1i32; num_nodes];
    let mut lowlink = vec![0i32; num_nodes];
    let mut on_stack = vec![false; num_nodes];
    let mut cyclic = vec![false; num_nodes];
    let mut tarjan_stack: Vec<usize> = Vec::with_capacity(64);
    let mut order: Vec<usize> = Vec::with_capacity(num_nodes);
    let mut dfs_stack: Vec<(usize, usize)> = Vec::with_capacity(64);
    let mut next_index = 0i32;

    for start in 0..num_nodes {
        if index[start] != -1 {
            continue;
        }
        index[start] = next_index;
        lowlink[start] = next_index;
        next_index += 1;
        tarjan_stack.push(start);
        on_stack[start] = true;
        dfs_stack.push((start, 0));

        while let Some((u, ei)) = dfs_stack.last_mut() {
            let u = *u;
            let neighbors = &adj[u];
            if *ei < neighbors.len() {
                let v = neighbors[*ei];
                *ei += 1;
                if u == v {
                    cyclic[u] = true;
                }
                if index[v] == -1 {
                    index[v] = next_index;
                    lowlink[v] = next_index;
                    next_index += 1;
                    tarjan_stack.push(v);
                    on_stack[v] = true;
                    dfs_stack.push((v, 0));
                } else if on_stack[v] && index[v] < lowlink[u] {
                    lowlink[u] = index[v];
                }
            } else {
                if lowlink[u] == index[u] {
                    let top = tarjan_stack.pop().unwrap();
                    on_stack[top] = false;
                    if top == u {
                        if !cyclic[u] {
                            order.push(u);
                        }
                    } else {
                        cyclic[top] = true;
                        while let Some(w) = tarjan_stack.pop() {
                            on_stack[w] = false;
                            cyclic[w] = true;
                            if w == u {
                                break;
                            }
                        }
                    }
                }
                dfs_stack.pop();
                if let Some(&(parent, _)) = dfs_stack.last()
                    && lowlink[u] < lowlink[parent]
                {
                    lowlink[parent] = lowlink[u];
                }
            }
        }
    }

    (order, cyclic)
}
