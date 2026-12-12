use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::dag::{DagWork, DepTarget, collect_dependencies_into, compute_evaluation_order};
use super::functions::{
    EvalHost, coerce_to_number, coerce_to_string, compare_scalars, evaluate_function,
};
use super::parser::{parse_formula_ast, try_parse_cell_ref};
use super::types::{
    ArrayVal, Ast, BinaryOp, CellCoord, EXCEL_MAX_COLS, EXCEL_MAX_ROWS, FormulaError,
    FormulaScalar, FormulaValue, LambdaVal, ResolvedRange, SheetRef, SpillRange, UnaryOp,
};
use crate::core::XlsxError;
use crate::core::ooxml::{
    DefinedName, TableDef, inspect_archive, parse_shared_strings, parse_styles,
    parse_workbook_tables,
};
use crate::core::reader::{CellVal, SheetScanOptions, SheetScanner};
use crate::core::writer::{CellInput, SheetInput, write_workbook};
use crate::core::zip::OwnedZipArchive;

pub(crate) const MAX_ARRAY_CELLS: usize = 1_048_576;
const MAX_EVAL_STEPS: usize = 2_000_000;
pub(crate) const MAX_EXCEL_STR_LEN: usize = 32_767;
const PAGE_SHIFT: usize = 10;
const PAGE_SIZE: usize = 1 << PAGE_SHIFT;
const PAGE_MASK: usize = PAGE_SIZE - 1;
const WIDE_RANGE_COL_THRESHOLD: usize = 64;

#[derive(Clone, Debug)]
pub enum CellSeed {
    Scalar(FormulaScalar),
    Formula {
        formula: String,
        value: FormulaScalar,
    },
}

#[derive(Clone, Debug)]
pub struct SheetDataInput {
    pub name: String,
    pub rows: Vec<Vec<CellSeed>>,
    pub sparse_rows: Vec<(usize, Vec<CellSeed>)>,
}

impl SheetDataInput {
    pub fn dense(name: String, rows: Vec<Vec<CellSeed>>) -> Self {
        Self {
            name,
            rows,
            sparse_rows: Vec::new(),
        }
    }

    pub fn sparse(name: String, sparse_rows: Vec<(usize, Vec<CellSeed>)>) -> Self {
        Self {
            name,
            rows: Vec::new(),
            sparse_rows,
        }
    }
}

#[derive(Clone)]
struct FormulaNode {
    sheet: usize,
    row: usize,
    col: usize,
    formula: String,
    ast: Option<Arc<Ast>>,
    deleted: bool,
    is_cyclic: bool,
    spill_targets: Vec<u64>,
    spill_blocked_range: Option<SpillRange>,
}

struct RangeSubBucket {
    r0: usize,
    c0: usize,
    r1: usize,
    c1: usize,
    node_ids: Vec<usize>,
}

#[inline]
fn cell_coord_key(row: usize, col: usize) -> u64 {
    (row as u64) * (EXCEL_MAX_COLS as u64) + (col as u64)
}

#[derive(Default)]
struct SheetState {
    name: String,
    pages: Vec<Option<Box<[Vec<FormulaScalar>]>>>,
    formulas: HashMap<u64, usize>,
    formula_rows_by_col: HashMap<usize, Vec<(usize, usize)>>,
    point_subs: HashMap<u64, Vec<usize>>,
    range_subs_map: HashMap<(usize, usize, usize, usize), usize>,
    range_subs: Vec<RangeSubBucket>,
    range_subs_by_col: HashMap<usize, Vec<usize>>,
    wide_range_subs: Vec<usize>,
    spills_by_anchor: HashMap<u64, SpillRange>,
    spill_owner: HashMap<u64, usize>,
    date_cells: HashSet<u64>,
    max_row: isize,
    max_col: isize,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct LookupCacheKey {
    sheet: usize,
    r0: usize,
    c0: usize,
    r1: usize,
    c1: usize,
    is_row_major: bool,
}

#[derive(Default)]
struct LookupIndex {
    str_map: HashMap<String, usize>,
    num_map: HashMap<u64, usize>,
    bool_idx: [Option<usize>; 2],
    empty_idx: Option<usize>,
}

impl LookupIndex {
    fn insert_if_absent(&mut self, s: &FormulaScalar, idx: usize) {
        match s {
            FormulaScalar::Empty => {
                self.empty_idx.get_or_insert(idx);
            }
            FormulaScalar::Number(v) => {
                let clean = if *v == 0.0 { 0.0f64 } else { *v };
                self.num_map.entry(clean.to_bits()).or_insert(idx);
            }
            FormulaScalar::Bool(b) => {
                self.bool_idx[usize::from(*b)].get_or_insert(idx);
            }
            FormulaScalar::Str(txt) => {
                self.str_map.entry(txt.to_lowercase()).or_insert(idx);
            }
            FormulaScalar::Error(_) => {}
        }
    }

    #[inline]
    fn get(&self, s: &FormulaScalar) -> Option<usize> {
        match s {
            FormulaScalar::Empty => self.empty_idx,
            FormulaScalar::Number(v) => {
                let clean = if *v == 0.0 { 0.0f64 } else { *v };
                self.num_map.get(&clean.to_bits()).copied()
            }
            FormulaScalar::Bool(b) => self.bool_idx[usize::from(*b)],
            FormulaScalar::Str(txt) => {
                if txt.is_ascii() && txt.len() <= 128 {
                    let mut buf = [0u8; 128];
                    for (dst, &b) in buf.iter_mut().zip(txt.as_bytes()) {
                        *dst = b.to_ascii_lowercase();
                    }
                    let lower = std::str::from_utf8(&buf[..txt.len()]).unwrap();
                    self.str_map.get(lower).copied()
                } else {
                    self.str_map.get(&txt.to_lowercase()).copied()
                }
            }
            FormulaScalar::Error(_) => None,
        }
    }
}

struct DefinedNameEntry {
    ast: Option<Arc<Ast>>,
    name_upper: String,
}

pub struct FormulaEngineCore {
    pub sheet_names: Vec<String>,
    pub date1904: bool,
    sheets: Vec<SheetState>,
    sheet_idx_by_lower: HashMap<String, usize>,
    defined_names: Vec<DefinedNameEntry>,
    defined_name_map: HashMap<(Option<usize>, String), usize>,
    tables: Vec<TableDef>,
    table_idx_by_lower: HashMap<String, usize>,
    nodes: Vec<FormulaNode>,
    topo_order: Vec<usize>,
    topo_rank: Vec<usize>,
    dirty_marks: Vec<u32>,
    dirty_gen: u32,
    dirty_list: Vec<usize>,
    adj_fwd: Vec<Vec<usize>>,
    lookup_cache: HashMap<usize, HashMap<LookupCacheKey, LookupIndex>>,
    mru_key: Option<LookupCacheKey>,
    mru_map: Option<LookupIndex>,
    scopes: Vec<Vec<(String, Option<FormulaValue>)>>,
    blocked_spill_nodes: HashSet<usize>,
    eval_depth: usize,
    eval_steps: usize,
    active_defined_names: Vec<usize>,
    cur_sheet: usize,
    cur_row: usize,
    cur_col: usize,
}

fn cell_val_to_seed(cv: CellVal, sst: &[String], date1904: bool) -> (CellSeed, bool) {
    match cv {
        CellVal::Null => (CellSeed::Scalar(FormulaScalar::Empty), false),
        CellVal::Int(n) => (CellSeed::Scalar(FormulaScalar::Number(n as f64)), false),
        CellVal::Float(f) => (CellSeed::Scalar(FormulaScalar::Number(f)), false),
        CellVal::Bool(b) => (CellSeed::Scalar(FormulaScalar::Bool(b)), false),
        CellVal::Str(s) => (CellSeed::Scalar(FormulaScalar::Str(s)), false),
        CellVal::SstIdx(i) => (
            CellSeed::Scalar(FormulaScalar::Str(sst.get(i).cloned().unwrap_or_default())),
            false,
        ),
        CellVal::DateSerial(d) => (CellSeed::Scalar(FormulaScalar::Number(d)), true),
        CellVal::IsoDate(s) => {
            if let Some(dp) = crate::core::dates::parse_iso_to_date_parts(&s) {
                let serial = crate::core::dates::date_parts_to_serial(dp, date1904);
                (CellSeed::Scalar(FormulaScalar::Number(serial)), true)
            } else {
                (CellSeed::Scalar(FormulaScalar::Str(s)), false)
            }
        }
        CellVal::Error(e) => (
            CellSeed::Scalar(FormulaScalar::Error(FormulaError::from_code_str(&e))),
            false,
        ),
        CellVal::Formula { formula, val } => {
            let (seed, is_date) = cell_val_to_seed(*val, sst, date1904);
            let inner = match seed {
                CellSeed::Scalar(s) => s,
                CellSeed::Formula { value, .. } => value,
            };
            (
                CellSeed::Formula {
                    formula,
                    value: inner,
                },
                is_date,
            )
        }
    }
}

impl FormulaEngineCore {
    pub fn from_archive(zip: &OwnedZipArchive) -> Result<Self, XlsxError> {
        let info = inspect_archive(zip)?;
        let styles = parse_styles(zip, info.styles_path.as_deref())?;
        let sst = parse_shared_strings(zip, info.shared_strings_path.as_deref(), 10_000_000)?;
        let mut sheet_inputs = Vec::with_capacity(info.sheets.len());
        let mut sheet_date_coords: Vec<Vec<(usize, usize)>> = Vec::with_capacity(info.sheets.len());

        for meta in &info.sheets {
            let mut scanner = SheetScanner::new(zip, &meta.target, false)?;
            let opts = SheetScanOptions {
                xf_is_date: &styles,
                sst_len: sst.len(),
                include_formulas: true,
                include_metadata: false,
                keep_cols: None,
            };
            let mut sparse_rows: Vec<(usize, Vec<CellSeed>)> = Vec::new();
            let mut chunk_rows: Vec<Vec<CellVal>> = Vec::new();
            let mut date_coords: Vec<(usize, usize)> = Vec::new();
            loop {
                chunk_rows.clear();
                let cont = scanner.next_chunk_rows(&opts, &mut chunk_rows)?;
                for (row_idx, row_cells) in scanner
                    .last_row_indices
                    .iter()
                    .copied()
                    .zip(chunk_rows.drain(..))
                {
                    if row_cells.is_empty() {
                        continue;
                    }
                    let mut seeds = Vec::with_capacity(row_cells.len());
                    for (c_idx, cv) in row_cells.into_iter().enumerate() {
                        let (seed, is_date) = cell_val_to_seed(cv, &sst, info.date1904);
                        if is_date {
                            date_coords.push((row_idx, c_idx));
                        }
                        seeds.push(seed);
                    }
                    sparse_rows.push((row_idx, seeds));
                }
                if !cont {
                    break;
                }
            }
            sheet_inputs.push(SheetDataInput::sparse(meta.name.clone(), sparse_rows));
            sheet_date_coords.push(date_coords);
        }

        let tables = parse_workbook_tables(zip, &info)?;
        let mut eng = Self::from_sheets_with_tables(
            sheet_inputs,
            info.date1904,
            &info.defined_names,
            &tables,
        );
        for (s_idx, coords) in sheet_date_coords.into_iter().enumerate() {
            if let Some(sh) = eng.sheets.get_mut(s_idx) {
                for (r, c) in coords {
                    sh.date_cells.insert(cell_coord_key(r, c));
                }
            }
        }
        Ok(eng)
    }

    pub fn from_sheets(
        inputs: Vec<SheetDataInput>,
        date1904: bool,
        defined_names_in: &[DefinedName],
    ) -> Self {
        Self::from_sheets_with_tables(inputs, date1904, defined_names_in, &[])
    }

    pub fn from_sheets_with_tables(
        inputs: Vec<SheetDataInput>,
        date1904: bool,
        defined_names_in: &[DefinedName],
        tables_in: &[TableDef],
    ) -> Self {
        let mut table_idx_by_lower = HashMap::with_capacity(tables_in.len());
        for (idx, t) in tables_in.iter().enumerate() {
            table_idx_by_lower.insert(t.name.to_lowercase(), idx);
        }
        let mut eng = Self {
            sheet_names: inputs.iter().map(|s| s.name.clone()).collect(),
            date1904,
            sheets: Vec::with_capacity(inputs.len()),
            sheet_idx_by_lower: HashMap::with_capacity(inputs.len()),
            defined_names: Vec::with_capacity(defined_names_in.len()),
            defined_name_map: HashMap::with_capacity(defined_names_in.len()),
            tables: tables_in.to_vec(),
            table_idx_by_lower,
            nodes: Vec::new(),
            topo_order: Vec::new(),
            topo_rank: Vec::new(),
            dirty_marks: Vec::new(),
            dirty_gen: 0,
            dirty_list: Vec::new(),
            adj_fwd: Vec::new(),
            lookup_cache: HashMap::new(),
            mru_key: None,
            mru_map: None,
            scopes: Vec::new(),
            blocked_spill_nodes: HashSet::new(),
            eval_depth: 0,
            eval_steps: 0,
            active_defined_names: Vec::new(),
            cur_sheet: 0,
            cur_row: 0,
            cur_col: 0,
        };

        for dn in defined_names_in {
            let ast = parse_formula_ast(&dn.formula).ok().map(Arc::new);
            let up = dn.name.to_ascii_uppercase();
            let idx = eng.defined_names.len();
            eng.defined_names.push(DefinedNameEntry {
                ast,
                name_upper: up.clone(),
            });
            eng.defined_name_map.insert((dn.local_sheet_id, up), idx);
        }

        for (s_idx, si) in inputs.into_iter().enumerate() {
            eng.sheet_idx_by_lower.insert(si.name.to_lowercase(), s_idx);
            let mut st = SheetState {
                name: si.name,
                max_row: -1,
                max_col: -1,
                ..Default::default()
            };
            let mut ingest_row = |r: usize, raw_row: Vec<CellSeed>| {
                if raw_row.is_empty() || r >= EXCEL_MAX_ROWS {
                    return;
                }
                let mut slot_row = Vec::with_capacity(raw_row.len());
                let mut non_empty = false;
                for (c, cell) in raw_row.into_iter().enumerate() {
                    if c >= EXCEL_MAX_COLS {
                        break;
                    }
                    match cell {
                        CellSeed::Scalar(s) => {
                            if !matches!(s, FormulaScalar::Empty) {
                                non_empty = true;
                                if (c as isize) > st.max_col {
                                    st.max_col = c as isize;
                                }
                            }
                            slot_row.push(s);
                        }
                        CellSeed::Formula { formula, value } => {
                            non_empty = true;
                            if (c as isize) > st.max_col {
                                st.max_col = c as isize;
                            }
                            let node_id = eng.nodes.len();
                            eng.nodes.push(FormulaNode {
                                sheet: s_idx,
                                row: r,
                                col: c,
                                formula,
                                ast: None,
                                deleted: false,
                                is_cyclic: false,
                                spill_targets: Vec::new(),
                                spill_blocked_range: None,
                            });
                            st.formulas.insert(cell_coord_key(r, c), node_id);
                            st.formula_rows_by_col
                                .entry(c)
                                .or_default()
                                .push((r, node_id));
                            slot_row.push(value);
                        }
                    }
                }
                if non_empty {
                    if (r as isize) > st.max_row {
                        st.max_row = r as isize;
                    }
                    let p_idx = r >> PAGE_SHIFT;
                    if st.pages.len() <= p_idx {
                        st.pages.resize_with(p_idx + 1, || None);
                    }
                    let page = st.pages[p_idx]
                        .get_or_insert_with(|| vec![Vec::new(); PAGE_SIZE].into_boxed_slice());
                    page[r & PAGE_MASK] = slot_row;
                }
            };
            if !si.sparse_rows.is_empty() {
                for (r, raw_row) in si.sparse_rows {
                    ingest_row(r, raw_row);
                }
            } else {
                for (r, raw_row) in si.rows.into_iter().enumerate() {
                    ingest_row(r, raw_row);
                }
            }
            for list in st.formula_rows_by_col.values_mut() {
                list.sort_unstable_by_key(|&(r, _)| r);
            }
            eng.sheets.push(st);
        }

        // Parse ASTs in parallel, reusing adjacent identical ASTs with zero allocation overhead
        let threads = crate::core::default_threads().min(8);
        if eng.nodes.len() >= 512 && threads > 1 {
            let chunk_sz = eng.nodes.len().div_ceil(threads);
            std::thread::scope(|scope| {
                for chunk in eng.nodes.chunks_mut(chunk_sz) {
                    scope.spawn(move || {
                        for i in 0..chunk.len() {
                            if i > 0 && chunk[i].formula == chunk[i - 1].formula {
                                chunk[i].ast = chunk[i - 1].ast.clone();
                            } else {
                                chunk[i].ast =
                                    parse_formula_ast(&chunk[i].formula).ok().map(Arc::new);
                            }
                        }
                    });
                }
            });
        } else {
            for node in &mut eng.nodes {
                node.ast = parse_formula_ast(&node.formula).ok().map(Arc::new);
            }
        }

        eng.build_dag();
        eng.recalculate();
        eng
    }

    #[inline]
    fn lookup_scope(&self, name_upper: &str) -> Option<Option<FormulaValue>> {
        for frame in self.scopes.iter().rev() {
            for (k, v) in frame.iter().rev() {
                if k == name_upper {
                    return Some(v.clone());
                }
            }
        }
        None
    }

    fn invoke_lambda_val(&mut self, lam: &LambdaVal, arg_vals: Vec<FormulaValue>) -> FormulaValue {
        let mut frame: Vec<(String, Option<FormulaValue>)> =
            Vec::with_capacity(lam.closure.len() + lam.params.len());
        for (k, v) in &lam.closure {
            frame.push((k.clone(), v.clone()));
        }
        for (idx, p) in lam.params.iter().enumerate() {
            frame.push((p.clone(), arg_vals.get(idx).cloned()));
        }
        self.scopes.push(frame);
        let prev_s = self.cur_sheet;
        self.cur_sheet = lam.sheet;
        let res = self.eval_ast(&lam.body);
        self.cur_sheet = prev_s;
        self.scopes.pop();
        res
    }

    #[inline]
    pub fn resolve_sheet_name_or_idx(&self, name: &str) -> Option<usize> {
        if self.sheets.len() <= 16 {
            return self
                .sheets
                .iter()
                .position(|sh| sh.name.eq_ignore_ascii_case(name));
        }
        self.sheet_idx_by_lower.get(&name.to_lowercase()).copied()
    }

    #[inline]
    fn resolve_sheet_ref_range(
        &self,
        current: usize,
        sref: Option<&SheetRef>,
    ) -> Option<(usize, usize)> {
        let Some(sr) = sref else {
            return Some((current, current));
        };
        let s0 = self.resolve_sheet_name_or_idx(&sr.sheet_start)?;
        if let Some(end_name) = &sr.sheet_end {
            let s1 = self.resolve_sheet_name_or_idx(end_name)?;
            Some(if s0 <= s1 { (s0, s1) } else { (s1, s0) })
        } else {
            Some((s0, s0))
        }
    }

    fn resolve_defined_name_idx(&self, name: &str, sheet: usize) -> Option<(usize, &Arc<Ast>)> {
        let up = name.to_ascii_uppercase();
        if let Some(&idx) = self.defined_name_map.get(&(Some(sheet), up.clone())) {
            return self.defined_names[idx].ast.as_ref().map(|a| (idx, a));
        }
        if let Some(&idx) = self.defined_name_map.get(&(None, up)) {
            return self.defined_names[idx].ast.as_ref().map(|a| (idx, a));
        }
        let _ = self.defined_names.first().map(|d| &d.name_upper);
        None
    }

    fn build_dag(&mut self) {
        let n = self.nodes.len();
        let mut adj_deps: Vec<Vec<usize>> = vec![Vec::new(); n];
        self.adj_fwd = vec![Vec::new(); n];
        for sh in &mut self.sheets {
            sh.point_subs.clear();
            sh.range_subs_map.clear();
            sh.range_subs.clear();
            sh.range_subs_by_col.clear();
            sh.wide_range_subs.clear();
        }

        for node in &mut self.nodes {
            node.is_cyclic = false;
        }
        let mut dep_buf: Vec<DepTarget> = Vec::with_capacity(16);
        let mut dep_stack: Vec<DagWork<'_>> = Vec::with_capacity(32);

        for u in 0..n {
            let Some(ast) = self.nodes[u].ast.as_deref() else {
                continue;
            };
            let cur_s = self.nodes[u].sheet;
            let cur_r = self.nodes[u].row;
            let cur_c = self.nodes[u].col;
            dep_buf.clear();
            dep_stack.clear();
            {
                let sheets = &self.sheets;
                let sheet_idx = &self.sheet_idx_by_lower;
                let defined_names = &self.defined_names;
                let defined_name_map = &self.defined_name_map;
                let tables = &self.tables;
                let table_idx_by_lower = &self.table_idx_by_lower;

                let mut res_sheet =
                    |curr: usize, sref: Option<&SheetRef>| -> Option<(usize, usize)> {
                        let Some(sr) = sref else {
                            return Some((curr, curr));
                        };
                        let s0 = if sheets.len() <= 16 {
                            sheets
                                .iter()
                                .position(|sh| sh.name.eq_ignore_ascii_case(&sr.sheet_start))?
                        } else {
                            *sheet_idx.get(&sr.sheet_start.to_lowercase())?
                        };
                        if let Some(end_name) = &sr.sheet_end {
                            let s1 = if sheets.len() <= 16 {
                                sheets
                                    .iter()
                                    .position(|sh| sh.name.eq_ignore_ascii_case(end_name))?
                            } else {
                                *sheet_idx.get(&end_name.to_lowercase())?
                            };
                            Some(if s0 <= s1 { (s0, s1) } else { (s1, s0) })
                        } else {
                            Some((s0, s0))
                        }
                    };
                let mut bounds_fn = |si: usize| -> (isize, isize) {
                    sheets
                        .get(si)
                        .map(|sh| (sh.max_row, sh.max_col))
                        .unwrap_or((-1, -1))
                };
                let mut res_dn = |nm: &str, si: usize| -> Option<&Ast> {
                    let up = nm.to_ascii_uppercase();
                    if let Some(&idx) = defined_name_map.get(&(Some(si), up.clone())) {
                        return defined_names[idx].ast.as_deref();
                    }
                    defined_name_map
                        .get(&(None, up))
                        .and_then(|&idx| defined_names[idx].ast.as_deref())
                };
                let mut res_sref =
                    |t_name: Option<&str>, spec: &str, si: usize| -> Option<DepTarget> {
                        resolve_structured_ref_static(
                            tables,
                            table_idx_by_lower,
                            t_name,
                            spec,
                            si,
                            cur_r,
                            cur_c,
                        )
                        .ok()
                        .map(|rr| DepTarget {
                            sheet_start: rr.sheet_start,
                            sheet_end: rr.sheet_end,
                            r0: rr.r0,
                            c0: rr.c0,
                            r1: rr.r1,
                            c1: rr.c1,
                        })
                    };
                collect_dependencies_into(
                    ast,
                    cur_s,
                    false,
                    &mut res_sheet,
                    &mut bounds_fn,
                    &mut res_dn,
                    &mut res_sref,
                    &mut dep_buf,
                    &mut dep_stack,
                );
            }

            for dep in &dep_buf {
                if dep.r0 == dep.r1 && dep.c0 == dep.c1 && dep.sheet_start == dep.sheet_end {
                    let c_key = cell_coord_key(dep.r0, dep.c0);
                    if let Some(sh) = self.sheets.get_mut(dep.sheet_start) {
                        if let Some(&dep_node) = sh.formulas.get(&c_key) {
                            adj_deps[u].push(dep_node);
                            if dep_node != u {
                                self.adj_fwd[dep_node].push(u);
                            }
                        } else {
                            sh.point_subs.entry(c_key).or_default().push(u);
                        }
                    }
                    continue;
                }
                for s in dep.sheet_start..=dep.sheet_end {
                    if let Some(sh) = self.sheets.get_mut(s) {
                        let b_idx = *sh
                            .range_subs_map
                            .entry((dep.r0, dep.c0, dep.r1, dep.c1))
                            .or_insert_with(|| {
                                let idx = sh.range_subs.len();
                                sh.range_subs.push(RangeSubBucket {
                                    r0: dep.r0,
                                    c0: dep.c0,
                                    r1: dep.r1,
                                    c1: dep.c1,
                                    node_ids: Vec::new(),
                                });
                                let col_span = dep.c1.saturating_sub(dep.c0) + 1;
                                if col_span <= WIDE_RANGE_COL_THRESHOLD {
                                    for c_idx in dep.c0..=dep.c1 {
                                        sh.range_subs_by_col.entry(c_idx).or_default().push(idx);
                                    }
                                } else {
                                    sh.wide_range_subs.push(idx);
                                }
                                idx
                            });
                        let bucket = &mut sh.range_subs[b_idx];
                        if bucket.node_ids.last().copied() != Some(u) {
                            bucket.node_ids.push(u);
                        }
                        if !sh.formulas.is_empty() {
                            let col_span = dep.c1.saturating_sub(dep.c0) + 1;
                            if col_span <= sh.formula_rows_by_col.len() {
                                for c_idx in dep.c0..=dep.c1 {
                                    if let Some(list) = sh.formula_rows_by_col.get(&c_idx) {
                                        let start = list.partition_point(|&(er, _)| er < dep.r0);
                                        for &(entry_row, entry_node) in &list[start..] {
                                            if entry_row > dep.r1 {
                                                break;
                                            }
                                            adj_deps[u].push(entry_node);
                                            if entry_node != u {
                                                self.adj_fwd[entry_node].push(u);
                                            }
                                        }
                                    }
                                }
                            } else {
                                for (&col_idx, list) in &sh.formula_rows_by_col {
                                    if col_idx < dep.c0 || col_idx > dep.c1 {
                                        continue;
                                    }
                                    let start = list.partition_point(|&(er, _)| er < dep.r0);
                                    for &(entry_row, entry_node) in &list[start..] {
                                        if entry_row > dep.r1 {
                                            break;
                                        }
                                        adj_deps[u].push(entry_node);
                                        if entry_node != u {
                                            self.adj_fwd[entry_node].push(u);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let (order, cyclic) = compute_evaluation_order(n, &adj_deps);
        for (i, is_c) in cyclic.into_iter().enumerate() {
            if is_c {
                self.nodes[i].is_cyclic = true;
            }
        }
        self.topo_rank.clear();
        self.topo_rank.resize(n, usize::MAX);
        for (rank, &nid) in order.iter().enumerate() {
            self.topo_rank[nid] = rank;
        }
        if self.dirty_marks.len() < n {
            self.dirty_marks.resize(n, 0);
        }
        self.topo_order = order;
    }

    #[inline]
    fn invalidate_lookup_cache_sheet(&mut self, sheet: usize) {
        if self.mru_key.is_some_and(|k| k.sheet == sheet) {
            self.mru_key = None;
            self.mru_map = None;
        }
        if !self.lookup_cache.is_empty() {
            self.lookup_cache.remove(&sheet);
        }
    }

    #[inline]
    fn next_dirty_gen(&mut self) -> u32 {
        self.dirty_gen = self.dirty_gen.wrapping_add(1);
        if self.dirty_gen == 0 {
            self.dirty_marks.fill(0);
            self.dirty_gen = 1;
        }
        self.dirty_gen
    }

    #[inline]
    fn get_scalar_ref(&self, sheet: usize, row: usize, col: usize) -> Option<&FormulaScalar> {
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return None;
        }
        self.sheets
            .get(sheet)
            .and_then(|sh| sh.pages.get(row >> PAGE_SHIFT))
            .and_then(|opt| opt.as_ref())
            .and_then(|page| page.get(row & PAGE_MASK))
            .and_then(|r| r.get(col))
    }

    fn load_lookup_mru(&mut self, ck: LookupCacheKey) {
        if let Some(existing) = self
            .lookup_cache
            .get_mut(&ck.sheet)
            .and_then(|m| m.remove(&ck))
        {
            if let Some(prev_k) = self.mru_key.take()
                && let Some(prev_m) = self.mru_map.take()
            {
                self.lookup_cache
                    .entry(prev_k.sheet)
                    .or_default()
                    .insert(prev_k, prev_m);
            }
            self.mru_key = Some(ck);
            self.mru_map = Some(existing);
            return;
        }
        let mut idx = LookupIndex::default();
        let empty = FormulaScalar::Empty;
        if ck.is_row_major {
            for k in 0..=(ck.c1.saturating_sub(ck.c0)) {
                let s = self
                    .get_scalar_ref(ck.sheet, ck.r0, ck.c0 + k)
                    .unwrap_or(&empty);
                idx.insert_if_absent(s, k);
            }
        } else {
            for k in 0..=(ck.r1.saturating_sub(ck.r0)) {
                let s = self
                    .get_scalar_ref(ck.sheet, ck.r0 + k, ck.c0)
                    .unwrap_or(&empty);
                idx.insert_if_absent(s, k);
            }
        }
        if let Some(prev_k) = self.mru_key.take()
            && let Some(prev_m) = self.mru_map.take()
        {
            self.lookup_cache
                .entry(prev_k.sheet)
                .or_default()
                .insert(prev_k, prev_m);
        }
        self.mru_key = Some(ck);
        self.mru_map = Some(idx);
    }

    #[inline]
    fn get_scalar(&self, sheet: usize, row: usize, col: usize) -> FormulaScalar {
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return FormulaScalar::Empty;
        }
        self.sheets
            .get(sheet)
            .and_then(|sh| sh.pages.get(row >> PAGE_SHIFT))
            .and_then(|opt| opt.as_ref())
            .and_then(|page| page.get(row & PAGE_MASK))
            .and_then(|r| r.get(col))
            .cloned()
            .unwrap_or(FormulaScalar::Empty)
    }

    fn set_scalar(&mut self, sheet: usize, row: usize, col: usize, val: FormulaScalar) {
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return;
        }
        let Some(sh) = self.sheets.get_mut(sheet) else {
            return;
        };
        let p_idx = row >> PAGE_SHIFT;
        if sh.pages.len() <= p_idx {
            if matches!(val, FormulaScalar::Empty) {
                return;
            }
            sh.pages.resize_with(p_idx + 1, || None);
        }
        let page =
            sh.pages[p_idx].get_or_insert_with(|| vec![Vec::new(); PAGE_SIZE].into_boxed_slice());
        let r_arr = &mut page[row & PAGE_MASK];
        if r_arr.len() <= col {
            if matches!(val, FormulaScalar::Empty) {
                return;
            }
            r_arr.resize(col + 1, FormulaScalar::Empty);
        }
        r_arr[col] = val;
        if (row as isize) > sh.max_row {
            sh.max_row = row as isize;
        }
        if (col as isize) > sh.max_col {
            sh.max_col = col as isize;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn enqueue_cell_subscribers(
        sh: &SheetState,
        blocked_spill_nodes: &HashSet<usize>,
        nodes: &[FormulaNode],
        sheet: usize,
        c_key: u64,
        dirty_marks: &mut [u32],
        gen_id: u32,
        dirty_list: &mut Vec<usize>,
    ) {
        if let Some(subs) = sh.point_subs.get(&c_key) {
            for &pid in subs {
                if dirty_marks[pid] != gen_id {
                    dirty_marks[pid] = gen_id;
                    dirty_list.push(pid);
                }
            }
        }
        let r = (c_key / (EXCEL_MAX_COLS as u64)) as usize;
        let c = (c_key % (EXCEL_MAX_COLS as u64)) as usize;
        if let Some(b_indices) = sh.range_subs_by_col.get(&c) {
            for &b_idx in b_indices {
                let bucket = &sh.range_subs[b_idx];
                if r >= bucket.r0 && r <= bucket.r1 && c >= bucket.c0 && c <= bucket.c1 {
                    for &pid in &bucket.node_ids {
                        if dirty_marks[pid] != gen_id {
                            dirty_marks[pid] = gen_id;
                            dirty_list.push(pid);
                        }
                    }
                }
            }
        }
        for &b_idx in &sh.wide_range_subs {
            let bucket = &sh.range_subs[b_idx];
            if r >= bucket.r0 && r <= bucket.r1 && c >= bucket.c0 && c <= bucket.c1 {
                for &pid in &bucket.node_ids {
                    if dirty_marks[pid] != gen_id {
                        dirty_marks[pid] = gen_id;
                        dirty_list.push(pid);
                    }
                }
            }
        }
        if !blocked_spill_nodes.is_empty() {
            for &nid in blocked_spill_nodes {
                if let Some(br) = nodes[nid].spill_blocked_range
                    && br.sheet == sheet
                    && r >= br.r0
                    && r <= br.r1
                    && c >= br.c0
                    && c <= br.c1
                    && dirty_marks[nid] != gen_id
                {
                    dirty_marks[nid] = gen_id;
                    dirty_list.push(nid);
                }
            }
        }
    }

    fn clear_node_spill(&mut self, node_id: usize, changed_cells: Option<&mut Vec<(usize, u64)>>) {
        let s = self.nodes[node_id].sheet;
        let r = self.nodes[node_id].row;
        let c = self.nodes[node_id].col;
        if self.nodes[node_id].spill_blocked_range.take().is_some() {
            self.blocked_spill_nodes.remove(&node_id);
        }
        let targets = std::mem::take(&mut self.nodes[node_id].spill_targets);
        if let Some(sh) = self.sheets.get_mut(s) {
            sh.spills_by_anchor.remove(&cell_coord_key(r, c));
        }
        if targets.is_empty() {
            return;
        }
        let mut changed = changed_cells;
        for c_key in targets {
            let clear_cell = if let Some(sh) = self.sheets.get_mut(s) {
                if sh.spill_owner.get(&c_key).copied() == Some(node_id) {
                    sh.spill_owner.remove(&c_key);
                    !sh.formulas.contains_key(&c_key)
                } else {
                    false
                }
            } else {
                false
            };
            if clear_cell {
                let sr = (c_key / (EXCEL_MAX_COLS as u64)) as usize;
                let sc = (c_key % (EXCEL_MAX_COLS as u64)) as usize;
                self.set_scalar(s, sr, sc, FormulaScalar::Empty);
                if let Some(ref mut buf) = changed {
                    buf.push((s, c_key));
                }
            }
        }
    }

    fn eval_and_store_node(
        &mut self,
        node_id: usize,
        mut changed_cells: Option<&mut Vec<(usize, u64)>>,
    ) {
        let s = self.nodes[node_id].sheet;
        let r = self.nodes[node_id].row;
        let c = self.nodes[node_id].col;
        if self.nodes[node_id].deleted {
            return;
        }
        if !self.nodes[node_id].spill_targets.is_empty()
            || self.nodes[node_id].spill_blocked_range.is_some()
        {
            self.clear_node_spill(node_id, changed_cells.as_deref_mut());
        }
        let res = self.eval_node_value(node_id);
        match res {
            FormulaValue::Scalar(sc) => {
                self.set_scalar(s, r, c, sc);
            }
            FormulaValue::Lambda(_) => {
                self.set_scalar(s, r, c, FormulaScalar::Error(FormulaError::Calc));
            }
            FormulaValue::Array(arr) => {
                if arr.rows == 0 || arr.cols == 0 {
                    self.set_scalar(s, r, c, FormulaScalar::Error(FormulaError::Calc));
                    return;
                }
                if arr.rows == 1 && arr.cols == 1 {
                    let v = arr.items.into_iter().next().unwrap_or(FormulaScalar::Empty);
                    self.set_scalar(s, r, c, v);
                    return;
                }
                let r1 = r + arr.rows - 1;
                let c1 = c + arr.cols - 1;
                if r1 >= EXCEL_MAX_ROWS || c1 >= EXCEL_MAX_COLS {
                    self.set_scalar(s, r, c, FormulaScalar::Error(FormulaError::Spill));
                    return;
                }
                for dr in 0..arr.rows {
                    for dc in 0..arr.cols {
                        if dr == 0 && dc == 0 {
                            continue;
                        }
                        let rr = r + dr;
                        let cc = c + dc;
                        let k = cell_coord_key(rr, cc);
                        let sh = &self.sheets[s];
                        let owned_other = sh.spill_owner.get(&k).is_some_and(|&o| o != node_id);
                        if sh.formulas.contains_key(&k)
                            || owned_other
                            || !matches!(self.get_scalar(s, rr, cc), FormulaScalar::Empty)
                        {
                            self.set_scalar(s, r, c, FormulaScalar::Error(FormulaError::Spill));
                            self.nodes[node_id].spill_blocked_range = Some(SpillRange {
                                sheet: s,
                                r0: r,
                                c0: c,
                                r1,
                                c1,
                            });
                            self.blocked_spill_nodes.insert(node_id);
                            return;
                        }
                    }
                }
                let mut targets = Vec::with_capacity(arr.rows * arr.cols - 1);
                for dr in 0..arr.rows {
                    for dc in 0..arr.cols {
                        let rr = r + dr;
                        let cc = c + dc;
                        let val = arr
                            .items
                            .get(dr * arr.cols + dc)
                            .cloned()
                            .unwrap_or(FormulaScalar::Empty);
                        self.set_scalar(s, rr, cc, val);
                        if !(dr == 0 && dc == 0) {
                            let k = cell_coord_key(rr, cc);
                            self.sheets[s].spill_owner.insert(k, node_id);
                            targets.push(k);
                            if let Some(ref mut buf) = changed_cells {
                                buf.push((s, k));
                            }
                        }
                    }
                }
                self.nodes[node_id].spill_targets = targets;
                self.sheets[s].spills_by_anchor.insert(
                    cell_coord_key(r, c),
                    SpillRange {
                        sheet: s,
                        r0: r,
                        c0: c,
                        r1,
                        c1,
                    },
                );
            }
        }
    }

    fn propagate_spilled_changes(&mut self, initial_changes: Vec<(usize, u64)>) {
        let mut pending = initial_changes;
        let mut iterations = 0usize;
        while !pending.is_empty() && iterations < 128 {
            iterations += 1;
            let gen_id = self.next_dirty_gen();
            let mut dirty_list = std::mem::take(&mut self.dirty_list);
            dirty_list.clear();
            for (s, c_key) in pending.drain(..) {
                self.invalidate_lookup_cache_sheet(s);
                let Some(sh) = self.sheets.get(s) else {
                    continue;
                };
                Self::enqueue_cell_subscribers(
                    sh,
                    &self.blocked_spill_nodes,
                    &self.nodes,
                    s,
                    c_key,
                    &mut self.dirty_marks,
                    gen_id,
                    &mut dirty_list,
                );
            }
            let mut head = 0usize;
            while head < dirty_list.len() {
                let cur = dirty_list[head];
                head += 1;
                for &nxt in &self.adj_fwd[cur] {
                    if self.dirty_marks[nxt] != gen_id {
                        self.dirty_marks[nxt] = gen_id;
                        dirty_list.push(nxt);
                    }
                }
            }
            if dirty_list.is_empty() {
                self.dirty_list = dirty_list;
                break;
            }
            if dirty_list.len() > 1 {
                let ranks = &self.topo_rank;
                dirty_list.sort_unstable_by_key(|&nid| ranks[nid]);
            }
            for &node_id in &dirty_list {
                if self.topo_rank[node_id] != usize::MAX {
                    let ns = self.nodes[node_id].sheet;
                    self.invalidate_lookup_cache_sheet(ns);
                    self.eval_and_store_node(node_id, Some(&mut pending));
                }
            }
            self.dirty_list = dirty_list;
        }
    }

    pub fn recalculate(&mut self) {
        self.lookup_cache.clear();
        self.mru_key = None;
        self.mru_map = None;
        self.blocked_spill_nodes.clear();
        let mut changed: Vec<(usize, u64)> = Vec::new();
        for i in 0..self.topo_order.len() {
            let node_id = self.topo_order[i];
            self.eval_and_store_node(node_id, Some(&mut changed));
        }
        for i in 0..self.nodes.len() {
            if self.nodes[i].is_cyclic {
                let s = self.nodes[i].sheet;
                let r = self.nodes[i].row;
                let c = self.nodes[i].col;
                self.set_scalar(s, r, c, FormulaScalar::Error(FormulaError::Ref));
            }
        }
        if !changed.is_empty() {
            self.propagate_spilled_changes(changed);
        }
    }

    fn eval_node_value(&mut self, node_id: usize) -> FormulaValue {
        let node = &self.nodes[node_id];
        if node.is_cyclic {
            return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Ref));
        }
        let Some(ast) = node.ast.clone() else {
            return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value));
        };
        let s = node.sheet;
        let r = node.row;
        let c = node.col;
        let prev_s = self.cur_sheet;
        let prev_r = self.cur_row;
        let prev_c = self.cur_col;
        self.eval_steps = 0;
        self.active_defined_names.clear();
        self.cur_sheet = s;
        self.cur_row = r;
        self.cur_col = c;
        let res = self.eval_ast(&ast);
        self.active_defined_names.clear();
        self.cur_sheet = prev_s;
        self.cur_row = prev_r;
        self.cur_col = prev_c;
        res
    }

    fn eval_ast(&mut self, ast: &Ast) -> FormulaValue {
        self.eval_steps += 1;
        if self.eval_steps > MAX_EVAL_STEPS {
            return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Calc));
        }
        if self.eval_depth >= 128 {
            return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
        }
        self.eval_depth += 1;
        let res = self.eval_ast_inner(ast);
        self.eval_depth -= 1;
        res
    }

    fn eval_ast_inner(&mut self, ast: &Ast) -> FormulaValue {
        match ast {
            Ast::Lit(s) => FormulaValue::Scalar(s.clone()),
            Ast::Cell { sheet, row, col } => {
                let Some((s0, _)) = self.resolve_sheet_ref_range(self.cur_sheet, sheet.as_ref())
                else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Ref));
                };
                FormulaValue::Scalar(self.get_scalar(s0, *row, *col))
            }
            Ast::Name { sheet, name } => {
                if sheet.is_none()
                    && !self.scopes.is_empty()
                    && let Some(bound) = self.lookup_scope(name)
                {
                    return bound.unwrap_or(FormulaValue::Scalar(FormulaScalar::Empty));
                }
                let target_s = self
                    .resolve_sheet_ref_range(self.cur_sheet, sheet.as_ref())
                    .map(|(a, _)| a)
                    .unwrap_or(self.cur_sheet);
                let Some((dn_idx, resolved)) = self
                    .resolve_defined_name_idx(name, target_s)
                    .map(|(i, a)| (i, a.clone()))
                else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Name));
                };
                if self.active_defined_names.contains(&dn_idx) {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Ref));
                }
                self.active_defined_names.push(dn_idx);
                let prev_s = self.cur_sheet;
                self.cur_sheet = target_s;
                let res = self.eval_ast(&resolved);
                self.cur_sheet = prev_s;
                self.active_defined_names.pop();
                res
            }
            Ast::Spill { .. } => {
                let Some(res) = self.resolve_ref(ast) else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Ref));
                };
                let cr = match res {
                    Ok(v) => v,
                    Err(e) => return FormulaValue::Scalar(FormulaScalar::Error(e)),
                };
                let rows = cr.r1.saturating_sub(cr.r0) + 1;
                let cols = cr.c1.saturating_sub(cr.c0) + 1;
                if rows == 1 && cols == 1 {
                    return FormulaValue::Scalar(self.get_scalar(cr.sheet_start, cr.r0, cr.c0));
                }
                let Some(total) = rows.checked_mul(cols) else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                };
                if total > MAX_ARRAY_CELLS {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                }
                let mut items = Vec::with_capacity(total);
                for r in cr.r0..=cr.r1 {
                    for c in cr.c0..=cr.c1 {
                        items.push(self.get_scalar(cr.sheet_start, r, c));
                    }
                }
                FormulaValue::Array(ArrayVal { rows, cols, items })
            }
            Ast::Range {
                sheet,
                r0,
                c0,
                r1,
                c1,
            } => {
                let Some((s0, _)) = self.resolve_sheet_ref_range(self.cur_sheet, sheet.as_ref())
                else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Ref));
                };
                let sh_bounds = self.get_used_bounds(s0);
                let max_r = if *r1 >= 1_000_000 {
                    (*r1).min(sh_bounds.0.max(0) as usize)
                } else {
                    *r1
                };
                let max_c = if *c1 >= 16_000 {
                    (*c1).min(sh_bounds.1.max(0) as usize)
                } else {
                    *c1
                };
                if max_r < *r0 || max_c < *c0 {
                    return FormulaValue::Array(ArrayVal {
                        rows: 0,
                        cols: 0,
                        items: Vec::new(),
                    });
                }
                let rows = max_r - *r0 + 1;
                let cols = max_c - *c0 + 1;
                let Some(total) = rows.checked_mul(cols) else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                };
                if total > MAX_ARRAY_CELLS {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                }
                let mut items = Vec::with_capacity(total);
                for r in *r0..=max_r {
                    for c in *c0..=max_c {
                        items.push(self.get_scalar(s0, r, c));
                    }
                }
                FormulaValue::Array(ArrayVal { rows, cols, items })
            }
            Ast::Array { rows } => {
                let nr = rows.len();
                let nc = rows.first().map(|r| r.len()).unwrap_or(0);
                let Some(total) = nr.checked_mul(nc) else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                };
                if total > MAX_ARRAY_CELLS {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                }
                let mut items = Vec::with_capacity(total);
                for r in rows {
                    for item in r {
                        items.push(self.eval_ast(item).into_scalar());
                    }
                }
                FormulaValue::Array(ArrayVal {
                    rows: nr,
                    cols: nc,
                    items,
                })
            }
            Ast::StructuredRef { table, spec } => {
                let rr = match resolve_structured_ref_static(
                    &self.tables,
                    &self.table_idx_by_lower,
                    table.as_deref(),
                    spec,
                    self.cur_sheet,
                    self.cur_row,
                    self.cur_col,
                ) {
                    Ok(v) => v,
                    Err(e) => return FormulaValue::Scalar(FormulaScalar::Error(e)),
                };
                let rows = rr.r1.saturating_sub(rr.r0) + 1;
                let cols = rr.c1.saturating_sub(rr.c0) + 1;
                if rows == 1 && cols == 1 {
                    return FormulaValue::Scalar(self.get_scalar(rr.sheet_start, rr.r0, rr.c0));
                }
                let Some(total) = rows.checked_mul(cols) else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                };
                if total > MAX_ARRAY_CELLS {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                }
                let mut items = Vec::with_capacity(total);
                for r in rr.r0..=rr.r1 {
                    for c in rr.c0..=rr.c1 {
                        items.push(self.get_scalar(rr.sheet_start, r, c));
                    }
                }
                FormulaValue::Array(ArrayVal { rows, cols, items })
            }
            Ast::Union { .. } => FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value)),
            Ast::Unary {
                op: UnaryOp::ImplicitIntersect,
                arg,
            } => {
                if let Some(res) = self.resolve_ref(arg) {
                    let rr = match res {
                        Ok(v) => v,
                        Err(e) => return FormulaValue::Scalar(FormulaScalar::Error(e)),
                    };
                    if rr.r0 == rr.r1 && rr.c0 == rr.c1 {
                        return FormulaValue::Scalar(self.get_scalar(rr.sheet_start, rr.r0, rr.c0));
                    }
                    if rr.c0 == rr.c1 {
                        if self.cur_row >= rr.r0 && self.cur_row <= rr.r1 {
                            return FormulaValue::Scalar(self.get_scalar(
                                rr.sheet_start,
                                self.cur_row,
                                rr.c0,
                            ));
                        }
                        return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value));
                    }
                    if rr.r0 == rr.r1 {
                        if self.cur_col >= rr.c0 && self.cur_col <= rr.c1 {
                            return FormulaValue::Scalar(self.get_scalar(
                                rr.sheet_start,
                                rr.r0,
                                self.cur_col,
                            ));
                        }
                        return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value));
                    }
                    if self.cur_row >= rr.r0
                        && self.cur_row <= rr.r1
                        && self.cur_col >= rr.c0
                        && self.cur_col <= rr.c1
                    {
                        return FormulaValue::Scalar(self.get_scalar(
                            rr.sheet_start,
                            self.cur_row,
                            self.cur_col,
                        ));
                    }
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value));
                }
                match self.eval_ast(arg) {
                    FormulaValue::Scalar(s) => FormulaValue::Scalar(s),
                    FormulaValue::Array(a) => FormulaValue::Scalar(
                        a.items.into_iter().next().unwrap_or(FormulaScalar::Empty),
                    ),
                    FormulaValue::Lambda(_) => {
                        FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value))
                    }
                }
            }
            Ast::Unary { op, arg } => match self.eval_ast(arg) {
                FormulaValue::Array(arr) => FormulaValue::Array(ArrayVal {
                    rows: arr.rows,
                    cols: arr.cols,
                    items: arr
                        .items
                        .iter()
                        .map(|it| match coerce_to_number(it) {
                            Ok(n) => FormulaScalar::Number(match op {
                                UnaryOp::Plus | UnaryOp::ImplicitIntersect => n,
                                UnaryOp::Minus => -n,
                            }),
                            Err(e) => FormulaScalar::Error(e),
                        })
                        .collect(),
                }),
                other => {
                    let v = other.into_scalar();
                    match coerce_to_number(&v) {
                        Ok(n) => FormulaValue::Scalar(FormulaScalar::Number(match op {
                            UnaryOp::Plus | UnaryOp::ImplicitIntersect => n,
                            UnaryOp::Minus => -n,
                        })),
                        Err(e) => FormulaValue::Scalar(FormulaScalar::Error(e)),
                    }
                }
            },
            Ast::Percent { arg } => match self.eval_ast(arg) {
                FormulaValue::Array(arr) => FormulaValue::Array(ArrayVal {
                    rows: arr.rows,
                    cols: arr.cols,
                    items: arr
                        .items
                        .iter()
                        .map(|it| match coerce_to_number(it) {
                            Ok(n) => FormulaScalar::Number(n / 100.0),
                            Err(e) => FormulaScalar::Error(e),
                        })
                        .collect(),
                }),
                other => {
                    let v = other.into_scalar();
                    match coerce_to_number(&v) {
                        Ok(n) => FormulaValue::Scalar(FormulaScalar::Number(n / 100.0)),
                        Err(e) => FormulaValue::Scalar(FormulaScalar::Error(e)),
                    }
                }
            },
            Ast::Binary { op, left, right } => self.eval_binary(*op, left, right),
            Ast::Invoke { callee, args } => match self.eval_ast(callee) {
                FormulaValue::Lambda(lam) => {
                    let mut arg_vals = Vec::with_capacity(args.len());
                    for a in args {
                        arg_vals.push(self.eval_ast(a));
                    }
                    self.invoke_lambda_val(&lam, arg_vals)
                }
                FormulaValue::Scalar(FormulaScalar::Error(e)) => {
                    FormulaValue::Scalar(FormulaScalar::Error(e))
                }
                _ => FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value)),
            },
            Ast::Call { target, args } => {
                if !self.scopes.is_empty()
                    && let Some(bound) = self.lookup_scope(target.as_str())
                {
                    return match bound {
                        Some(FormulaValue::Lambda(lam)) => {
                            let mut arg_vals = Vec::with_capacity(args.len());
                            for a in args {
                                arg_vals.push(self.eval_ast(a));
                            }
                            self.invoke_lambda_val(&lam, arg_vals)
                        }
                        Some(FormulaValue::Scalar(FormulaScalar::Error(e))) => {
                            FormulaValue::Scalar(FormulaScalar::Error(e))
                        }
                        _ => FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value)),
                    };
                }
                evaluate_function(self, target, args)
            }
        }
    }

    #[inline]
    fn try_eval_simple_scalar<'a>(&'a self, ast: &'a Ast) -> Option<&'a FormulaScalar> {
        match ast {
            Ast::Lit(s) => Some(s),
            Ast::Cell {
                sheet: None,
                row,
                col,
            } => Some(
                self.get_scalar_ref(self.cur_sheet, *row, *col)
                    .unwrap_or(&FormulaScalar::Empty),
            ),
            _ => None,
        }
    }

    fn eval_binary(&mut self, op: BinaryOp, left: &Ast, right: &Ast) -> FormulaValue {
        if matches!(op, BinaryOp::Intersect | BinaryOp::Range) {
            let mut active_dns = Vec::new();
            return match self.resolve_binary_ref_inner(op, left, right, &mut active_dns) {
                Some(Ok(rr)) => {
                    let sh_bounds = self.get_used_bounds(rr.sheet_start);
                    let max_r = if rr.r1 >= 1_000_000 {
                        rr.r1.min(sh_bounds.0.max(0) as usize)
                    } else {
                        rr.r1
                    };
                    let max_c = if rr.c1 >= 16_000 {
                        rr.c1.min(sh_bounds.1.max(0) as usize)
                    } else {
                        rr.c1
                    };
                    if max_r < rr.r0 || max_c < rr.c0 {
                        return FormulaValue::Array(ArrayVal {
                            rows: 0,
                            cols: 0,
                            items: Vec::new(),
                        });
                    }
                    if rr.r0 == max_r && rr.c0 == max_c {
                        return FormulaValue::Scalar(self.get_scalar(rr.sheet_start, rr.r0, rr.c0));
                    }
                    let rows = max_r - rr.r0 + 1;
                    let cols = max_c - rr.c0 + 1;
                    let Some(total) = rows.checked_mul(cols) else {
                        return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                    };
                    if total > MAX_ARRAY_CELLS {
                        return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                    }
                    let mut items = Vec::with_capacity(total);
                    for r in rr.r0..=max_r {
                        for c in rr.c0..=max_c {
                            items.push(self.get_scalar(rr.sheet_start, r, c));
                        }
                    }
                    FormulaValue::Array(ArrayVal { rows, cols, items })
                }
                Some(Err(e)) => FormulaValue::Scalar(FormulaScalar::Error(e)),
                None => FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value)),
            };
        }
        if let (Some(ls), Some(rs)) = (
            self.try_eval_simple_scalar(left),
            self.try_eval_simple_scalar(right),
        ) {
            return FormulaValue::Scalar(eval_binary_scalar(op, ls, rs));
        }
        let lv = self.eval_ast(left);
        if let FormulaValue::Scalar(FormulaScalar::Error(e)) = lv {
            return FormulaValue::Scalar(FormulaScalar::Error(e));
        }
        if matches!(lv, FormulaValue::Lambda(_)) {
            return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value));
        }
        let rv = self.eval_ast(right);
        if let FormulaValue::Scalar(FormulaScalar::Error(e)) = rv {
            return FormulaValue::Scalar(FormulaScalar::Error(e));
        }
        if matches!(rv, FormulaValue::Lambda(_)) {
            return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value));
        }
        match (&lv, &rv) {
            (FormulaValue::Array(_), _) | (_, FormulaValue::Array(_)) => {
                let (lr, lc, l_items) = match &lv {
                    FormulaValue::Array(a) => (a.rows, a.cols, Some(&a.items)),
                    _ => (1, 1, None),
                };
                let (rr, rc, r_items) = match &rv {
                    FormulaValue::Array(a) => (a.rows, a.cols, Some(&a.items)),
                    _ => (1, 1, None),
                };
                let rows = lr.max(rr);
                let cols = lc.max(rc);
                if (lr != 1 && lr != rows)
                    || (rr != 1 && rr != rows)
                    || (lc != 1 && lc != cols)
                    || (rc != 1 && rc != cols)
                {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Na));
                }
                let Some(total) = rows.checked_mul(cols) else {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                };
                if total > MAX_ARRAY_CELLS {
                    return FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Num));
                }
                let l_scalar = match &lv {
                    FormulaValue::Scalar(s) => s,
                    _ => &FormulaScalar::Empty,
                };
                let r_scalar = match &rv {
                    FormulaValue::Scalar(s) => s,
                    _ => &FormulaScalar::Empty,
                };
                let mut items = Vec::with_capacity(total);
                for r in 0..rows {
                    let lr_idx = if lr == 1 { 0 } else { r };
                    let rr_idx = if rr == 1 { 0 } else { r };
                    for c in 0..cols {
                        let lc_idx = if lc == 1 { 0 } else { c };
                        let rc_idx = if rc == 1 { 0 } else { c };
                        let ls = match l_items {
                            Some(arr) => &arr[lr_idx * lc + lc_idx],
                            None => l_scalar,
                        };
                        let rs = match r_items {
                            Some(arr) => &arr[rr_idx * rc + rc_idx],
                            None => r_scalar,
                        };
                        items.push(eval_binary_scalar(op, ls, rs));
                    }
                }
                FormulaValue::Array(ArrayVal { rows, cols, items })
            }
            (FormulaValue::Scalar(ls), FormulaValue::Scalar(rs)) => {
                FormulaValue::Scalar(eval_binary_scalar(op, ls, rs))
            }
            _ => FormulaValue::Scalar(FormulaScalar::Error(FormulaError::Value)),
        }
    }

    pub fn get_cell(&self, sheet: usize, row: usize, col: usize) -> FormulaScalar {
        self.get_scalar(sheet, row, col)
    }

    pub fn get_formula(&self, sheet: usize, row: usize, col: usize) -> Option<&str> {
        self.sheets
            .get(sheet)?
            .formulas
            .get(&cell_coord_key(row, col))
            .map(|&fid| self.nodes[fid].formula.as_str())
    }

    pub fn set_cell(
        &mut self,
        sheet: usize,
        row: usize,
        col: usize,
        seed: CellSeed,
    ) -> Result<(), String> {
        if sheet >= self.sheets.len() {
            return Err("Sheet index out of range".to_owned());
        }
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return Err("Cell coordinate out of bounds".to_owned());
        }
        let key = cell_coord_key(row, col);
        match seed {
            CellSeed::Formula { formula, value } => {
                self.lookup_cache.clear();
                self.mru_key = None;
                self.mru_map = None;
                let ast = parse_formula_ast(&formula).ok().map(Arc::new);
                if let Some(&node_id) = self.sheets[sheet].formulas.get(&key) {
                    self.clear_node_spill(node_id, None);
                    self.nodes[node_id].formula = formula;
                    self.nodes[node_id].ast = ast;
                    self.nodes[node_id].deleted = false;
                } else {
                    let node_id = self.nodes.len();
                    self.nodes.push(FormulaNode {
                        sheet,
                        row,
                        col,
                        formula,
                        ast,
                        deleted: false,
                        is_cyclic: false,
                        spill_targets: Vec::new(),
                        spill_blocked_range: None,
                    });
                    self.sheets[sheet].formulas.insert(key, node_id);
                    let list = self.sheets[sheet]
                        .formula_rows_by_col
                        .entry(col)
                        .or_default();
                    let pos = list.partition_point(|&(er, _)| er < row);
                    list.insert(pos, (row, node_id));
                }
                self.set_scalar(sheet, row, col, value);
                self.build_dag();
                self.recalculate();
                Ok(())
            }
            CellSeed::Scalar(s) => {
                self.invalidate_lookup_cache_sheet(sheet);
                let existing_formula = self.sheets[sheet].formulas.remove(&key);
                let was_cyclic = existing_formula.is_some_and(|fid| self.nodes[fid].is_cyclic);
                let mut secondary: Vec<(usize, u64)> = Vec::new();
                if let Some(fid) = existing_formula {
                    if let Some(list) = self.sheets[sheet].formula_rows_by_col.get_mut(&col) {
                        let pos = list.partition_point(|&(er, _)| er < row);
                        if pos < list.len() && list[pos] == (row, fid) {
                            list.remove(pos);
                        } else if let Some(idx) = list.iter().position(|&x| x == (row, fid)) {
                            list.remove(idx);
                        }
                    }
                    self.clear_node_spill(fid, Some(&mut secondary));
                    self.nodes[fid].ast = None;
                    self.nodes[fid].deleted = true;
                    self.nodes[fid].is_cyclic = false;
                }
                if was_cyclic {
                    self.set_scalar(sheet, row, col, s);
                    self.build_dag();
                    self.recalculate();
                    return Ok(());
                }

                let existing_spill_owner = if !matches!(s, FormulaScalar::Empty) {
                    self.sheets[sheet].spill_owner.remove(&key)
                } else {
                    self.sheets[sheet].spill_owner.get(&key).copied()
                };
                self.set_scalar(sheet, row, col, s);

                let gen_id = self.next_dirty_gen();
                let mut dirty_list = std::mem::take(&mut self.dirty_list);
                dirty_list.clear();
                if let Some(fid) = existing_formula {
                    let transferred = std::mem::take(&mut self.adj_fwd[fid]);
                    let p_subs = self.sheets[sheet].point_subs.entry(key).or_default();
                    for &nxt in &transferred {
                        if !p_subs.contains(&nxt) {
                            p_subs.push(nxt);
                        }
                    }
                    for nxt in transferred {
                        if self.dirty_marks[nxt] != gen_id {
                            self.dirty_marks[nxt] = gen_id;
                            dirty_list.push(nxt);
                        }
                    }
                }
                if let Some(owner_id) = existing_spill_owner
                    && self.dirty_marks[owner_id] != gen_id
                {
                    self.dirty_marks[owner_id] = gen_id;
                    dirty_list.push(owner_id);
                }
                Self::enqueue_cell_subscribers(
                    &self.sheets[sheet],
                    &self.blocked_spill_nodes,
                    &self.nodes,
                    sheet,
                    key,
                    &mut self.dirty_marks,
                    gen_id,
                    &mut dirty_list,
                );
                let mut head = 0usize;
                while head < dirty_list.len() {
                    let cur = dirty_list[head];
                    head += 1;
                    for &nxt in &self.adj_fwd[cur] {
                        if self.dirty_marks[nxt] != gen_id {
                            self.dirty_marks[nxt] = gen_id;
                            dirty_list.push(nxt);
                        }
                    }
                }
                if !dirty_list.is_empty() {
                    if dirty_list.len() > 1 {
                        let ranks = &self.topo_rank;
                        dirty_list.sort_unstable_by_key(|&nid| ranks[nid]);
                    }
                    for &node_id in &dirty_list {
                        if self.topo_rank[node_id] != usize::MAX {
                            let ns = self.nodes[node_id].sheet;
                            if ns != sheet {
                                self.invalidate_lookup_cache_sheet(ns);
                            }
                            self.eval_and_store_node(node_id, Some(&mut secondary));
                        }
                    }
                }
                self.dirty_list = dirty_list;
                if !secondary.is_empty() {
                    self.propagate_spilled_changes(secondary);
                }
                Ok(())
            }
        }
    }

    pub fn get_precedents(&self, sheet: usize, row: usize, col: usize) -> Vec<CellCoord> {
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return Vec::new();
        }
        let Some(sh) = self.sheets.get(sheet) else {
            return Vec::new();
        };
        let Some(&fid) = sh.formulas.get(&cell_coord_key(row, col)) else {
            return Vec::new();
        };
        let Some(ast) = self.nodes[fid].ast.as_deref() else {
            return Vec::new();
        };
        let mut deps = Vec::new();
        let mut stack: Vec<DagWork<'_>> = Vec::new();
        let sheets = &self.sheets;
        let sheet_idx = &self.sheet_idx_by_lower;
        let defined_names = &self.defined_names;
        let defined_name_map = &self.defined_name_map;
        let mut res_sheet = |curr: usize, sref: Option<&SheetRef>| -> Option<(usize, usize)> {
            let Some(sr) = sref else {
                return Some((curr, curr));
            };
            let s0 = if sheets.len() <= 16 {
                sheets
                    .iter()
                    .position(|sh| sh.name.eq_ignore_ascii_case(&sr.sheet_start))?
            } else {
                *sheet_idx.get(&sr.sheet_start.to_lowercase())?
            };
            if let Some(end_name) = &sr.sheet_end {
                let s1 = if sheets.len() <= 16 {
                    sheets
                        .iter()
                        .position(|sh| sh.name.eq_ignore_ascii_case(end_name))?
                } else {
                    *sheet_idx.get(&end_name.to_lowercase())?
                };
                Some(if s0 <= s1 { (s0, s1) } else { (s1, s0) })
            } else {
                Some((s0, s0))
            }
        };
        let mut bounds_fn = |si: usize| -> (isize, isize) {
            sheets
                .get(si)
                .map(|sh| (sh.max_row, sh.max_col))
                .unwrap_or((-1, -1))
        };
        let mut res_dn = |nm: &str, si: usize| -> Option<&Ast> {
            let up = nm.to_ascii_uppercase();
            if let Some(&idx) = defined_name_map.get(&(Some(si), up.clone())) {
                return defined_names[idx].ast.as_deref();
            }
            defined_name_map
                .get(&(None, up))
                .and_then(|&idx| defined_names[idx].ast.as_deref())
        };
        let tables = &self.tables;
        let table_idx_by_lower = &self.table_idx_by_lower;
        let mut res_sref = |t_name: Option<&str>, spec: &str, si: usize| -> Option<DepTarget> {
            resolve_structured_ref_static(tables, table_idx_by_lower, t_name, spec, si, row, col)
                .ok()
                .map(|rr| DepTarget {
                    sheet_start: rr.sheet_start,
                    sheet_end: rr.sheet_end,
                    r0: rr.r0,
                    c0: rr.c0,
                    r1: rr.r1,
                    c1: rr.c1,
                })
        };
        collect_dependencies_into(
            ast,
            sheet,
            true,
            &mut res_sheet,
            &mut bounds_fn,
            &mut res_dn,
            &mut res_sref,
            &mut deps,
            &mut stack,
        );
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for d in deps {
            for s in d.sheet_start..=d.sheet_end {
                let Some(ts) = self.sheets.get(s) else {
                    continue;
                };
                let max_r = d.r1.min(d.r0.max(ts.max_row.max(0) as usize));
                let max_c = d.c1.min(d.c0.max(ts.max_col.max(0) as usize));
                for r in d.r0..=max_r {
                    for c in d.c0..=max_c {
                        if seen.insert((s, r, c)) {
                            out.push(CellCoord {
                                sheet: s,
                                sheet_name: ts.name.clone(),
                                row: r,
                                col: c,
                            });
                        }
                    }
                }
            }
        }
        out
    }

    pub fn get_dependents(&self, sheet: usize, row: usize, col: usize) -> Vec<CellCoord> {
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return Vec::new();
        }
        let Some(sh) = self.sheets.get(sheet) else {
            return Vec::new();
        };
        let key = cell_coord_key(row, col);
        let mut nids = HashSet::new();
        if let Some(subs) = sh.point_subs.get(&key) {
            nids.extend(subs.iter().copied());
        }
        if let Some(b_indices) = sh.range_subs_by_col.get(&col) {
            for &b_idx in b_indices {
                let bucket = &sh.range_subs[b_idx];
                if row >= bucket.r0 && row <= bucket.r1 && col >= bucket.c0 && col <= bucket.c1 {
                    nids.extend(bucket.node_ids.iter().copied());
                }
            }
        }
        for &b_idx in &sh.wide_range_subs {
            let bucket = &sh.range_subs[b_idx];
            if row >= bucket.r0 && row <= bucket.r1 && col >= bucket.c0 && col <= bucket.c1 {
                nids.extend(bucket.node_ids.iter().copied());
            }
        }
        if let Some(&fid) = sh.formulas.get(&key) {
            nids.extend(self.adj_fwd[fid].iter().copied());
        }
        let mut out: Vec<CellCoord> = nids
            .into_iter()
            .map(|nid| {
                let n = &self.nodes[nid];
                CellCoord {
                    sheet: n.sheet,
                    sheet_name: self.sheets[n.sheet].name.clone(),
                    row: n.row,
                    col: n.col,
                }
            })
            .collect();
        out.sort_by_key(|c| (c.sheet, c.row, c.col));
        out
    }

    pub fn get_spill_range(&self, sheet: usize, row: usize, col: usize) -> Option<SpillRange> {
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return None;
        }
        let sh = self.sheets.get(sheet)?;
        let key = cell_coord_key(row, col);
        if let Some(&sr) = sh.spills_by_anchor.get(&key) {
            return Some(sr);
        }
        let &owner = sh.spill_owner.get(&key)?;
        let n = &self.nodes[owner];
        sh.spills_by_anchor
            .get(&cell_coord_key(n.row, n.col))
            .copied()
    }

    pub fn is_date_cell(&self, sheet: usize, row: usize, col: usize) -> bool {
        let Some(sh) = self.sheets.get(sheet) else {
            return false;
        };
        if row >= EXCEL_MAX_ROWS || col >= EXCEL_MAX_COLS {
            return false;
        }
        sh.date_cells.contains(&cell_coord_key(row, col))
    }

    pub fn sheet_values(&self, sheet: usize) -> Vec<Vec<FormulaScalar>> {
        let Some(sh) = self.sheets.get(sheet) else {
            return Vec::new();
        };
        if sh.max_row < 0 {
            return Vec::new();
        }
        let num_rows = (sh.max_row as usize) + 1;
        let mut out = Vec::with_capacity(num_rows);
        for r in 0..num_rows {
            let row_slice = sh
                .pages
                .get(r >> PAGE_SHIFT)
                .and_then(|opt| opt.as_ref())
                .and_then(|page| page.get(r & PAGE_MASK));
            out.push(row_slice.cloned().unwrap_or_default());
        }
        out
    }

    pub fn sparse_sheet_values(&self, sheet: usize) -> Vec<(usize, Vec<FormulaScalar>)> {
        let Some(sh) = self.sheets.get(sheet) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (p_idx, opt_page) in sh.pages.iter().enumerate() {
            let Some(page) = opt_page.as_ref() else {
                continue;
            };
            let base = p_idx << PAGE_SHIFT;
            for (slot, row) in page.iter().enumerate() {
                if !row.is_empty() {
                    out.push((base + slot, row.clone()));
                }
            }
        }
        out
    }

    pub fn to_xlsx_bytes(&self, compression_level: u32) -> Result<Vec<u8>, XlsxError> {
        let mut sheet_inputs = Vec::with_capacity(self.sheets.len());
        for (s_idx, sh) in self.sheets.iter().enumerate() {
            let max_r = if sh.max_row < 0 {
                0
            } else {
                (sh.max_row as usize) + 1
            };
            let mut out_rows = Vec::with_capacity(max_r);
            for r in 0..max_r {
                let row_ref = sh
                    .pages
                    .get(r >> PAGE_SHIFT)
                    .and_then(|opt| opt.as_ref())
                    .and_then(|page| page.get(r & PAGE_MASK));
                let len = row_ref.map(|x| x.len()).unwrap_or(0);
                let mut out_row = Vec::with_capacity(len);
                for c in 0..len {
                    let scalar = &row_ref.unwrap()[c];
                    let val_cell = scalar_to_cell_input(scalar);
                    if let Some(&fid) = sh.formulas.get(&cell_coord_key(r, c)) {
                        out_row.push(CellInput::Formula {
                            formula: self.nodes[fid].formula.clone(),
                            val: Box::new(val_cell),
                        });
                    } else {
                        out_row.push(val_cell);
                    }
                }
                out_rows.push(out_row);
            }
            let _ = s_idx;
            sheet_inputs.push(SheetInput {
                name: sh.name.clone(),
                headers: None,
                rows: out_rows,
                col_widths: Vec::new(),
                freeze_pane: None,
                auto_filter: None,
                auto_filter_all: false,
                merges: Vec::new(),
            });
        }
        let mut out = Vec::new();
        write_workbook(
            &mut out,
            &sheet_inputs,
            true,
            compression_level,
            self.date1904,
            false,
        )?;
        Ok(out)
    }
}

impl FormulaEngineCore {
    fn resolve_binary_ref_inner(
        &self,
        op: BinaryOp,
        left: &Ast,
        right: &Ast,
        active_dns: &mut Vec<usize>,
    ) -> Option<Result<ResolvedRange, FormulaError>> {
        let r1 = match self.resolve_ref_inner(left, active_dns)? {
            Ok(v) => v,
            Err(e) => return Some(Err(e)),
        };
        let r2 = match self.resolve_ref_inner(right, active_dns)? {
            Ok(v) => v,
            Err(e) => return Some(Err(e)),
        };
        match op {
            BinaryOp::Range => Some(Ok(ResolvedRange {
                sheet_start: r1.sheet_start,
                sheet_end: r1.sheet_end,
                r0: r1.r0.min(r2.r0),
                c0: r1.c0.min(r2.c0),
                r1: r1.r1.max(r2.r1),
                c1: r1.c1.max(r2.c1),
            })),
            BinaryOp::Intersect => {
                if r1.sheet_start != r2.sheet_start
                    || r1.sheet_end != r2.sheet_end
                    || r1.sheet_start != r1.sheet_end
                {
                    return Some(Err(FormulaError::Null));
                }
                let rr0 = r1.r0.max(r2.r0);
                let cc0 = r1.c0.max(r2.c0);
                let rr1 = r1.r1.min(r2.r1);
                let cc1 = r1.c1.min(r2.c1);
                if rr0 > rr1 || cc0 > cc1 {
                    Some(Err(FormulaError::Null))
                } else {
                    Some(Ok(ResolvedRange {
                        sheet_start: r1.sheet_start,
                        sheet_end: r1.sheet_start,
                        r0: rr0,
                        c0: cc0,
                        r1: rr1,
                        c1: cc1,
                    }))
                }
            }
            _ => None,
        }
    }

    fn resolve_ref_inner(
        &self,
        ast: &Ast,
        active_dns: &mut Vec<usize>,
    ) -> Option<Result<ResolvedRange, FormulaError>> {
        match ast {
            Ast::Cell { sheet, row, col } => {
                match self.resolve_sheet_ref_range(self.cur_sheet, sheet.as_ref()) {
                    Some((s0, s1)) => Some(Ok(ResolvedRange {
                        sheet_start: s0,
                        sheet_end: s1,
                        r0: *row,
                        c0: *col,
                        r1: *row,
                        c1: *col,
                    })),
                    None => Some(Err(FormulaError::Ref)),
                }
            }
            Ast::Range {
                sheet,
                r0,
                c0,
                r1,
                c1,
            } => match self.resolve_sheet_ref_range(self.cur_sheet, sheet.as_ref()) {
                Some((s0, s1)) => Some(Ok(ResolvedRange {
                    sheet_start: s0,
                    sheet_end: s1,
                    r0: *r0,
                    c0: *c0,
                    r1: *r1,
                    c1: *c1,
                })),
                None => Some(Err(FormulaError::Ref)),
            },
            Ast::Name { sheet, name } => {
                if sheet.is_none() && !self.scopes.is_empty() && self.lookup_scope(name).is_some() {
                    return None;
                }
                let target = self
                    .resolve_sheet_ref_range(self.cur_sheet, sheet.as_ref())
                    .map(|(a, _)| a)
                    .unwrap_or(self.cur_sheet);
                match self.resolve_defined_name_idx(name, target) {
                    Some((dn_idx, resolved)) => {
                        if active_dns.contains(&dn_idx) {
                            return Some(Err(FormulaError::Ref));
                        }
                        active_dns.push(dn_idx);
                        let res = self.resolve_ref_inner(resolved, active_dns);
                        active_dns.pop();
                        res
                    }
                    None => Some(Err(FormulaError::Name)),
                }
            }
            Ast::Spill { target } => {
                let rr = match self.resolve_ref_inner(target, active_dns)? {
                    Ok(v) => v,
                    Err(e) => return Some(Err(e)),
                };
                let Some(sh) = self.sheets.get(rr.sheet_start) else {
                    return Some(Err(FormulaError::Ref));
                };
                let key = cell_coord_key(rr.r0, rr.c0);
                if let Some(sp) = sh.spills_by_anchor.get(&key) {
                    return Some(Ok(ResolvedRange {
                        sheet_start: sp.sheet,
                        sheet_end: sp.sheet,
                        r0: sp.r0,
                        c0: sp.c0,
                        r1: sp.r1,
                        c1: sp.c1,
                    }));
                }
                if !sh.formulas.contains_key(&key) {
                    return Some(Err(FormulaError::Ref));
                }
                if matches!(
                    self.get_scalar(rr.sheet_start, rr.r0, rr.c0),
                    FormulaScalar::Error(FormulaError::Spill)
                ) {
                    return Some(Err(FormulaError::Spill));
                }
                Some(Ok(rr))
            }
            Ast::Binary {
                op: op @ (BinaryOp::Range | BinaryOp::Intersect),
                left,
                right,
            } => self.resolve_binary_ref_inner(*op, left, right, active_dns),
            Ast::StructuredRef { table, spec } => Some(resolve_structured_ref_static(
                &self.tables,
                &self.table_idx_by_lower,
                table.as_deref(),
                spec,
                self.cur_sheet,
                self.cur_row,
                self.cur_col,
            )),
            Ast::Unary {
                op: UnaryOp::ImplicitIntersect,
                arg,
            } => {
                let rr = match self.resolve_ref_inner(arg, active_dns)? {
                    Ok(v) => v,
                    Err(e) => return Some(Err(e)),
                };
                if rr.r0 == rr.r1 && rr.c0 == rr.c1 {
                    Some(Ok(rr))
                } else if rr.c0 == rr.c1 && self.cur_row >= rr.r0 && self.cur_row <= rr.r1 {
                    Some(Ok(ResolvedRange {
                        sheet_start: rr.sheet_start,
                        sheet_end: rr.sheet_start,
                        r0: self.cur_row,
                        c0: rr.c0,
                        r1: self.cur_row,
                        c1: rr.c0,
                    }))
                } else if rr.r0 == rr.r1 && self.cur_col >= rr.c0 && self.cur_col <= rr.c1 {
                    Some(Ok(ResolvedRange {
                        sheet_start: rr.sheet_start,
                        sheet_end: rr.sheet_start,
                        r0: rr.r0,
                        c0: self.cur_col,
                        r1: rr.r0,
                        c1: self.cur_col,
                    }))
                } else if self.cur_row >= rr.r0
                    && self.cur_row <= rr.r1
                    && self.cur_col >= rr.c0
                    && self.cur_col <= rr.c1
                {
                    Some(Ok(ResolvedRange {
                        sheet_start: rr.sheet_start,
                        sheet_end: rr.sheet_start,
                        r0: self.cur_row,
                        c0: self.cur_col,
                        r1: self.cur_row,
                        c1: self.cur_col,
                    }))
                } else {
                    Some(Err(FormulaError::Value))
                }
            }
            _ => None,
        }
    }
}

fn scalar_to_cell_input(s: &FormulaScalar) -> CellInput {
    match s {
        FormulaScalar::Empty => CellInput::Null,
        FormulaScalar::Number(n) => {
            if n.fract() == 0.0 && *n >= (i64::MIN as f64) && *n <= (i64::MAX as f64) {
                CellInput::Int(*n as i64)
            } else {
                CellInput::Float(*n)
            }
        }
        FormulaScalar::Bool(b) => CellInput::Bool(*b),
        FormulaScalar::Str(txt) => CellInput::Str(txt.clone()),
        FormulaScalar::Error(e) => CellInput::Error(e.as_str().to_owned()),
    }
}

fn eval_binary_scalar(op: BinaryOp, lv: &FormulaScalar, rv: &FormulaScalar) -> FormulaScalar {
    if let FormulaScalar::Error(e) = lv {
        return FormulaScalar::Error(*e);
    }
    if let FormulaScalar::Error(e) = rv {
        return FormulaScalar::Error(*e);
    }
    match op {
        BinaryOp::Concat => match (coerce_to_string(lv), coerce_to_string(rv)) {
            (Ok(a), Ok(b)) => {
                if a.encode_utf16().count() + b.encode_utf16().count() > MAX_EXCEL_STR_LEN {
                    FormulaScalar::Error(FormulaError::Value)
                } else {
                    FormulaScalar::Str(a + &b)
                }
            }
            (Err(e), _) | (_, Err(e)) => FormulaScalar::Error(e),
        },
        BinaryOp::Eq | BinaryOp::Ne | BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge => {
            match compare_scalars(lv, rv) {
                Err(e) => FormulaScalar::Error(e),
                Ok(cmp) => FormulaScalar::Bool(match op {
                    BinaryOp::Eq => cmp == 0,
                    BinaryOp::Ne => cmp != 0,
                    BinaryOp::Lt => cmp < 0,
                    BinaryOp::Le => cmp <= 0,
                    BinaryOp::Gt => cmp > 0,
                    BinaryOp::Ge => cmp >= 0,
                    _ => false,
                }),
            }
        }
        BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Div | BinaryOp::Pow => {
            let a = match coerce_to_number(lv) {
                Ok(n) => n,
                Err(e) => return FormulaScalar::Error(e),
            };
            let b = match coerce_to_number(rv) {
                Ok(n) => n,
                Err(e) => return FormulaScalar::Error(e),
            };
            let res = match op {
                BinaryOp::Add => a + b,
                BinaryOp::Sub => a - b,
                BinaryOp::Mul => a * b,
                BinaryOp::Div => {
                    if b == 0.0 {
                        return FormulaScalar::Error(FormulaError::Div0);
                    }
                    a / b
                }
                BinaryOp::Pow => {
                    if a == 0.0 && b == 0.0 {
                        return FormulaScalar::Error(FormulaError::Num);
                    }
                    if a == 0.0 && b < 0.0 {
                        return FormulaScalar::Error(FormulaError::Div0);
                    }
                    a.powf(b)
                }
                _ => unreachable!(),
            };
            if res.is_finite() {
                FormulaScalar::Number(if res == 0.0 { 0.0 } else { res })
            } else {
                FormulaScalar::Error(FormulaError::Num)
            }
        }
        BinaryOp::Range | BinaryOp::Intersect => FormulaScalar::Error(FormulaError::Value),
    }
}

impl EvalHost for FormulaEngineCore {
    #[inline]
    fn current_sheet(&self) -> usize {
        self.cur_sheet
    }
    #[inline]
    fn current_row(&self) -> usize {
        self.cur_row
    }
    #[inline]
    fn current_col(&self) -> usize {
        self.cur_col
    }
    #[inline]
    fn date1904(&self) -> bool {
        self.date1904
    }
    fn eval_expr(&mut self, ast: &Ast) -> FormulaValue {
        self.eval_ast(ast)
    }
    fn resolve_ref(&self, ast: &Ast) -> Option<Result<ResolvedRange, FormulaError>> {
        self.resolve_ref_inner(ast, &mut Vec::new())
    }
    #[inline]
    fn get_cell_scalar(&self, sheet: usize, row: usize, col: usize) -> FormulaScalar {
        self.get_scalar(sheet, row, col)
    }
    #[inline]
    fn get_used_bounds(&self, sheet: usize) -> (isize, isize) {
        self.sheets
            .get(sheet)
            .map(|sh| (sh.max_row, sh.max_col))
            .unwrap_or((-1, -1))
    }
    fn for_each_range_non_empty(
        &self,
        cr: ResolvedRange,
        f: &mut dyn FnMut(&FormulaScalar) -> Result<(), FormulaError>,
    ) -> Result<(), FormulaError> {
        for s in cr.sheet_start..=cr.sheet_end {
            let Some(sh) = self.sheets.get(s) else {
                continue;
            };
            if sh.max_row < 0 || sh.max_col < 0 {
                continue;
            }
            let r_end = cr.r1.min(sh.max_row as usize);
            let c_end = cr.c1.min(sh.max_col as usize);
            if r_end < cr.r0 || c_end < cr.c0 {
                continue;
            }
            let p_start = cr.r0 >> PAGE_SHIFT;
            let p_end = (r_end >> PAGE_SHIFT).min(sh.pages.len().saturating_sub(1));
            for p_idx in p_start..=p_end {
                let Some(Some(page)) = sh.pages.get(p_idx) else {
                    continue;
                };
                let page_base = p_idx << PAGE_SHIFT;
                let sub_r0 = cr.r0.saturating_sub(page_base);
                let sub_r1 = (r_end - page_base).min(PAGE_MASK);
                for row in &page[sub_r0..=sub_r1] {
                    if row.len() <= cr.c0 {
                        continue;
                    }
                    let row_end = (row.len() - 1).min(c_end);
                    for cell in &row[cr.c0..=row_end] {
                        if !matches!(cell, FormulaScalar::Empty) {
                            f(cell)?;
                        }
                    }
                }
            }
        }
        Ok(())
    }
    fn for_each_range_pair_numbers(
        &self,
        r1: ResolvedRange,
        r2: ResolvedRange,
        f: &mut dyn FnMut(f64, f64) -> Result<(), FormulaError>,
    ) -> Result<(), FormulaError> {
        let rows1 = r1.r1.saturating_sub(r1.r0) + 1;
        let cols1 = r1.c1.saturating_sub(r1.c0) + 1;
        let rows2 = r2.r1.saturating_sub(r2.r0) + 1;
        let cols2 = r2.c1.saturating_sub(r2.c0) + 1;
        let n1 = rows1.saturating_mul(cols1);
        let n2 = rows2.saturating_mul(cols2);
        let s1 = r1.sheet_start;
        let s2 = r2.sheet_start;
        if n1 != n2 || r1.sheet_start != r1.sheet_end || r2.sheet_start != r2.sheet_end {
            // Preserve error-before-shape-mismatch priority
            self.for_each_range_non_empty(r1, &mut |sc| {
                if let FormulaScalar::Error(e) = sc {
                    return Err(*e);
                }
                Ok(())
            })?;
            self.for_each_range_non_empty(r2, &mut |sc| {
                if let FormulaScalar::Error(e) = sc {
                    return Err(*e);
                }
                Ok(())
            })?;
            return Err(FormulaError::Na);
        }
        let sh1 = self.sheets.get(s1);
        let sh2 = self.sheets.get(s2);
        let empty = FormulaScalar::Empty;
        if rows1 == rows2 && cols1 == cols2 {
            for dr in 0..rows1 {
                let row1 = sh1
                    .and_then(|sh| sh.pages.get((r1.r0 + dr) >> PAGE_SHIFT))
                    .and_then(|opt| opt.as_ref())
                    .and_then(|page| page.get((r1.r0 + dr) & PAGE_MASK));
                let row2 = sh2
                    .and_then(|sh| sh.pages.get((r2.r0 + dr) >> PAGE_SHIFT))
                    .and_then(|opt| opt.as_ref())
                    .and_then(|page| page.get((r2.r0 + dr) & PAGE_MASK));
                if row1.is_none() && row2.is_none() {
                    continue;
                }
                for dc in 0..cols1 {
                    let v1 = row1.and_then(|r| r.get(r1.c0 + dc)).unwrap_or(&empty);
                    if let FormulaScalar::Error(e) = v1 {
                        return Err(*e);
                    }
                    let v2 = row2.and_then(|r| r.get(r2.c0 + dc)).unwrap_or(&empty);
                    if let FormulaScalar::Error(e) = v2 {
                        // Check remaining cells of r1 for an earlier error to match exact priority
                        for dr_rem in dr..rows1 {
                            let c_start = if dr_rem == dr { dc + 1 } else { 0 };
                            if let Some(rr) = sh1
                                .and_then(|sh| sh.pages.get((r1.r0 + dr_rem) >> PAGE_SHIFT))
                                .and_then(|opt| opt.as_ref())
                                .and_then(|page| page.get((r1.r0 + dr_rem) & PAGE_MASK))
                            {
                                for dc_rem in c_start..cols1 {
                                    if let Some(FormulaScalar::Error(e1)) = rr.get(r1.c0 + dc_rem) {
                                        return Err(*e1);
                                    }
                                }
                            }
                        }
                        return Err(*e);
                    }
                    if let (FormulaScalar::Number(x), FormulaScalar::Number(y)) = (v1, v2) {
                        if !x.is_finite() || !y.is_finite() {
                            return Err(FormulaError::Num);
                        }
                        f(*x, *y)?;
                    }
                }
            }
        } else {
            for idx in 0..n1 {
                let rr1 = r1.r0 + idx / cols1;
                let cc1 = r1.c0 + idx % cols1;
                let rr2 = r2.r0 + idx / cols2;
                let cc2 = r2.c0 + idx % cols2;
                let v1 = self.get_scalar_ref(s1, rr1, cc1).unwrap_or(&empty);
                if let FormulaScalar::Error(e) = v1 {
                    return Err(*e);
                }
                let v2 = self.get_scalar_ref(s2, rr2, cc2).unwrap_or(&empty);
                if let FormulaScalar::Error(e) = v2 {
                    for rem in (idx + 1)..n1 {
                        let er1 = r1.r0 + rem / cols1;
                        let ec1 = r1.c0 + rem % cols1;
                        if let Some(FormulaScalar::Error(e1)) = self.get_scalar_ref(s1, er1, ec1) {
                            return Err(*e1);
                        }
                    }
                    return Err(*e);
                }
                if let (FormulaScalar::Number(x), FormulaScalar::Number(y)) = (v1, v2) {
                    if !x.is_finite() || !y.is_finite() {
                        return Err(FormulaError::Num);
                    }
                    f(*x, *y)?;
                }
            }
        }
        Ok(())
    }
    fn count_range_non_blank(&self, cr: ResolvedRange) -> usize {
        let mut count = 0usize;
        for s in cr.sheet_start..=cr.sheet_end {
            let Some(sh) = self.sheets.get(s) else {
                continue;
            };
            if sh.max_row < 0 || sh.max_col < 0 {
                continue;
            }
            let r_end = cr.r1.min(sh.max_row as usize);
            let c_end = cr.c1.min(sh.max_col as usize);
            if r_end < cr.r0 || c_end < cr.c0 {
                continue;
            }
            let p_start = cr.r0 >> PAGE_SHIFT;
            let p_end = (r_end >> PAGE_SHIFT).min(sh.pages.len().saturating_sub(1));
            for p_idx in p_start..=p_end {
                let Some(Some(page)) = sh.pages.get(p_idx) else {
                    continue;
                };
                let page_base = p_idx << PAGE_SHIFT;
                let sub_r0 = cr.r0.saturating_sub(page_base);
                let sub_r1 = (r_end - page_base).min(PAGE_MASK);
                for row in &page[sub_r0..=sub_r1] {
                    if row.len() <= cr.c0 {
                        continue;
                    }
                    let row_end = (row.len() - 1).min(c_end);
                    for cell in &row[cr.c0..=row_end] {
                        if !matches!(cell, FormulaScalar::Empty) {
                            count += 1;
                        }
                    }
                }
            }
        }
        count
    }
    #[inline]
    fn is_eval_timed_out(&self) -> bool {
        self.eval_steps > MAX_EVAL_STEPS
    }
    fn lookup_exact_cached(
        &mut self,
        cr: ResolvedRange,
        is_row_major: bool,
        needle: &FormulaScalar,
    ) -> Option<usize> {
        let ck = LookupCacheKey {
            sheet: cr.sheet_start,
            r0: cr.r0,
            c0: cr.c0,
            r1: cr.r1,
            c1: cr.c1,
            is_row_major,
        };
        if self.mru_key != Some(ck) {
            self.load_lookup_mru(ck);
        }
        self.mru_map.as_ref().and_then(|idx| idx.get(needle))
    }
    fn lookup_exact_cached_cell(
        &mut self,
        cr: ResolvedRange,
        is_row_major: bool,
        needle_sheet: usize,
        needle_row: usize,
        needle_col: usize,
    ) -> Option<Result<Option<usize>, FormulaError>> {
        let ck = LookupCacheKey {
            sheet: cr.sheet_start,
            r0: cr.r0,
            c0: cr.c0,
            r1: cr.r1,
            c1: cr.c1,
            is_row_major,
        };
        if self.mru_key != Some(ck) {
            self.load_lookup_mru(ck);
        }
        let empty = FormulaScalar::Empty;
        let needle = if needle_row < EXCEL_MAX_ROWS && needle_col < EXCEL_MAX_COLS {
            self.sheets
                .get(needle_sheet)
                .and_then(|sh| sh.pages.get(needle_row >> PAGE_SHIFT))
                .and_then(|opt| opt.as_ref())
                .and_then(|page| page.get(needle_row & PAGE_MASK))
                .and_then(|r| r.get(needle_col))
                .unwrap_or(&empty)
        } else {
            &empty
        };
        match needle {
            FormulaScalar::Error(e) => return Some(Err(*e)),
            FormulaScalar::Str(s) if s.contains('*') || s.contains('?') || s.contains('~') => {
                return None;
            }
            _ => {}
        }
        Some(Ok(self.mru_map.as_ref().and_then(|idx| idx.get(needle))))
    }
    fn lookup_indirect(&self, ref_text: &str) -> FormulaScalar {
        let mut target_s = self.cur_sheet;
        let mut part = ref_text.trim();
        let bytes = part.as_bytes();
        let mut bang_pos = None;
        if bytes.first() == Some(&b'\'') {
            let mut i = 1;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    let rest = part[i + 1..].trim_start();
                    if let Some(after_bang) = rest.strip_prefix('!') {
                        let s_name = part[1..i].replace("''", "'");
                        let Some(idx) = self.sheet_idx_by_lower.get(&s_name.to_lowercase()) else {
                            return FormulaScalar::Error(FormulaError::Ref);
                        };
                        target_s = *idx;
                        part = after_bang.trim();
                        bang_pos = Some(i);
                    }
                    break;
                }
                i += 1;
            }
        }
        if bang_pos.is_none()
            && let Some(bang) = part.find('!')
        {
            let s_name = part[..bang].trim();
            let Some(idx) = self.sheet_idx_by_lower.get(&s_name.to_lowercase()) else {
                return FormulaScalar::Error(FormulaError::Ref);
            };
            target_s = *idx;
            part = part[bang + 1..].trim();
        }
        match try_parse_cell_ref(part) {
            Some((r, c)) => self.get_scalar(target_s, r, c),
            None => FormulaScalar::Error(FormulaError::Ref),
        }
    }
    fn push_scope(&mut self) {
        self.scopes.push(Vec::new());
    }
    fn set_scope_var(&mut self, name_upper: String, val: FormulaValue) {
        if let Some(top) = self.scopes.last_mut() {
            if let Some((_, existing)) = top.iter_mut().find(|(k, _)| k == &name_upper) {
                *existing = Some(val);
            } else {
                top.push((name_upper, Some(val)));
            }
        }
    }
    fn pop_scope(&mut self) {
        self.scopes.pop();
    }
    fn capture_scope(&self) -> HashMap<String, Option<FormulaValue>> {
        let mut out = HashMap::new();
        for frame in &self.scopes {
            for (k, v) in frame {
                if v.is_some() {
                    out.insert(k.clone(), v.clone());
                }
            }
        }
        out
    }
    fn invoke_lambda(&mut self, lam: &LambdaVal, args: Vec<FormulaValue>) -> FormulaValue {
        self.invoke_lambda_val(lam, args)
    }
    fn is_omitted_arg(&self, ast: &Ast) -> bool {
        let Ast::Name { name, sheet: None } = ast else {
            return false;
        };
        matches!(self.lookup_scope(name), Some(None))
    }
    fn get_cell_formula(&self, sheet: usize, row: usize, col: usize) -> Option<&str> {
        self.get_formula(sheet, row, col)
    }
    fn sheet_count(&self) -> usize {
        self.sheets.len()
    }
    fn resolve_sheet_name(&self, name: &str) -> Option<usize> {
        self.resolve_sheet_name_or_idx(name)
    }
}

fn unescape_structured_ref(s: &str) -> Cow<'_, str> {
    if !s.as_bytes().contains(&b'\'') {
        return Cow::Borrowed(s);
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\''
            && let Some(nxt) = chars.next()
        {
            out.push(nxt);
        } else {
            out.push(c);
        }
    }
    Cow::Owned(out)
}

#[inline]
fn strip_outer_brackets(s: &str) -> &str {
    let t = s.trim();
    if t.starts_with('[') && t.ends_with(']') && t.len() >= 2 {
        &t[1..t.len() - 1]
    } else {
        t
    }
}

fn find_sref_top_level(spec: &str, sep: u8) -> Option<usize> {
    let bytes = spec.as_bytes();
    let mut depth = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\'' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'[' {
            depth += 1;
        } else if bytes[i] == b']' {
            depth = depth.saturating_sub(1);
        } else if bytes[i] == sep && depth == 0 {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn resolve_structured_ref_static(
    tables: &[TableDef],
    table_idx_by_lower: &HashMap<String, usize>,
    table_name: Option<&str>,
    spec: &str,
    cur_sheet: usize,
    cur_row: usize,
    cur_col: usize,
) -> Result<ResolvedRange, FormulaError> {
    let table = if let Some(name) = table_name {
        if tables.len() <= 16 {
            tables
                .iter()
                .find(|t| t.name.eq_ignore_ascii_case(name))
                .ok_or(FormulaError::Name)?
        } else {
            let &idx = table_idx_by_lower
                .get(&name.to_lowercase())
                .ok_or(FormulaError::Name)?;
            &tables[idx]
        }
    } else {
        tables
            .iter()
            .find(|t| {
                t.sheet_idx == cur_sheet
                    && cur_row >= t.r0
                    && cur_row <= t.r1
                    && cur_col >= t.c0
                    && cur_col <= t.c1
            })
            .ok_or(FormulaError::Ref)?
    };

    let mut use_headers = false;
    let mut use_data = false;
    let mut use_totals = false;
    let mut use_all = false;
    let mut use_this_row = false;
    let mut col_start: Option<Cow<'_, str>> = None;
    let mut col_end: Option<Cow<'_, str>> = None;

    let mut rest_spec = spec;
    loop {
        let (raw_part, next_rest) = match find_sref_top_level(rest_spec, b',') {
            Some(pos) => (&rest_spec[..pos], Some(&rest_spec[pos + 1..])),
            None => (rest_spec, None),
        };
        let mut p = raw_part.trim();
        if !p.is_empty() {
            if let Some(rest) = p.strip_prefix('@') {
                use_this_row = true;
                p = rest.trim();
            }
            if !p.is_empty() {
                if let Some(colon_pos) = find_sref_top_level(p, b':')
                    && find_sref_top_level(&p[colon_pos + 1..], b':').is_none()
                {
                    let c1 = unescape_structured_ref(strip_outer_brackets(&p[..colon_pos]));
                    let c2 = unescape_structured_ref(strip_outer_brackets(&p[colon_pos + 1..]));
                    col_start = Some(c1);
                    col_end = Some(c2);
                } else {
                    let inner = unescape_structured_ref(strip_outer_brackets(p));
                    if inner.eq_ignore_ascii_case("#Headers") {
                        use_headers = true;
                    } else if inner.eq_ignore_ascii_case("#Data") {
                        use_data = true;
                    } else if inner.eq_ignore_ascii_case("#Totals") {
                        use_totals = true;
                    } else if inner.eq_ignore_ascii_case("#All") {
                        use_all = true;
                    } else if inner.eq_ignore_ascii_case("#This Row") {
                        use_this_row = true;
                    } else if !inner.is_empty() {
                        col_start = Some(inner);
                    }
                }
            }
        }
        match next_rest {
            Some(nr) => rest_spec = nr,
            None => break,
        }
    }

    let (r0, r1) = if use_this_row {
        if cur_row < table.r0 || cur_row > table.r1 {
            return Err(FormulaError::Value);
        }
        (cur_row, cur_row)
    } else if use_all {
        (table.r0, table.r1)
    } else if !use_headers && !use_data && !use_totals {
        let dr0 = table.r0 + table.header_row_count;
        let dr1 = table.r1.saturating_sub(table.totals_row_count);
        if dr0 > dr1 {
            return Err(FormulaError::Ref);
        }
        (dr0, dr1)
    } else {
        let mut min_r = usize::MAX;
        let mut max_r = 0usize;
        if use_headers {
            if table.header_row_count == 0 {
                return Err(FormulaError::Ref);
            }
            min_r = min_r.min(table.r0);
            max_r = max_r.max(table.r0 + table.header_row_count - 1);
        }
        if use_data {
            let dr0 = table.r0 + table.header_row_count;
            let dr1 = table.r1.saturating_sub(table.totals_row_count);
            if dr0 > dr1 {
                return Err(FormulaError::Ref);
            }
            min_r = min_r.min(dr0);
            max_r = max_r.max(dr1);
        }
        if use_totals {
            if table.totals_row_count == 0 || table.totals_row_count > table.r1 - table.r0 + 1 {
                return Err(FormulaError::Ref);
            }
            let tr0 = table.r1 + 1 - table.totals_row_count;
            min_r = min_r.min(tr0);
            max_r = max_r.max(table.r1);
        }
        if min_r > max_r {
            return Err(FormulaError::Ref);
        }
        (min_r, max_r)
    };

    let (c0, c1) = if let Some(cs) = col_start {
        let idx0 = table
            .columns
            .iter()
            .position(|c| c.eq_ignore_ascii_case(&cs))
            .ok_or(FormulaError::Ref)?;
        if let Some(ce) = col_end {
            let idx1 = table
                .columns
                .iter()
                .position(|c| c.eq_ignore_ascii_case(&ce))
                .ok_or(FormulaError::Ref)?;
            (table.c0 + idx0.min(idx1), table.c0 + idx0.max(idx1))
        } else {
            (table.c0 + idx0, table.c0 + idx0)
        }
    } else {
        (table.c0, table.c1)
    };

    Ok(ResolvedRange {
        sheet_start: table.sheet_idx,
        sheet_end: table.sheet_idx,
        r0,
        c0,
        r1,
        c1,
    })
}
