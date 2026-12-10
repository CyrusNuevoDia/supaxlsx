use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::c_char;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;

use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::{PyAny, PyDict, PyList, PyTuple};

use crate::core::dates::{date_parts_to_serial, parse_iso_to_date_parts, try_serial_to_iso};
use crate::core::ooxml::{
    SheetMeta, SheetMetadata, WorkbookInfo, inspect_archive, parse_shared_strings, parse_styles,
};
use crate::core::reader::{
    CellSlab, CellVal, ChunkStreamStatus, ColumnVector, SheetChunkStream, SheetScanOptions,
    SheetScanner, parse_sheet_slice_columnar, parse_sheet_slice_into_slab,
};
use crate::core::zip::OwnedZipArchive;
use crate::core::{SecurityLimits, XlsxError, default_threads};

use crate::py_util::{
    DatesMode, PyConstructors, PyHeaderKeys, PySstTable, cell_to_py, dict_new_presized,
    dict_set_item_known_hash, map_xlsx_err, new_py_str, row_to_py_dict, row_to_py_tuple,
    slab_row_to_py_dict, slab_row_to_py_tuple,
};

#[derive(Clone)]
pub enum SheetSelector {
    Index(isize),
    Name(String),
}

#[derive(Clone)]
pub enum HeaderConfig {
    FirstRow,
    None,
    Explicit(Vec<String>),
}

#[derive(Clone)]
pub enum ColumnSelector {
    Index(usize),
    Name(String),
}

pub fn extract_limits(obj: Option<&Bound<'_, PyAny>>) -> PyResult<SecurityLimits> {
    let mut lim = SecurityLimits::default();
    let Some(o) = obj else {
        return Ok(lim);
    };
    if o.is_none() {
        return Ok(lim);
    }
    if let Ok(v) = o.getattr("max_uncompressed_bytes")
        && let Ok(n) = v.extract::<u64>()
    {
        lim.max_uncompressed_bytes = n;
    }
    if let Ok(v) = o.getattr("max_entry_uncompressed_bytes")
        && let Ok(n) = v.extract::<u64>()
    {
        lim.max_entry_uncompressed_bytes = n;
    }
    if let Ok(v) = o.getattr("max_compression_ratio")
        && let Ok(n) = v.extract::<f64>()
    {
        lim.max_compression_ratio = n;
    }
    if let Ok(v) = o.getattr("ratio_grace_bytes")
        && let Ok(n) = v.extract::<u64>()
    {
        lim.ratio_grace_bytes = n;
    }
    if let Ok(v) = o.getattr("max_entries")
        && let Ok(n) = v.extract::<usize>()
    {
        lim.max_entries = n;
    }
    if let Ok(v) = o.getattr("max_shared_strings")
        && let Ok(n) = v.extract::<usize>()
    {
        lim.max_shared_strings = n;
    }
    Ok(lim)
}

pub fn open_zip_from_source(
    source: &Bound<'_, PyAny>,
    is_path: bool,
    limits: SecurityLimits,
) -> PyResult<OwnedZipArchive> {
    if is_path {
        let p = source.extract::<String>()?;
        OwnedZipArchive::open_path(&p, limits).map_err(map_xlsx_err)
    } else {
        let b = source.extract::<Vec<u8>>()?;
        OwnedZipArchive::from_bytes(b, limits).map_err(map_xlsx_err)
    }
}

pub fn resolve_sheet<'a>(
    info: &'a WorkbookInfo,
    sel: Option<&SheetSelector>,
) -> PyResult<(usize, &'a SheetMeta)> {
    if info.sheets.is_empty() {
        return Err(map_xlsx_err(XlsxError::Format(
            "Workbook contains no worksheets".to_owned(),
        )));
    }
    match sel {
        None => Ok((0, &info.sheets[0])),
        Some(SheetSelector::Index(idx)) => {
            let len = info.sheets.len() as isize;
            let resolved = if *idx < 0 { len + *idx } else { *idx };
            if resolved < 0 || resolved >= len {
                return Err(pyo3::exceptions::PyIndexError::new_err(format!(
                    "Sheet index out of range: {idx}"
                )));
            }
            let u = resolved as usize;
            Ok((u, &info.sheets[u]))
        }
        Some(SheetSelector::Name(name)) => {
            if let Some((i, s)) = info
                .sheets
                .iter()
                .enumerate()
                .find(|(_, s)| &s.name == name)
            {
                Ok((i, s))
            } else {
                Err(pyo3::exceptions::PyKeyError::new_err(format!(
                    "Sheet not found: {name}"
                )))
            }
        }
    }
}

pub fn cell_to_header_name(
    cell: &CellVal,
    idx: usize,
    sst: &[String],
    date1904: bool,
    dates_mode: DatesMode,
) -> String {
    match cell {
        CellVal::Null => format!("col_{idx}"),
        CellVal::Str(s) => {
            if s.is_empty() {
                format!("col_{idx}")
            } else {
                s.clone()
            }
        }
        CellVal::SstIdx(i) => match sst.get(*i) {
            Some(s) if !s.is_empty() => s.clone(),
            _ => format!("col_{idx}"),
        },
        CellVal::Int(n) => n.to_string(),
        CellVal::Float(f) => f.to_string(),
        CellVal::Bool(b) => if *b { "true" } else { "false" }.to_owned(),
        CellVal::Error(e) => e.clone(),
        CellVal::IsoDate(d) => match dates_mode {
            DatesMode::Serial => parse_iso_to_date_parts(d)
                .map(|dp| date_parts_to_serial(dp, date1904).to_string())
                .unwrap_or_else(|| d.clone()),
            DatesMode::Date => parse_iso_to_date_parts(d)
                .and_then(|dp| try_serial_to_iso(date_parts_to_serial(dp, date1904), date1904))
                .unwrap_or_else(|| d.clone()),
            DatesMode::Iso => d.clone(),
        },
        CellVal::DateSerial(s) => match dates_mode {
            DatesMode::Serial => s.to_string(),
            DatesMode::Date | DatesMode::Iso => {
                try_serial_to_iso(*s, date1904).unwrap_or_else(|| s.to_string())
            }
        },
        CellVal::Formula { val, .. } => cell_to_header_name(val, idx, sst, date1904, dates_mode),
    }
}

pub fn deduplicate_headers(raw: Vec<String>) -> Vec<String> {
    let mut seen: HashMap<String, usize> = HashMap::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for h in raw {
        let count = seen.entry(h.clone()).or_insert(0);
        if *count == 0 {
            out.push(h);
        } else {
            out.push(format!("{h}_{count}"));
        }
        *count += 1;
    }
    out
}

pub fn compute_projection(
    headers: &[String],
    selectors: &[ColumnSelector],
) -> (Vec<String>, Vec<Option<usize>>, HashSet<usize>) {
    let mut map: HashMap<&str, usize> = HashMap::with_capacity(headers.len());
    for (i, h) in headers.iter().enumerate() {
        map.entry(h.as_str()).or_insert(i);
    }
    let mut out_names = Vec::with_capacity(selectors.len());
    let mut out_indices = Vec::with_capacity(selectors.len());
    let mut keep_set = HashSet::with_capacity(selectors.len());

    for sel in selectors {
        match sel {
            ColumnSelector::Index(i) => {
                let name = headers
                    .get(*i)
                    .cloned()
                    .unwrap_or_else(|| format!("col_{i}"));
                out_names.push(name);
                out_indices.push(Some(*i));
                keep_set.insert(*i);
            }
            ColumnSelector::Name(name) => {
                out_names.push(name.clone());
                if let Some(&idx) = map.get(name.as_str()) {
                    out_indices.push(Some(idx));
                    keep_set.insert(idx);
                } else {
                    out_indices.push(None);
                }
            }
        }
    }
    (out_names, out_indices, keep_set)
}

enum ParsedSheetPayload {
    Rows {
        headers: Option<Vec<String>>,
        proj_indices: Option<Vec<Option<usize>>>,
        rows: Vec<Vec<CellVal>>,
        metadata: SheetMetadata,
    },
    Columns {
        headers: Option<Vec<String>>,
        vectors: Vec<ColumnVector>,
        metadata: SheetMetadata,
    },
}

#[allow(clippy::too_many_arguments)]
fn parse_sheet_rust(
    zip: &OwnedZipArchive,
    target: &str,
    xf_is_date: &[bool],
    sst: &[String],
    header_cfg: &HeaderConfig,
    columns: Option<&[ColumnSelector]>,
    columnar: bool,
    skip: usize,
    limit: Option<usize>,
    date1904: bool,
    dates_mode: DatesMode,
    include_formulas: bool,
    include_metadata: bool,
    preserve_empty_rows: bool,
) -> Result<ParsedSheetPayload, XlsxError> {
    let mut headers: Option<Vec<String>> = match header_cfg {
        HeaderConfig::Explicit(h) => Some(h.clone()),
        _ => None,
    };
    let mut proj_indices: Option<Vec<Option<usize>>> = None;
    let mut keep_cols: Option<HashSet<usize>> = None;
    let mut need_header_row = matches!(header_cfg, HeaderConfig::FirstRow);

    if let Some(cols) = columns {
        if let Some(ref h) = headers {
            let (p_names, p_idx, k_set) = compute_projection(h, cols);
            headers = Some(p_names);
            proj_indices = Some(p_idx);
            keep_cols = Some(k_set);
        } else if matches!(header_cfg, HeaderConfig::None) {
            let mut k_set = HashSet::new();
            let mut p_idx = Vec::with_capacity(cols.len());
            for c in cols {
                if let ColumnSelector::Index(i) = c {
                    k_set.insert(*i);
                    p_idx.push(Some(*i));
                } else {
                    p_idx.push(None);
                }
            }
            proj_indices = Some(p_idx);
            keep_cols = Some(k_set);
        }
    }

    // Streaming chunked columnar fast path: never inflate the entire worksheet XML into RAM.
    if columnar
        && !include_formulas
        && !include_metadata
        && skip == 0
        && limit.is_none()
        && !preserve_empty_rows
        && let Ok(mut stream) = SheetChunkStream::open(zip, target, 512 * 1024)
        && let Some(first_row_opt) =
            stream.init_and_read_header(need_header_row, xf_is_date, sst.len())?
    {
        if need_header_row {
            if let Some(hdr_row) = first_row_opt {
                let raw_hdrs: Vec<String> = hdr_row
                    .iter()
                    .enumerate()
                    .map(|(i, c)| cell_to_header_name(c, i, sst, date1904, dates_mode))
                    .collect();
                let dedup = deduplicate_headers(raw_hdrs);
                if let Some(cols) = columns {
                    let (p_names, p_idx, k_set) = compute_projection(&dedup, cols);
                    headers = Some(p_names);
                    proj_indices = Some(p_idx);
                    keep_cols = Some(k_set);
                } else {
                    headers = Some(dedup);
                }
            } else if let Some(cols) = columns {
                let (p_names, _, _) = compute_projection(&[], cols);
                headers = Some(p_names);
            } else {
                headers = Some(Vec::new());
            }
        }

        let fixed_cols = match (&headers, &proj_indices) {
            (Some(h), _) => Some(h.len()),
            (None, Some(p)) => Some(p.len()),
            (None, None) => None,
        };
        let mut raw_buf = Vec::with_capacity(512 * 1024 + 64 * 1024);
        let mut parts: Vec<(Vec<ColumnVector>, usize)> = Vec::new();
        let mut fallback = false;
        loop {
            match stream.next_chunk(&mut raw_buf)? {
                ChunkStreamStatus::Chunk => {
                    let part = parse_sheet_slice_columnar(
                        &raw_buf,
                        xf_is_date,
                        sst.len(),
                        keep_cols.as_ref(),
                        proj_indices.as_deref(),
                        fixed_cols,
                    )?;
                    if part.1 > 0 {
                        parts.push(part);
                    }
                }
                ChunkStreamStatus::Done => break,
                ChunkStreamStatus::Fallback => {
                    fallback = true;
                    break;
                }
            }
        }
        if !fallback {
            let vectors = if parts.len() == 1 {
                parts.pop().unwrap().0
            } else {
                ColumnVector::merge_partitions(parts, fixed_cols)
            };
            return Ok(ParsedSheetPayload::Columns {
                headers,
                vectors,
                metadata: SheetMetadata::default(),
            });
        }
    }

    let mut scanner = SheetScanner::new(zip, target, include_metadata)?;

    let mut out_rows: Vec<Vec<CellVal>> = Vec::new();
    let mut col_vectors: Vec<ColumnVector> = Vec::new();
    let mut col_row_count = 0usize;
    let mut skipped = 0usize;
    let mut emitted = 0usize;
    let mut next_dense_row = 0usize;
    let mut chunk_rows: Vec<Vec<CellVal>> = Vec::new();

    loop {
        let opts = SheetScanOptions {
            xf_is_date,
            sst_len: sst.len(),
            include_formulas,
            include_metadata,
            keep_cols: if need_header_row {
                None
            } else {
                keep_cols.as_ref()
            },
        };
        chunk_rows.clear();
        let cont = scanner.next_chunk_rows(&opts, &mut chunk_rows)?;
        for (pos_in_chunk, row) in chunk_rows.drain(..).enumerate() {
            if preserve_empty_rows && !columnar && matches!(header_cfg, HeaderConfig::None) {
                let row_idx = scanner.last_row_indices[pos_in_chunk];
                while next_dense_row < row_idx {
                    if skipped < skip {
                        skipped += 1;
                    } else if limit.is_none_or(|lim| emitted < lim) {
                        out_rows.push(Vec::new());
                        emitted += 1;
                    }
                    next_dense_row += 1;
                }
                next_dense_row = row_idx + 1;
            }
            if need_header_row {
                need_header_row = false;
                let raw_hdrs: Vec<String> = row
                    .iter()
                    .enumerate()
                    .map(|(i, c)| cell_to_header_name(c, i, sst, date1904, dates_mode))
                    .collect();
                let dedup = deduplicate_headers(raw_hdrs);
                if let Some(cols) = columns {
                    let (p_names, p_idx, k_set) = compute_projection(&dedup, cols);
                    headers = Some(p_names);
                    proj_indices = Some(p_idx);
                    keep_cols = Some(k_set);
                } else {
                    headers = Some(dedup);
                }
                if limit == Some(0) {
                    scanner.stop();
                    break;
                }
                continue;
            }

            if skipped < skip {
                skipped += 1;
                continue;
            }
            if let Some(lim) = limit
                && emitted >= lim
            {
                scanner.stop();
                break;
            }

            if columnar {
                let target_cols = match (&headers, &proj_indices) {
                    (Some(h), _) => h.len(),
                    (None, Some(p)) => p.len(),
                    (None, None) => row.len(),
                };
                while col_vectors.len() < target_cols {
                    col_vectors.push(ColumnVector::with_capacity(64));
                }
                for (c_out, vec) in col_vectors.iter_mut().enumerate() {
                    let src_idx = match &proj_indices {
                        Some(p) => p.get(c_out).copied().flatten(),
                        None => Some(c_out),
                    };
                    let val = src_idx
                        .and_then(|idx| row.get(idx))
                        .cloned()
                        .unwrap_or(CellVal::Null);
                    vec.push(val, col_row_count);
                }
                col_row_count += 1;
            } else {
                out_rows.push(row);
            }

            emitted += 1;
            if let Some(lim) = limit
                && emitted >= lim
            {
                scanner.stop();
                break;
            }
        }
        if !cont {
            break;
        }
    }

    if columnar {
        if need_header_row && matches!(header_cfg, HeaderConfig::FirstRow) {
            if let Some(cols) = columns {
                let (p_names, _, _) = compute_projection(&[], cols);
                headers = Some(p_names);
            } else {
                headers = Some(Vec::new());
            }
        }
        for v in &mut col_vectors {
            v.pad_to(col_row_count);
        }
        Ok(ParsedSheetPayload::Columns {
            headers,
            vectors: col_vectors,
            metadata: scanner.metadata,
        })
    } else {
        Ok(ParsedSheetPayload::Rows {
            headers,
            proj_indices,
            rows: out_rows,
            metadata: scanner.metadata,
        })
    }
}

fn materialize_payload(
    py: Python<'_>,
    payload: ParsedSheetPayload,
    sst_py: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<Py<PyAny>> {
    match payload {
        ParsedSheetPayload::Rows {
            headers,
            proj_indices,
            rows,
            metadata: _,
        } => {
            let list_ptr = unsafe { ffi::PyList_New(rows.len() as ffi::Py_ssize_t) };
            if list_ptr.is_null() {
                return Err(PyErr::fetch(py));
            }
            if let Some(hdrs) = headers {
                let py_keys = PyHeaderKeys::build(py, &hdrs)?;
                for (i, row) in rows.iter().enumerate() {
                    let item = match unsafe {
                        row_to_py_dict(
                            py,
                            row,
                            &py_keys,
                            proj_indices.as_deref(),
                            sst_py,
                            date1904,
                            dates_mode,
                            ctors,
                        )
                    } {
                        Ok(p) => p,
                        Err(e) => {
                            unsafe { ffi::Py_DECREF(list_ptr) };
                            return Err(e);
                        }
                    };
                    unsafe { ffi::PyList_SET_ITEM(list_ptr, i as ffi::Py_ssize_t, item) };
                }
            } else {
                for (i, row) in rows.iter().enumerate() {
                    let item = match unsafe {
                        row_to_py_tuple(
                            py,
                            row,
                            proj_indices.as_deref(),
                            sst_py,
                            date1904,
                            dates_mode,
                            ctors,
                        )
                    } {
                        Ok(p) => p,
                        Err(e) => {
                            unsafe { ffi::Py_DECREF(list_ptr) };
                            return Err(e);
                        }
                    };
                    unsafe { ffi::PyList_SET_ITEM(list_ptr, i as ffi::Py_ssize_t, item) };
                }
            }
            Ok(unsafe { Bound::from_owned_ptr(py, list_ptr).unbind() })
        }
        ParsedSheetPayload::Columns {
            headers,
            vectors,
            metadata: _,
        } => {
            let mut py_cols: Vec<*mut ffi::PyObject> = Vec::with_capacity(vectors.len());
            for vec in vectors {
                let col_ptr = match vec {
                    ColumnVector::Ints(ints) => unsafe {
                        let tc = new_py_str(py, "q")?;
                        let arr = ffi::PyObject_CallOneArg(ctors.array_fn, tc);
                        ffi::Py_DECREF(tc);
                        if arr.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        if !ints.is_empty() {
                            let byte_len = std::mem::size_of_val(ints.as_slice());
                            let mv = ffi::PyMemoryView_FromMemory(
                                ints.as_ptr() as *mut c_char,
                                byte_len as ffi::Py_ssize_t,
                                ffi::PyBUF_READ,
                            );
                            if mv.is_null() {
                                ffi::Py_DECREF(arr);
                                return Err(PyErr::fetch(py));
                            }
                            let fb_name = pyo3::intern!(py, "frombytes").as_ptr();
                            let res = ffi::PyObject_CallMethodOneArg(arr, fb_name, mv);
                            ffi::Py_DECREF(mv);
                            if res.is_null() {
                                ffi::Py_DECREF(arr);
                                return Err(PyErr::fetch(py));
                            }
                            ffi::Py_DECREF(res);
                        }
                        arr
                    },
                    ColumnVector::Floats(floats) => unsafe {
                        let tc = new_py_str(py, "d")?;
                        let arr = ffi::PyObject_CallOneArg(ctors.array_fn, tc);
                        ffi::Py_DECREF(tc);
                        if arr.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        if !floats.is_empty() {
                            let byte_len = std::mem::size_of_val(floats.as_slice());
                            let mv = ffi::PyMemoryView_FromMemory(
                                floats.as_ptr() as *mut c_char,
                                byte_len as ffi::Py_ssize_t,
                                ffi::PyBUF_READ,
                            );
                            if mv.is_null() {
                                ffi::Py_DECREF(arr);
                                return Err(PyErr::fetch(py));
                            }
                            let fb_name = pyo3::intern!(py, "frombytes").as_ptr();
                            let res = ffi::PyObject_CallMethodOneArg(arr, fb_name, mv);
                            ffi::Py_DECREF(mv);
                            if res.is_null() {
                                ffi::Py_DECREF(arr);
                                return Err(PyErr::fetch(py));
                            }
                            ffi::Py_DECREF(res);
                        }
                        arr
                    },
                    ColumnVector::Mixed(vals) => unsafe {
                        let tup = ffi::PyTuple_New(vals.len() as ffi::Py_ssize_t);
                        if tup.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        for (idx, cv) in vals.iter().enumerate() {
                            let item = cell_to_py(py, cv, sst_py, date1904, dates_mode, ctors)?;
                            ffi::PyTuple_SET_ITEM(tup, idx as ffi::Py_ssize_t, item);
                        }
                        tup
                    },
                };
                py_cols.push(col_ptr);
            }

            if let Some(hdrs) = headers {
                let py_keys = PyHeaderKeys::build(py, &hdrs)?;
                let dict = unsafe { dict_new_presized(py_keys.keys.len() as ffi::Py_ssize_t) };
                if dict.is_null() {
                    for p in py_cols {
                        unsafe { ffi::Py_DECREF(p) };
                    }
                    return Err(PyErr::fetch(py));
                }
                for (i, &(k_ptr, k_hash)) in py_keys.keys.iter().enumerate() {
                    let v_ptr = py_cols
                        .get(i)
                        .copied()
                        .unwrap_or_else(|| unsafe { ffi::PyTuple_New(0) });
                    unsafe {
                        dict_set_item_known_hash(dict, k_ptr, v_ptr, k_hash);
                        ffi::Py_DECREF(v_ptr);
                    }
                }
                if let Some(fd) = ctors.frozendict_cls {
                    let frozen = unsafe { ffi::PyObject_CallOneArg(fd, dict) };
                    unsafe { ffi::Py_DECREF(dict) };
                    if frozen.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(unsafe { Bound::from_owned_ptr(py, frozen).unbind() });
                }
                Ok(unsafe { Bound::from_owned_ptr(py, dict).unbind() })
            } else {
                let tup = unsafe { ffi::PyTuple_New(py_cols.len() as ffi::Py_ssize_t) };
                if tup.is_null() {
                    for p in py_cols {
                        unsafe { ffi::Py_DECREF(p) };
                    }
                    return Err(PyErr::fetch(py));
                }
                for (i, p) in py_cols.into_iter().enumerate() {
                    unsafe { ffi::PyTuple_SET_ITEM(tup, i as ffi::Py_ssize_t, p) };
                }
                Ok(unsafe { Bound::from_owned_ptr(py, tup).unbind() })
            }
        }
    }
}

fn metadata_to_py<'py>(py: Python<'py>, meta: &SheetMetadata) -> PyResult<Bound<'py, PyDict>> {
    let d = PyDict::new(py);
    let merges = PyList::empty(py);
    for m in &meta.merges {
        let md = PyDict::new(py);
        md.set_item("start_row", m.start_row)?;
        md.set_item("start_col", m.start_col)?;
        md.set_item("end_row", m.end_row)?;
        md.set_item("end_col", m.end_col)?;
        md.set_item("ref", &m.ref_str)?;
        merges.append(md)?;
    }
    d.set_item("merges", merges)?;

    let hls = PyList::empty(py);
    for h in &meta.hyperlinks {
        let hd = PyDict::new(py);
        hd.set_item("ref", &h.ref_str)?;
        hd.set_item("row", h.row)?;
        hd.set_item("col", h.col)?;
        hd.set_item("target", &h.target)?;
        if let Some(ref disp) = h.display {
            hd.set_item("display", disp)?;
        }
        if let Some(ref tt) = h.tooltip {
            hd.set_item("tooltip", tt)?;
        }
        hls.append(hd)?;
    }
    d.set_item("hyperlinks", hls)?;

    let cws = PyList::empty(py);
    for c in &meta.col_widths {
        let cd = PyDict::new(py);
        cd.set_item("min", c.min)?;
        cd.set_item("max", c.max)?;
        cd.set_item("width", c.width)?;
        cd.set_item("custom_width", c.custom_width)?;
        cws.append(cd)?;
    }
    d.set_item("col_widths", cws)?;

    if let Some((fy, fx)) = meta.freeze_pane {
        let fp = PyDict::new(py);
        fp.set_item("row", fy)?;
        fp.set_item("col", fx)?;
        d.set_item("freeze_pane", fp)?;
    }
    if let Some(ref af) = meta.auto_filter {
        d.set_item("auto_filter", af)?;
    }
    Ok(d)
}

pub fn parse_sheet_selector(obj: Option<&Bound<'_, PyAny>>) -> PyResult<Option<SheetSelector>> {
    let Some(o) = obj else {
        return Ok(None);
    };
    if o.is_none() {
        return Ok(None);
    }
    if let Ok(i) = o.extract::<isize>() {
        Ok(Some(SheetSelector::Index(i)))
    } else if let Ok(s) = o.extract::<String>() {
        Ok(Some(SheetSelector::Name(s)))
    } else {
        Err(pyo3::exceptions::PyTypeError::new_err(
            "sheet must be int or str",
        ))
    }
}

pub fn parse_header_config(obj: Option<&Bound<'_, PyAny>>) -> PyResult<HeaderConfig> {
    let Some(o) = obj else {
        return Ok(HeaderConfig::FirstRow);
    };
    if o.is_none() {
        return Ok(HeaderConfig::FirstRow);
    }
    if let Ok(b) = o.extract::<bool>() {
        Ok(if b {
            HeaderConfig::FirstRow
        } else {
            HeaderConfig::None
        })
    } else if let Ok(seq) = o.extract::<Vec<String>>() {
        Ok(HeaderConfig::Explicit(seq))
    } else {
        Err(pyo3::exceptions::PyTypeError::new_err(
            "header must be bool or sequence of str",
        ))
    }
}

pub fn parse_columns_selector(
    obj: Option<&Bound<'_, PyAny>>,
) -> PyResult<Option<Vec<ColumnSelector>>> {
    let Some(o) = obj else {
        return Ok(None);
    };
    if o.is_none() {
        return Ok(None);
    }
    let mut out = Vec::new();
    for item in o.try_iter()? {
        let item = item?;
        if let Ok(idx) = item.extract::<usize>() {
            out.push(ColumnSelector::Index(idx));
        } else if let Ok(name) = item.extract::<String>() {
            out.push(ColumnSelector::Name(name));
        } else {
            return Err(pyo3::exceptions::PyTypeError::new_err(
                "columns items must be str or non-negative int",
            ));
        }
    }
    Ok(Some(out))
}

#[pyfunction]
#[pyo3(signature = (source, is_path = false, limits = None))]
pub fn inspect_py(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: bool,
    limits: Option<&Bound<'_, PyAny>>,
) -> PyResult<Py<PyAny>> {
    let sec_limits = extract_limits(limits)?;
    let zip = open_zip_from_source(source, is_path, sec_limits)?;
    let info = py.detach(|| inspect_archive(&zip)).map_err(map_xlsx_err)?;

    let out = PyDict::new(py);
    out.set_item("date1904", info.date1904)?;
    let names = PyList::empty(py);
    let metas = PyList::empty(py);
    for s in &info.sheets {
        names.append(&s.name)?;
        let sd = PyDict::new(py);
        sd.set_item("name", &s.name)?;
        sd.set_item("sheet_id", s.sheet_id)?;
        sd.set_item("r_id", &s.r_id)?;
        sd.set_item("target", &s.target)?;
        sd.set_item("state", &s.state)?;
        metas.append(sd)?;
    }
    out.set_item("sheet_names", names)?;
    out.set_item("sheets", metas)?;
    if !info.defined_names.is_empty() {
        let dns = PyList::empty(py);
        for dn in &info.defined_names {
            let dd = PyDict::new(py);
            dd.set_item("name", &dn.name)?;
            dd.set_item("formula", &dn.formula)?;
            dd.set_item("local_sheet_id", dn.local_sheet_id)?;
            dns.append(dd)?;
        }
        out.set_item("defined_names", dns)?;
    }
    Ok(out.into_any().unbind())
}

#[allow(clippy::too_many_arguments)]
fn payload_from_evaluated_sheet(
    engine: &crate::core::formula::FormulaEngineCore,
    sheet_idx: usize,
    header_cfg: &HeaderConfig,
    columns: Option<&[ColumnSelector]>,
    columnar: bool,
    skip: usize,
    limit: Option<usize>,
    dates_mode: DatesMode,
    include_formulas: bool,
    metadata: SheetMetadata,
) -> ParsedSheetPayload {
    let raw_rows = engine.sparse_sheet_values(sheet_idx);
    let mut headers: Option<Vec<String>> = match header_cfg {
        HeaderConfig::Explicit(h) => Some(h.clone()),
        _ => None,
    };
    let mut proj_indices: Option<Vec<Option<usize>>> = None;
    let mut need_header_row = matches!(header_cfg, HeaderConfig::FirstRow);
    if let Some(cols) = columns {
        if let Some(ref h) = headers {
            let (p_names, p_idx, _) = compute_projection(h, cols);
            headers = Some(p_names);
            proj_indices = Some(p_idx);
        } else if matches!(header_cfg, HeaderConfig::None) {
            let mut p_idx = Vec::with_capacity(cols.len());
            for c in cols {
                match c {
                    ColumnSelector::Index(i) => p_idx.push(Some(*i)),
                    ColumnSelector::Name(_) => p_idx.push(None),
                }
            }
            proj_indices = Some(p_idx);
        }
    }

    let mut out_rows: Vec<Vec<CellVal>> = Vec::new();
    let mut col_vectors: Vec<ColumnVector> = Vec::new();
    let mut col_row_count = 0usize;
    let mut skipped = 0usize;
    let mut emitted = 0usize;

    for (r_idx, row_scalars) in raw_rows {
        let mut cell_row: Vec<CellVal> = Vec::with_capacity(row_scalars.len());
        for (c_idx, sc) in row_scalars.into_iter().enumerate() {
            let mut v = crate::py_formula::scalar_to_cell_val(&sc);
            if engine.is_date_cell(sheet_idx, r_idx, c_idx) {
                match v {
                    CellVal::Int(n) => v = CellVal::DateSerial(n as f64),
                    CellVal::Float(f) => v = CellVal::DateSerial(f),
                    _ => {}
                }
            }
            if include_formulas && let Some(f) = engine.get_formula(sheet_idx, r_idx, c_idx) {
                cell_row.push(CellVal::Formula {
                    formula: f.to_owned(),
                    val: Box::new(v),
                });
            } else {
                cell_row.push(v);
            }
        }
        if need_header_row {
            need_header_row = false;
            let raw_hdrs: Vec<String> = cell_row
                .iter()
                .enumerate()
                .map(|(i, c)| cell_to_header_name(c, i, &[], engine.date1904, dates_mode))
                .collect();
            let dedup = deduplicate_headers(raw_hdrs);
            if let Some(cols) = columns {
                let (p_names, p_idx, _) = compute_projection(&dedup, cols);
                headers = Some(p_names);
                proj_indices = Some(p_idx);
            } else {
                headers = Some(dedup);
            }
            if limit == Some(0) {
                break;
            }
            continue;
        }
        if cell_row.is_empty() {
            continue;
        }
        if skipped < skip {
            skipped += 1;
            continue;
        }
        if let Some(lim) = limit
            && emitted >= lim
        {
            break;
        }
        if columnar {
            let target_cols = match (&headers, &proj_indices) {
                (Some(h), _) => h.len(),
                (None, Some(p)) => p.len(),
                (None, None) => cell_row.len(),
            };
            while col_vectors.len() < target_cols {
                col_vectors.push(ColumnVector::with_capacity(64));
            }
            for (c_out, vec) in col_vectors.iter_mut().enumerate() {
                let src_idx = match &proj_indices {
                    Some(p) => p.get(c_out).copied().flatten(),
                    None => Some(c_out),
                };
                let val = src_idx
                    .and_then(|idx| cell_row.get(idx))
                    .cloned()
                    .unwrap_or(CellVal::Null);
                vec.push(val, col_row_count);
            }
            col_row_count += 1;
        } else {
            out_rows.push(cell_row);
        }
        emitted += 1;
    }

    if columnar {
        if need_header_row && matches!(header_cfg, HeaderConfig::FirstRow) {
            if let Some(cols) = columns {
                let (p_names, _, _) = compute_projection(&[], cols);
                headers = Some(p_names);
            } else {
                headers = Some(Vec::new());
            }
        }
        for v in &mut col_vectors {
            v.pad_to(col_row_count);
        }
        ParsedSheetPayload::Columns {
            headers,
            vectors: col_vectors,
            metadata,
        }
    } else {
        ParsedSheetPayload::Rows {
            headers,
            proj_indices,
            rows: out_rows,
            metadata,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn materialize_slab_into_list(
    py: Python<'_>,
    list_ptr: *mut ffi::PyObject,
    slab: &CellSlab,
    py_keys: Option<&PyHeaderKeys>,
    proj_indices: Option<&[Option<usize>]>,
    sst_py: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
    skip: usize,
    limit: Option<usize>,
    skipped: &mut usize,
    emitted: &mut usize,
    vals_buf: &mut Vec<*mut ffi::PyObject>,
) -> PyResult<bool> {
    let n_rows = slab.row_count();
    for r in 0..n_rows {
        if *skipped < skip {
            *skipped += 1;
            continue;
        }
        if let Some(lim) = limit
            && *emitted >= lim
        {
            return Ok(false);
        }
        let row = slab.row_slice(r);
        let item = if let Some(keys) = py_keys {
            unsafe {
                slab_row_to_py_dict(
                    py,
                    row,
                    slab,
                    keys,
                    proj_indices,
                    sst_py,
                    date1904,
                    dates_mode,
                    ctors,
                    vals_buf,
                )?
            }
        } else {
            unsafe {
                slab_row_to_py_tuple(
                    py,
                    row,
                    slab,
                    proj_indices,
                    sst_py,
                    date1904,
                    dates_mode,
                    ctors,
                )?
            }
        };
        let rc = unsafe { ffi::PyList_Append(list_ptr, item) };
        unsafe { ffi::Py_DECREF(item) };
        if rc != 0 {
            return Err(PyErr::fetch(py));
        }
        *emitted += 1;
        if let Some(lim) = limit
            && *emitted >= lim
        {
            return Ok(false);
        }
    }
    Ok(true)
}

type HeaderProjection = (
    Option<Vec<String>>,
    Option<Vec<Option<usize>>>,
    Option<HashSet<usize>>,
);

type ChunkStreamInit = Option<(SheetChunkStream, Option<Vec<CellVal>>)>;

#[allow(clippy::too_many_arguments)]
fn resolve_header_and_projection(
    header_cfg: &HeaderConfig,
    columns: Option<&[ColumnSelector]>,
    first_row: Option<&[CellVal]>,
    sst: &[String],
    date1904: bool,
    dates_mode: DatesMode,
) -> HeaderProjection {
    let mut headers: Option<Vec<String>> = match header_cfg {
        HeaderConfig::Explicit(h) => Some(h.clone()),
        HeaderConfig::FirstRow => {
            if let Some(row) = first_row {
                let raw_hdrs: Vec<String> = row
                    .iter()
                    .enumerate()
                    .map(|(i, c)| cell_to_header_name(c, i, sst, date1904, dates_mode))
                    .collect();
                Some(deduplicate_headers(raw_hdrs))
            } else {
                Some(Vec::new())
            }
        }
        HeaderConfig::None => None,
    };
    let mut proj_indices: Option<Vec<Option<usize>>> = None;
    let mut keep_cols: Option<HashSet<usize>> = None;
    if let Some(cols) = columns {
        if let Some(ref h) = headers {
            let (p_names, p_idx, k_set) = compute_projection(h, cols);
            headers = Some(p_names);
            proj_indices = Some(p_idx);
            keep_cols = Some(k_set);
        } else if matches!(header_cfg, HeaderConfig::None) {
            let mut k_set = HashSet::new();
            let mut p_idx = Vec::with_capacity(cols.len());
            for c in cols {
                if let ColumnSelector::Index(i) = c {
                    k_set.insert(*i);
                    p_idx.push(Some(*i));
                } else {
                    p_idx.push(None);
                }
            }
            proj_indices = Some(p_idx);
            keep_cols = Some(k_set);
        }
    }
    (headers, proj_indices, keep_cols)
}

/// Stream a single worksheet directly into a `PyList` via bounded `CellSlab` chunks (zero full-XML or `Vec<Vec<CellVal>>`).
/// Returns `Ok(Some(list))` on success, or `Ok(None)` if `SheetChunkStream` requested fallback to `SheetScanner`.
#[allow(clippy::too_many_arguments)]
fn load_sheet_rows_streaming(
    py: Python<'_>,
    zip: &OwnedZipArchive,
    target: &str,
    xf_is_date: &[bool],
    sst: &[String],
    sst_py: &PySstTable,
    header_cfg: &HeaderConfig,
    columns: Option<&[ColumnSelector]>,
    skip: usize,
    limit: Option<usize>,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<Option<Py<PyAny>>> {
    let need_header = matches!(header_cfg, HeaderConfig::FirstRow);
    let init_res = py
        .detach(|| -> Result<ChunkStreamInit, XlsxError> {
            let mut stream = SheetChunkStream::open(zip, target, 512 * 1024)?;
            let Some(first_row_opt) =
                stream.init_and_read_header(need_header, xf_is_date, sst.len())?
            else {
                return Ok(None);
            };
            Ok(Some((stream, first_row_opt)))
        })
        .map_err(map_xlsx_err)?;

    let Some((mut stream, first_row_opt)) = init_res else {
        return Ok(None);
    };

    let (headers, proj_indices, keep_cols) = resolve_header_and_projection(
        header_cfg,
        columns,
        first_row_opt.as_deref(),
        sst,
        date1904,
        dates_mode,
    );
    let py_keys = match headers {
        Some(ref hdrs) => Some(PyHeaderKeys::build(py, hdrs)?),
        None => None,
    };

    let list_ptr = unsafe { ffi::PyList_New(0) };
    if list_ptr.is_null() {
        return Err(PyErr::fetch(py));
    }
    if limit == Some(0) {
        return Ok(Some(unsafe {
            Bound::from_owned_ptr(py, list_ptr).unbind()
        }));
    }

    let entry_size = zip
        .get_entry(target)
        .ok()
        .flatten()
        .map_or(0, |e| e.uncompressed_size);
    let n_workers = default_threads().min(4);
    let use_parallel = n_workers > 1 && entry_size >= 1024 * 1024;

    let mut skipped = 0usize;
    let mut emitted = 0usize;
    let mut vals_buf: Vec<*mut ffi::PyObject> =
        Vec::with_capacity(py_keys.as_ref().map_or(0, |k| k.keys.len()));

    if !use_parallel {
        let mut raw_buf = Vec::with_capacity(512 * 1024 + 64 * 1024);
        let mut slab = CellSlab::with_capacity(4096, 65_536);
        loop {
            let step = py
                .detach(|| -> Result<ChunkStreamStatus, XlsxError> {
                    let st = stream.next_chunk(&mut raw_buf)?;
                    if matches!(st, ChunkStreamStatus::Chunk) {
                        parse_sheet_slice_into_slab(
                            &raw_buf,
                            xf_is_date,
                            sst.len(),
                            keep_cols.as_ref(),
                            &mut slab,
                        )?;
                    }
                    Ok(st)
                })
                .map_err(map_xlsx_err);
            let status = match step {
                Ok(s) => s,
                Err(e) => {
                    unsafe { ffi::Py_DECREF(list_ptr) };
                    return Err(e);
                }
            };
            match status {
                ChunkStreamStatus::Chunk => {
                    match materialize_slab_into_list(
                        py,
                        list_ptr,
                        &slab,
                        py_keys.as_ref(),
                        proj_indices.as_deref(),
                        sst_py,
                        date1904,
                        dates_mode,
                        ctors,
                        skip,
                        limit,
                        &mut skipped,
                        &mut emitted,
                        &mut vals_buf,
                    ) {
                        Ok(true) => {}
                        Ok(false) => break,
                        Err(e) => {
                            unsafe { ffi::Py_DECREF(list_ptr) };
                            return Err(e);
                        }
                    }
                }
                ChunkStreamStatus::Done => break,
                ChunkStreamStatus::Fallback => {
                    unsafe { ffi::Py_DECREF(list_ptr) };
                    return Ok(None);
                }
            }
        }
        return Ok(Some(unsafe {
            Bound::from_owned_ptr(py, list_ptr).unbind()
        }));
    }

    // Bounded multi-threaded producer-consumer pipeline:
    // Producer inflates 512 KiB chunks -> N workers parse into recycled CellSlabs -> main GIL thread materializes in order.
    enum PipeMsg {
        Slab(usize, CellSlab),
        Fallback,
        Err(XlsxError),
    }

    let stop = AtomicBool::new(false);
    let (raw_tx, raw_rx) = mpsc::sync_channel::<(usize, Vec<u8>)>(n_workers * 2);
    let (raw_pool_tx, raw_pool_rx) = mpsc::sync_channel::<Vec<u8>>(n_workers * 3);
    let (slab_pool_tx, slab_pool_rx) = mpsc::sync_channel::<CellSlab>(n_workers * 3);
    let (out_tx, out_rx) = mpsc::sync_channel::<PipeMsg>(n_workers * 2);

    for _ in 0..(n_workers * 2) {
        let _ = raw_pool_tx.try_send(Vec::with_capacity(512 * 1024 + 64 * 1024));
        let _ = slab_pool_tx.try_send(CellSlab::with_capacity(4096, 65_536));
    }

    let raw_rx_shared = std::sync::Mutex::new(raw_rx);
    let slab_pool_rx_shared = std::sync::Mutex::new(slab_pool_rx);
    let sst_len = sst.len();
    let keep_ref = keep_cols.as_ref();

    let mut fallback_triggered = false;
    let mut final_err: Option<PyErr> = None;

    std::thread::scope(|scope| {
        let stop_ref = &stop;
        let out_tx_prod = out_tx.clone();
        scope.spawn(move || {
            let mut seq = 0usize;
            while !stop_ref.load(Ordering::Relaxed) {
                let mut buf = raw_pool_rx
                    .try_recv()
                    .unwrap_or_else(|_| Vec::with_capacity(512 * 1024 + 64 * 1024));
                match stream.next_chunk(&mut buf) {
                    Ok(ChunkStreamStatus::Chunk) => {
                        if raw_tx.send((seq, buf)).is_err() {
                            break;
                        }
                        seq += 1;
                    }
                    Ok(ChunkStreamStatus::Done) => break,
                    Ok(ChunkStreamStatus::Fallback) => {
                        let _ = out_tx_prod.send(PipeMsg::Fallback);
                        break;
                    }
                    Err(e) => {
                        let _ = out_tx_prod.send(PipeMsg::Err(e));
                        break;
                    }
                }
            }
            drop(raw_tx);
            drop(out_tx_prod);
        });

        for _ in 0..n_workers {
            let raw_rx_m = &raw_rx_shared;
            let slab_rx_m = &slab_pool_rx_shared;
            let raw_pool_tx_w = raw_pool_tx.clone();
            let out_tx_w = out_tx.clone();
            let stop_w = &stop;
            scope.spawn(move || {
                while !stop_w.load(Ordering::Relaxed) {
                    let item = {
                        let guard = raw_rx_m.lock().unwrap_or_else(|e| e.into_inner());
                        guard.recv()
                    };
                    let Ok((seq, raw_buf)) = item else {
                        break;
                    };
                    let mut slab = {
                        let guard = slab_rx_m.lock().unwrap_or_else(|e| e.into_inner());
                        guard
                            .try_recv()
                            .unwrap_or_else(|_| CellSlab::with_capacity(4096, 65_536))
                    };
                    let res = parse_sheet_slice_into_slab(
                        &raw_buf, xf_is_date, sst_len, keep_ref, &mut slab,
                    );
                    let _ = raw_pool_tx_w.try_send(raw_buf);
                    match res {
                        Ok(()) => {
                            if out_tx_w.send(PipeMsg::Slab(seq, slab)).is_err() {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = out_tx_w.send(PipeMsg::Err(e));
                            break;
                        }
                    }
                }
                drop(out_tx_w);
            });
        }
        drop(out_tx);
        drop(raw_pool_tx);

        let mut next_seq = 0usize;
        let mut pending: BTreeMap<usize, CellSlab> = BTreeMap::new();
        let out_rx_m = std::sync::Mutex::new(out_rx);
        loop {
            let msg = py.detach(|| {
                let guard = out_rx_m.lock().unwrap_or_else(|e| e.into_inner());
                guard.recv()
            });
            let Ok(msg) = msg else {
                break;
            };
            match msg {
                PipeMsg::Slab(seq, slab) => {
                    pending.insert(seq, slab);
                    while let Some(mut s) = pending.remove(&next_seq) {
                        next_seq += 1;
                        match materialize_slab_into_list(
                            py,
                            list_ptr,
                            &s,
                            py_keys.as_ref(),
                            proj_indices.as_deref(),
                            sst_py,
                            date1904,
                            dates_mode,
                            ctors,
                            skip,
                            limit,
                            &mut skipped,
                            &mut emitted,
                            &mut vals_buf,
                        ) {
                            Ok(true) => {
                                s.clear();
                                let _ = slab_pool_tx.try_send(s);
                            }
                            Ok(false) => {
                                stop.store(true, Ordering::Relaxed);
                                break;
                            }
                            Err(e) => {
                                stop.store(true, Ordering::Relaxed);
                                final_err = Some(e);
                                break;
                            }
                        }
                    }
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                }
                PipeMsg::Fallback => {
                    stop.store(true, Ordering::Relaxed);
                    fallback_triggered = true;
                    break;
                }
                PipeMsg::Err(e) => {
                    stop.store(true, Ordering::Relaxed);
                    final_err = Some(map_xlsx_err(e));
                    break;
                }
            }
        }
        drop(out_rx_m);
        drop(slab_pool_tx);
    });

    if let Some(e) = final_err {
        unsafe { ffi::Py_DECREF(list_ptr) };
        return Err(e);
    }
    if fallback_triggered {
        unsafe { ffi::Py_DECREF(list_ptr) };
        return Ok(None);
    }
    Ok(Some(unsafe {
        Bound::from_owned_ptr(py, list_ptr).unbind()
    }))
}

/// Bounded multi-sheet row-mode pipeline: 4 workers inflate & parse sheets in 512 KiB chunks into recycled CellSlabs
/// while the main GIL thread materializes each sheet directly into its `PyList` as slabs arrive.
#[allow(clippy::too_many_arguments)]
fn load_workbook_rows_streaming(
    py: Python<'_>,
    zip: &OwnedZipArchive,
    selected: &[(usize, SheetMeta)],
    xf_is_date: &[bool],
    sst: &[String],
    sst_py: &PySstTable,
    header_cfg: &HeaderConfig,
    columns: Option<&[ColumnSelector]>,
    skip: usize,
    limit: Option<usize>,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<Option<Vec<Py<PyAny>>>> {
    let num_sheets = selected.len();
    let mut sheet_lists: Vec<*mut ffi::PyObject> = Vec::with_capacity(num_sheets);
    for _ in 0..num_sheets {
        let lp = unsafe { ffi::PyList_New(0) };
        if lp.is_null() {
            for p in sheet_lists {
                unsafe { ffi::Py_DECREF(p) };
            }
            return Err(PyErr::fetch(py));
        }
        sheet_lists.push(lp);
    }

    if limit == Some(0) {
        let out = sheet_lists
            .into_iter()
            .map(|p| unsafe { Bound::from_owned_ptr(py, p).unbind() })
            .collect();
        return Ok(Some(out));
    }

    enum WbMsg {
        Headers {
            sheet_pos: usize,
            headers: Option<Vec<String>>,
            proj_indices: Option<Vec<Option<usize>>>,
        },
        Slab {
            sheet_pos: usize,
            slab: CellSlab,
        },
        Fallback,
        Err(XlsxError),
    }

    let n_workers = default_threads().min(4).min(num_sheets.max(1));
    let need_header = matches!(header_cfg, HeaderConfig::FirstRow);
    let sst_len = sst.len();

    let stop = AtomicBool::new(false);
    let next_sheet = AtomicUsize::new(0);
    let (out_tx, out_rx) = mpsc::sync_channel::<WbMsg>(n_workers * 2);
    let (slab_pool_tx, slab_pool_rx) = mpsc::sync_channel::<CellSlab>(n_workers * 3);
    for _ in 0..(n_workers * 2) {
        let _ = slab_pool_tx.try_send(CellSlab::with_capacity(4096, 65_536));
    }
    let slab_pool_rx_shared = std::sync::Mutex::new(slab_pool_rx);

    let mut sheet_keys: Vec<Option<PyHeaderKeys>> = (0..num_sheets).map(|_| None).collect();
    let mut sheet_proj: Vec<Option<Vec<Option<usize>>>> = (0..num_sheets).map(|_| None).collect();
    let mut sheet_skipped: Vec<usize> = vec![0; num_sheets];
    let mut sheet_emitted: Vec<usize> = vec![0; num_sheets];
    let mut sheet_done: Vec<bool> = vec![false; num_sheets];
    let mut vals_buf: Vec<*mut ffi::PyObject> = Vec::with_capacity(64);
    let mut fallback_triggered = false;
    let mut final_err: Option<PyErr> = None;

    std::thread::scope(|scope| {
        for _ in 0..n_workers {
            let stop_w = &stop;
            let next_w = &next_sheet;
            let slab_rx_m = &slab_pool_rx_shared;
            let out_tx_w = out_tx.clone();
            scope.spawn(move || {
                let mut raw_buf = Vec::with_capacity(512 * 1024 + 64 * 1024);
                while !stop_w.load(Ordering::Relaxed) {
                    let sheet_pos = next_w.fetch_add(1, Ordering::Relaxed);
                    if sheet_pos >= num_sheets {
                        break;
                    }
                    let target = &selected[sheet_pos].1.target;
                    let mut stream = match SheetChunkStream::open(zip, target, 512 * 1024) {
                        Ok(s) => s,
                        Err(e) => {
                            let _ = out_tx_w.send(WbMsg::Err(e));
                            break;
                        }
                    };
                    let first_row_opt =
                        match stream.init_and_read_header(need_header, xf_is_date, sst_len) {
                            Ok(Some(opt)) => opt,
                            Ok(None) => {
                                let _ = out_tx_w.send(WbMsg::Fallback);
                                break;
                            }
                            Err(e) => {
                                let _ = out_tx_w.send(WbMsg::Err(e));
                                break;
                            }
                        };
                    let (headers, proj_indices, keep_cols) = resolve_header_and_projection(
                        header_cfg,
                        columns,
                        first_row_opt.as_deref(),
                        sst,
                        date1904,
                        dates_mode,
                    );
                    if out_tx_w
                        .send(WbMsg::Headers {
                            sheet_pos,
                            headers,
                            proj_indices,
                        })
                        .is_err()
                    {
                        break;
                    }

                    loop {
                        if stop_w.load(Ordering::Relaxed) {
                            break;
                        }
                        match stream.next_chunk(&mut raw_buf) {
                            Ok(ChunkStreamStatus::Chunk) => {
                                let mut slab = {
                                    let guard = slab_rx_m.lock().unwrap_or_else(|e| e.into_inner());
                                    guard
                                        .try_recv()
                                        .unwrap_or_else(|_| CellSlab::with_capacity(4096, 65_536))
                                };
                                match parse_sheet_slice_into_slab(
                                    &raw_buf,
                                    xf_is_date,
                                    sst_len,
                                    keep_cols.as_ref(),
                                    &mut slab,
                                ) {
                                    Ok(()) => {
                                        if out_tx_w.send(WbMsg::Slab { sheet_pos, slab }).is_err() {
                                            break;
                                        }
                                    }
                                    Err(e) => {
                                        let _ = out_tx_w.send(WbMsg::Err(e));
                                        break;
                                    }
                                }
                            }
                            Ok(ChunkStreamStatus::Done) => break,
                            Ok(ChunkStreamStatus::Fallback) => {
                                let _ = out_tx_w.send(WbMsg::Fallback);
                                break;
                            }
                            Err(e) => {
                                let _ = out_tx_w.send(WbMsg::Err(e));
                                break;
                            }
                        }
                    }
                }
                drop(out_tx_w);
            });
        }
        drop(out_tx);

        let out_rx_m = std::sync::Mutex::new(out_rx);
        loop {
            let msg = py.detach(|| {
                let guard = out_rx_m.lock().unwrap_or_else(|e| e.into_inner());
                guard.recv()
            });
            let Ok(msg) = msg else {
                break;
            };
            match msg {
                WbMsg::Headers {
                    sheet_pos,
                    headers,
                    proj_indices,
                } => {
                    if let Some(ref hdrs) = headers {
                        match PyHeaderKeys::build(py, hdrs) {
                            Ok(pk) => sheet_keys[sheet_pos] = Some(pk),
                            Err(e) => {
                                stop.store(true, Ordering::Relaxed);
                                final_err = Some(e);
                                break;
                            }
                        }
                    }
                    sheet_proj[sheet_pos] = proj_indices;
                }
                WbMsg::Slab {
                    sheet_pos,
                    mut slab,
                } => {
                    if !sheet_done[sheet_pos] {
                        match materialize_slab_into_list(
                            py,
                            sheet_lists[sheet_pos],
                            &slab,
                            sheet_keys[sheet_pos].as_ref(),
                            sheet_proj[sheet_pos].as_deref(),
                            sst_py,
                            date1904,
                            dates_mode,
                            ctors,
                            skip,
                            limit,
                            &mut sheet_skipped[sheet_pos],
                            &mut sheet_emitted[sheet_pos],
                            &mut vals_buf,
                        ) {
                            Ok(true) => {}
                            Ok(false) => {
                                sheet_done[sheet_pos] = true;
                            }
                            Err(e) => {
                                stop.store(true, Ordering::Relaxed);
                                final_err = Some(e);
                                break;
                            }
                        }
                    }
                    slab.clear();
                    let _ = slab_pool_tx.try_send(slab);
                }
                WbMsg::Fallback => {
                    stop.store(true, Ordering::Relaxed);
                    fallback_triggered = true;
                    break;
                }
                WbMsg::Err(e) => {
                    stop.store(true, Ordering::Relaxed);
                    final_err = Some(map_xlsx_err(e));
                    break;
                }
            }
        }
        drop(out_rx_m);
        drop(slab_pool_tx);
    });

    if let Some(e) = final_err {
        for p in sheet_lists {
            unsafe { ffi::Py_DECREF(p) };
        }
        return Err(e);
    }
    if fallback_triggered {
        for p in sheet_lists {
            unsafe { ffi::Py_DECREF(p) };
        }
        return Ok(None);
    }
    let out = sheet_lists
        .into_iter()
        .map(|p| unsafe { Bound::from_owned_ptr(py, p).unbind() })
        .collect();
    Ok(Some(out))
}

#[pyfunction]
#[pyo3(signature = (
    source,
    is_path = false,
    sheet = None,
    header = None,
    columns = None,
    layout = "rows",
    skip = 0,
    limit = None,
    dates = "date",
    formulas = false,
    evaluate = false,
    limits = None,
    formula_cls = None,
    error_cls = None,
    frozendict_cls = None,
    array_fn = None
))]
#[allow(clippy::too_many_arguments)]
pub fn load_py(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: bool,
    sheet: Option<&Bound<'_, PyAny>>,
    header: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: usize,
    limit: Option<usize>,
    dates: &str,
    formulas: bool,
    evaluate: bool,
    limits: Option<&Bound<'_, PyAny>>,
    formula_cls: Option<&Bound<'_, PyAny>>,
    error_cls: Option<&Bound<'_, PyAny>>,
    frozendict_cls: Option<&Bound<'_, PyAny>>,
    array_fn: Option<&Bound<'_, PyAny>>,
) -> PyResult<Py<PyAny>> {
    let sec_limits = extract_limits(limits)?;
    let sheet_sel = parse_sheet_selector(sheet)?;
    let header_cfg = parse_header_config(header)?;
    let col_sel = parse_columns_selector(columns)?;
    let columnar = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(
                "layout must be 'rows' or 'columns'",
            ));
        }
    };
    let dates_mode = DatesMode::parse(dates)?;
    let ctors = PyConstructors::load(py, formula_cls, error_cls, frozendict_cls, array_fn)?;
    let zip = open_zip_from_source(source, is_path, sec_limits)?;

    if evaluate {
        let (info, engine) = py
            .detach(|| -> Result<_, XlsxError> {
                let info = inspect_archive(&zip)?;
                let eng = crate::core::formula::FormulaEngineCore::from_archive(&zip)?;
                Ok((info, eng))
            })
            .map_err(map_xlsx_err)?;
        let (s_idx, _) = resolve_sheet(&info, sheet_sel.as_ref())?;
        let payload = payload_from_evaluated_sheet(
            &engine,
            s_idx,
            &header_cfg,
            col_sel.as_deref(),
            columnar,
            skip,
            limit,
            dates_mode,
            formulas,
            SheetMetadata::default(),
        );
        let sst_py = PySstTable::build(py, &[])?;
        return materialize_payload(py, payload, &sst_py, engine.date1904, dates_mode, &ctors);
    }

    let (info, xf, sst) = py
        .detach(|| -> Result<_, XlsxError> {
            let info = inspect_archive(&zip)?;
            let xf = parse_styles(&zip, info.styles_path.as_deref())?;
            let sst = parse_shared_strings(
                &zip,
                info.shared_strings_path.as_deref(),
                zip.limits.max_shared_strings,
            )?;
            Ok((info, xf, sst))
        })
        .map_err(map_xlsx_err)?;

    let (_, meta) = resolve_sheet(&info, sheet_sel.as_ref())?;
    let target = meta.target.clone();
    let sst_py = PySstTable::build(py, &sst)?;

    if !columnar
        && !formulas
        && let Some(list_obj) = load_sheet_rows_streaming(
            py,
            &zip,
            &target,
            &xf,
            &sst,
            &sst_py,
            &header_cfg,
            col_sel.as_deref(),
            skip,
            limit,
            info.date1904,
            dates_mode,
            &ctors,
        )?
    {
        return Ok(list_obj);
    }

    let payload = py
        .detach(|| {
            parse_sheet_rust(
                &zip,
                &target,
                &xf,
                &sst,
                &header_cfg,
                col_sel.as_deref(),
                columnar,
                skip,
                limit,
                info.date1904,
                dates_mode,
                formulas,
                false,
                false,
            )
        })
        .map_err(map_xlsx_err)?;

    materialize_payload(py, payload, &sst_py, info.date1904, dates_mode, &ctors)
}

#[pyfunction]
#[pyo3(signature = (
    source,
    is_path = false,
    sheets = None,
    header = None,
    columns = None,
    layout = "rows",
    skip = 0,
    limit = None,
    dates = "date",
    formulas = false,
    evaluate = false,
    include_metadata = false,
    limits = None,
    formula_cls = None,
    error_cls = None,
    frozendict_cls = None,
    array_fn = None,
    preserve_empty_rows = false
))]
#[allow(clippy::too_many_arguments)]
pub fn load_workbook_py(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: bool,
    sheets: Option<&Bound<'_, PyAny>>,
    header: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    layout: &str,
    skip: usize,
    limit: Option<usize>,
    dates: &str,
    formulas: bool,
    evaluate: bool,
    include_metadata: bool,
    limits: Option<&Bound<'_, PyAny>>,
    formula_cls: Option<&Bound<'_, PyAny>>,
    error_cls: Option<&Bound<'_, PyAny>>,
    frozendict_cls: Option<&Bound<'_, PyAny>>,
    array_fn: Option<&Bound<'_, PyAny>>,
    preserve_empty_rows: bool,
) -> PyResult<Py<PyAny>> {
    let sec_limits = extract_limits(limits)?;
    let header_cfg = parse_header_config(header)?;
    let col_sel = parse_columns_selector(columns)?;
    let columnar = match layout {
        "rows" => false,
        "columns" => true,
        _ => {
            return Err(pyo3::exceptions::PyValueError::new_err(
                "layout must be 'rows' or 'columns'",
            ));
        }
    };
    let dates_mode = DatesMode::parse(dates)?;
    let ctors = PyConstructors::load(py, formula_cls, error_cls, frozendict_cls, array_fn)?;

    let mut selectors: Option<Vec<SheetSelector>> = None;
    if let Some(s) = sheets
        && !s.is_none()
    {
        let mut v = Vec::new();
        for item in s.try_iter()? {
            let item = item?;
            if let Ok(idx) = item.extract::<isize>() {
                v.push(SheetSelector::Index(idx));
            } else if let Ok(name) = item.extract::<String>() {
                v.push(SheetSelector::Name(name));
            } else {
                return Err(pyo3::exceptions::PyTypeError::new_err(
                    "sheets items must be int or str",
                ));
            }
        }
        selectors = Some(v);
    }

    let zip = open_zip_from_source(source, is_path, sec_limits)?;
    let (info, xf, sst) = py
        .detach(|| -> Result<_, XlsxError> {
            let info = inspect_archive(&zip)?;
            let xf = parse_styles(&zip, info.styles_path.as_deref())?;
            let sst = parse_shared_strings(
                &zip,
                info.shared_strings_path.as_deref(),
                zip.limits.max_shared_strings,
            )?;
            Ok((info, xf, sst))
        })
        .map_err(map_xlsx_err)?;

    let selected: Vec<(usize, SheetMeta)> = match selectors {
        Some(ref sels) => sels
            .iter()
            .map(|sel| resolve_sheet(&info, Some(sel)).map(|(i, m)| (i, m.clone())))
            .collect::<PyResult<Vec<_>>>()?,
        None => info.sheets.iter().cloned().enumerate().collect(),
    };

    if evaluate {
        let engine = py
            .detach(|| crate::core::formula::FormulaEngineCore::from_archive(&zip))
            .map_err(map_xlsx_err)?;
        let sst_py = PySstTable::build(py, &[])?;
        let out_wb = PyDict::new(py);
        out_wb.set_item("date1904", engine.date1904)?;
        let py_sheets = PyList::empty(py);
        for (idx, meta) in selected {
            let sd = PyDict::new(py);
            sd.set_item("name", &meta.name)?;
            sd.set_item("index", idx)?;
            sd.set_item("state", &meta.state)?;
            let payload = payload_from_evaluated_sheet(
                &engine,
                idx,
                &header_cfg,
                col_sel.as_deref(),
                columnar,
                skip,
                limit,
                dates_mode,
                formulas,
                SheetMetadata::default(),
            );
            let rows_obj =
                materialize_payload(py, payload, &sst_py, engine.date1904, dates_mode, &ctors)?;
            sd.set_item("rows", rows_obj)?;
            py_sheets.append(sd)?;
        }
        out_wb.set_item("sheets", py_sheets)?;
        return Ok(out_wb.into_any().unbind());
    }

    let sst_py = PySstTable::build(py, &sst)?;

    if !columnar && !formulas && !include_metadata && !preserve_empty_rows {
        let streamed_rows: Option<Vec<Py<PyAny>>> = if default_threads() <= 1 || selected.len() <= 1
        {
            let mut out = Vec::with_capacity(selected.len());
            let mut ok = true;
            for (_, meta) in &selected {
                if let Some(list_obj) = load_sheet_rows_streaming(
                    py,
                    &zip,
                    &meta.target,
                    &xf,
                    &sst,
                    &sst_py,
                    &header_cfg,
                    col_sel.as_deref(),
                    skip,
                    limit,
                    info.date1904,
                    dates_mode,
                    &ctors,
                )? {
                    out.push(list_obj);
                } else {
                    ok = false;
                    break;
                }
            }
            if ok { Some(out) } else { None }
        } else {
            load_workbook_rows_streaming(
                py,
                &zip,
                &selected,
                &xf,
                &sst,
                &sst_py,
                &header_cfg,
                col_sel.as_deref(),
                skip,
                limit,
                info.date1904,
                dates_mode,
                &ctors,
            )?
        };

        if let Some(sheet_rows_list) = streamed_rows {
            let out_wb = PyDict::new(py);
            out_wb.set_item("date1904", info.date1904)?;
            let py_sheets = PyList::empty(py);
            for ((idx, meta), rows_obj) in selected.into_iter().zip(sheet_rows_list) {
                let sd = PyDict::new(py);
                sd.set_item("name", &meta.name)?;
                sd.set_item("index", idx)?;
                sd.set_item("state", &meta.state)?;
                sd.set_item("rows", rows_obj)?;
                py_sheets.append(sd)?;
            }
            out_wb.set_item("sheets", py_sheets)?;
            return Ok(out_wb.into_any().unbind());
        }
    }

    // Fallback or columnar / metadata / formulas / preserve_empty_rows:
    // Bound worker concurrency to min(cores, 4) and materialize+drop each sheet as it finishes.
    let threads = default_threads().min(4).min(selected.len().max(1));
    let out_wb = PyDict::new(py);
    out_wb.set_item("date1904", info.date1904)?;
    let py_sheets = PyList::empty(py);

    if threads <= 1 || selected.len() <= 1 {
        for (idx, meta) in selected {
            let payload = py
                .detach(|| {
                    parse_sheet_rust(
                        &zip,
                        &meta.target,
                        &xf,
                        &sst,
                        &header_cfg,
                        col_sel.as_deref(),
                        columnar,
                        skip,
                        limit,
                        info.date1904,
                        dates_mode,
                        formulas,
                        include_metadata,
                        preserve_empty_rows,
                    )
                })
                .map_err(map_xlsx_err)?;
            let sd = PyDict::new(py);
            sd.set_item("name", &meta.name)?;
            sd.set_item("index", idx)?;
            sd.set_item("state", &meta.state)?;
            if include_metadata {
                let meta_ref = match &payload {
                    ParsedSheetPayload::Rows { metadata, .. } => metadata,
                    ParsedSheetPayload::Columns { metadata, .. } => metadata,
                };
                sd.set_item("metadata", metadata_to_py(py, meta_ref)?)?;
            }
            let rows_obj =
                materialize_payload(py, payload, &sst_py, info.date1904, dates_mode, &ctors)?;
            sd.set_item("rows", rows_obj)?;
            py_sheets.append(sd)?;
        }
    } else {
        let num_sheets = selected.len();
        let next_sheet = AtomicUsize::new(0);
        let (tx, rx) =
            mpsc::sync_channel::<(usize, Result<ParsedSheetPayload, XlsxError>)>(threads);
        let mut sheet_objs: Vec<Option<Py<PyAny>>> = (0..num_sheets).map(|_| None).collect();
        let mut first_err: Option<PyErr> = None;

        std::thread::scope(|scope| {
            for _ in 0..threads {
                let next_w = &next_sheet;
                let tx_w = tx.clone();
                let zip_ref = &zip;
                let xf_ref = &xf;
                let sst_ref = &sst;
                let hdr_ref = &header_cfg;
                let col_ref = col_sel.as_deref();
                let d1904 = info.date1904;
                let sel_ref = &selected;
                scope.spawn(move || {
                    loop {
                        let pos = next_w.fetch_add(1, Ordering::Relaxed);
                        if pos >= num_sheets {
                            break;
                        }
                        let res = parse_sheet_rust(
                            zip_ref,
                            &sel_ref[pos].1.target,
                            xf_ref,
                            sst_ref,
                            hdr_ref,
                            col_ref,
                            columnar,
                            skip,
                            limit,
                            d1904,
                            dates_mode,
                            formulas,
                            include_metadata,
                            preserve_empty_rows,
                        );
                        if tx_w.send((pos, res)).is_err() {
                            break;
                        }
                    }
                    drop(tx_w);
                });
            }
            drop(tx);

            let rx_m = std::sync::Mutex::new(rx);
            while let Ok((pos, res)) = py.detach(|| {
                let guard = rx_m.lock().unwrap_or_else(|e| e.into_inner());
                guard.recv()
            }) {
                match res {
                    Ok(payload) => {
                        let (idx, ref meta) = selected[pos];
                        let build_res = (|| -> PyResult<Py<PyAny>> {
                            let sd = PyDict::new(py);
                            sd.set_item("name", &meta.name)?;
                            sd.set_item("index", idx)?;
                            sd.set_item("state", &meta.state)?;
                            if include_metadata {
                                let meta_ref = match &payload {
                                    ParsedSheetPayload::Rows { metadata, .. } => metadata,
                                    ParsedSheetPayload::Columns { metadata, .. } => metadata,
                                };
                                sd.set_item("metadata", metadata_to_py(py, meta_ref)?)?;
                            }
                            let rows_obj = materialize_payload(
                                py,
                                payload,
                                &sst_py,
                                info.date1904,
                                dates_mode,
                                &ctors,
                            )?;
                            sd.set_item("rows", rows_obj)?;
                            Ok(sd.into_any().unbind())
                        })();
                        match build_res {
                            Ok(obj) => sheet_objs[pos] = Some(obj),
                            Err(e) => {
                                first_err = Some(e);
                                break;
                            }
                        }
                    }
                    Err(e) => {
                        first_err = Some(map_xlsx_err(e));
                        break;
                    }
                }
            }
            drop(rx_m);
        });

        if let Some(e) = first_err {
            return Err(e);
        }
        for obj in sheet_objs.into_iter().flatten() {
            py_sheets.append(obj)?;
        }
    }

    out_wb.set_item("sheets", py_sheets)?;
    let _ = PyTuple::empty(py);
    Ok(out_wb.into_any().unbind())
}
