use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;

use crc32fast::Hasher as CrcHasher;
use pyo3::buffer::PyBuffer;
use pyo3::ffi;
use pyo3::prelude::*;
use pyo3::types::{PyAny, PyByteArray, PyBytes, PyDict, PyList, PyMapping, PyString, PyTuple};

use crate::core::dates::{DateParts, date_parts_to_serial};
use crate::core::simd_xml::{FloatEncoder, write_col_letters_fast, write_escaped_xml_fast};
use crate::core::writer::{
    AlignSpec, BorderEdgeSpec, BorderSpec, CellInput, ColWidthSpec, FontSpec, SharedStringsBuilder,
    SheetInput, StyleSpec, StylesBuilder, build_package_meta_files, compress_raw_deflate_block,
    encode_cell_xml, validate_sheet_name, write_cell_ref_fast, write_workbook,
};
use crate::core::zip::ZipStreamWriter;
use crate::core::{XlsxError, default_threads};

use crate::py_util::{PyHeaderKeys, ensure_datetime_capi, map_xlsx_err};

#[cfg(not(windows))]
unsafe extern "C" {
    fn _PyDict_GetItem_KnownHash(
        dict: *mut ffi::PyObject,
        key: *mut ffi::PyObject,
        hash: ffi::Py_hash_t,
    ) -> *mut ffi::PyObject;
}

fn extract_style_spec(obj: &Bound<'_, PyAny>) -> PyResult<StyleSpec> {
    let mut sp = StyleSpec::default();
    if let Ok(v) = obj.getattr("num_fmt")
        && !v.is_none()
    {
        sp.num_fmt = Some(v.extract::<String>()?);
    }
    if let Ok(v) = obj.getattr("font")
        && !v.is_none()
    {
        let mut f = FontSpec::default();
        if let Ok(n) = v.getattr("name")
            && !n.is_none()
        {
            f.name = Some(n.extract()?);
        }
        if let Ok(s) = v.getattr("size")
            && !s.is_none()
        {
            f.size = Some(s.extract()?);
        }
        if let Ok(b) = v.getattr("bold")
            && let Ok(bv) = b.extract::<bool>()
        {
            f.bold = bv;
        }
        if let Ok(i) = v.getattr("italic")
            && let Ok(iv) = i.extract::<bool>()
        {
            f.italic = iv;
        }
        if let Ok(u) = v.getattr("underline")
            && let Ok(uv) = u.extract::<bool>()
        {
            f.underline = uv;
        }
        if let Ok(c) = v.getattr("color")
            && !c.is_none()
        {
            f.color = Some(c.extract()?);
        }
        sp.font = Some(f);
    }
    if let Ok(v) = obj.getattr("fill_color")
        && !v.is_none()
    {
        sp.fill_color = Some(v.extract()?);
    } else if let Ok(v) = obj.getattr("fill")
        && !v.is_none()
    {
        if let Ok(c) = v.extract::<String>() {
            sp.fill_color = Some(c);
        } else if let Ok(c) = v.getattr("color")
            && !c.is_none()
        {
            sp.fill_color = Some(c.extract()?);
        }
    }
    if let Ok(v) = obj.getattr("border")
        && !v.is_none()
    {
        let mut b = BorderSpec::default();
        let extract_edge = |attr: &str| -> PyResult<Option<BorderEdgeSpec>> {
            if let Ok(e) = v.getattr(attr)
                && !e.is_none()
            {
                let mut es = BorderEdgeSpec::default();
                if let Ok(st) = e.getattr("style")
                    && !st.is_none()
                {
                    es.style = Some(st.extract()?);
                }
                if let Ok(co) = e.getattr("color")
                    && !co.is_none()
                {
                    es.color = Some(co.extract()?);
                }
                return Ok(Some(es));
            }
            Ok(None)
        };
        b.top = extract_edge("top")?;
        b.right = extract_edge("right")?;
        b.bottom = extract_edge("bottom")?;
        b.left = extract_edge("left")?;
        sp.border = Some(b);
    }
    if let Ok(v) = obj.getattr("alignment")
        && !v.is_none()
    {
        let mut a = AlignSpec::default();
        if let Ok(h) = v.getattr("horizontal")
            && !h.is_none()
        {
            a.horizontal = Some(h.extract()?);
        }
        if let Ok(vt) = v.getattr("vertical")
            && !vt.is_none()
        {
            a.vertical = Some(vt.extract()?);
        }
        if let Ok(wt) = v.getattr("wrap_text")
            && let Ok(wb) = wt.extract::<bool>()
        {
            a.wrap_text = wb;
        }
        sp.alignment = Some(a);
    }
    Ok(sp)
}

#[inline]
unsafe fn extract_cell_ptr(py: Python<'_>, ptr: *mut ffi::PyObject) -> PyResult<CellInput> {
    unsafe {
        if ffi::Py_IsNone(ptr) != 0 {
            return Ok(CellInput::Null);
        }
        if ffi::PyBool_Check(ptr) != 0 {
            return Ok(CellInput::Bool(ptr == ffi::Py_True()));
        }
        if ffi::PyLong_Check(ptr) != 0 {
            let v = ffi::PyLong_AsLongLong(ptr);
            if v == -1 && !ffi::PyErr_Occurred().is_null() {
                ffi::PyErr_Clear();
                let f = ffi::PyLong_AsDouble(ptr);
                return Ok(CellInput::Float(f));
            }
            return Ok(CellInput::Int(v));
        }
        if ffi::PyFloat_Check(ptr) != 0 {
            return Ok(CellInput::Float(ffi::PyFloat_AS_DOUBLE(ptr)));
        }
        if ffi::PyUnicode_Check(ptr) != 0 {
            let mut size: ffi::Py_ssize_t = 0;
            let raw = ffi::PyUnicode_AsUTF8AndSize(ptr, &mut size);
            if !raw.is_null() {
                let slice = std::slice::from_raw_parts(raw.cast::<u8>(), size as usize);
                if let Ok(s) = std::str::from_utf8(slice) {
                    return Ok(CellInput::Str(s.to_owned()));
                }
            }
            if !ffi::PyErr_Occurred().is_null() {
                ffi::PyErr_Clear();
            }
            let obj = Bound::from_borrowed_ptr(py, ptr);
            return Ok(CellInput::Str(obj.extract::<String>()?));
        }
        ensure_datetime_capi();
        if ffi::PyDateTime_Check(ptr) != 0 {
            let dp = DateParts {
                year: ffi::PyDateTime_GET_YEAR(ptr),
                month: ffi::PyDateTime_GET_MONTH(ptr) as u8,
                day: ffi::PyDateTime_GET_DAY(ptr) as u8,
                hour: ffi::PyDateTime_DATE_GET_HOUR(ptr) as u8,
                minute: ffi::PyDateTime_DATE_GET_MINUTE(ptr) as u8,
                second: ffi::PyDateTime_DATE_GET_SECOND(ptr) as u8,
                microsecond: ffi::PyDateTime_DATE_GET_MICROSECOND(ptr) as u32,
            };
            return Ok(CellInput::Date(dp));
        }
        if ffi::PyDate_Check(ptr) != 0 {
            let dp = DateParts {
                year: ffi::PyDateTime_GET_YEAR(ptr),
                month: ffi::PyDateTime_GET_MONTH(ptr) as u8,
                day: ffi::PyDateTime_GET_DAY(ptr) as u8,
                hour: 0,
                minute: 0,
                second: 0,
                microsecond: 0,
            };
            return Ok(CellInput::Date(dp));
        }
    }

    let obj = unsafe { Bound::from_borrowed_ptr(py, ptr) };
    // Check supaxlsx rich objects: Formula first (hot path in DAGs), then ErrorValue, StyledCell
    if obj.hasattr(pyo3::intern!(py, "__supaxlsx_formula__"))? {
        let formula = obj
            .getattr(pyo3::intern!(py, "formula"))?
            .extract::<String>()?;
        let val_obj = obj.getattr(pyo3::intern!(py, "value"))?;
        let inner = extract_cell_input(&val_obj)?;
        return Ok(CellInput::Formula {
            formula,
            val: Box::new(inner),
        });
    }
    if obj.hasattr(pyo3::intern!(py, "__supaxlsx_error__"))? {
        let code = obj
            .getattr(pyo3::intern!(py, "value"))?
            .extract::<String>()?;
        return Ok(CellInput::Error(code));
    }
    if obj.hasattr(pyo3::intern!(py, "__supaxlsx_cell__"))? {
        let val_obj = obj.getattr("value")?;
        let mut inner = extract_cell_input(&val_obj)?;
        if let Ok(f_obj) = obj.getattr("formula")
            && !f_obj.is_none()
        {
            let formula = f_obj.extract::<String>()?;
            inner = CellInput::Formula {
                formula,
                val: Box::new(inner),
            };
        }
        let style = if let Ok(s_obj) = obj.getattr("style")
            && !s_obj.is_none()
        {
            Some(Box::new(extract_style_spec(&s_obj)?))
        } else {
            None
        };
        let hyperlink = if let Ok(h_obj) = obj.getattr("hyperlink")
            && !h_obj.is_none()
        {
            Some(h_obj.extract::<String>()?)
        } else {
            None
        };
        return Ok(CellInput::Styled {
            val: Box::new(inner),
            style,
            hyperlink,
        });
    }

    Ok(CellInput::Str(obj.str()?.extract::<String>()?))
}

pub fn extract_cell_input(obj: &Bound<'_, PyAny>) -> PyResult<CellInput> {
    unsafe { extract_cell_ptr(obj.py(), obj.as_ptr()) }
}

pub(crate) fn extract_col_widths(obj: Option<&Bound<'_, PyAny>>) -> PyResult<Vec<ColWidthSpec>> {
    let Some(o) = obj else {
        return Ok(Vec::new());
    };
    if o.is_none() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for (idx, item) in o.try_iter()?.enumerate() {
        let item = item?;
        if let Ok(w) = item.extract::<f64>() {
            out.push(ColWidthSpec {
                min: (idx + 1) as u32,
                max: (idx + 1) as u32,
                width: w,
            });
        } else {
            let min = item.getattr("min")?.extract::<u32>()?;
            let max = item.getattr("max")?.extract::<u32>()?;
            let width = item.getattr("width")?.extract::<f64>()?;
            out.push(ColWidthSpec { min, max, width });
        }
    }
    Ok(out)
}

fn extract_freeze_pane(obj: Option<&Bound<'_, PyAny>>) -> PyResult<Option<(usize, usize)>> {
    let Some(o) = obj else {
        return Ok(None);
    };
    if o.is_none() {
        return Ok(None);
    }
    if let Ok((r, c)) = o.extract::<(usize, usize)>() {
        return Ok(Some((r, c)));
    }
    if let (Ok(r), Ok(c)) = (o.getattr("row"), o.getattr("col")) {
        return Ok(Some((r.extract()?, c.extract()?)));
    }
    if let Ok(d) = o.cast::<PyDict>() {
        let r = d
            .get_item("row")?
            .map(|v| v.extract::<usize>())
            .transpose()?
            .unwrap_or(0);
        let c = d
            .get_item("col")?
            .map(|v| v.extract::<usize>())
            .transpose()?
            .unwrap_or(0);
        return Ok(Some((r, c)));
    }
    if is_mapping_obj(o) {
        let r = mapping_get_item(o, o.py(), "row")?
            .map(|v| v.extract::<usize>())
            .transpose()?
            .unwrap_or(0);
        let c = mapping_get_item(o, o.py(), "col")?
            .map(|v| v.extract::<usize>())
            .transpose()?
            .unwrap_or(0);
        return Ok(Some((r, c)));
    }
    Err(pyo3::exceptions::PyTypeError::new_err(
        "freeze_pane must be (row, col) tuple or FreezePane",
    ))
}

#[inline]
pub(crate) fn is_mapping_obj(obj: &Bound<'_, PyAny>) -> bool {
    if obj.cast::<PyDict>().is_ok() {
        return true;
    }
    if obj.is_instance_of::<PyString>()
        || obj.is_instance_of::<PyBytes>()
        || obj.is_instance_of::<PyByteArray>()
        || obj.is_instance_of::<PyList>()
        || obj.is_instance_of::<PyTuple>()
    {
        return false;
    }
    obj.cast::<PyMapping>().is_ok()
        && obj.hasattr("items").unwrap_or(false)
        && obj.hasattr("keys").unwrap_or(false)
}

pub(crate) fn mapping_items<'py>(
    obj: &Bound<'py, PyAny>,
) -> PyResult<Vec<(Bound<'py, PyAny>, Bound<'py, PyAny>)>> {
    if let Ok(d) = obj.cast::<PyDict>() {
        return Ok(d.iter().collect());
    }
    let items_obj = obj.call_method0("items")?;
    let mut out = Vec::new();
    for pair in items_obj.try_iter()? {
        let p = pair?;
        let k = p.get_item(0)?;
        let v = p.get_item(1)?;
        out.push((k, v));
    }
    Ok(out)
}

pub(crate) fn mapping_get_item<'py>(
    obj: &Bound<'py, PyAny>,
    _py: Python<'py>,
    key: &str,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    if let Ok(d) = obj.cast::<PyDict>() {
        return d.get_item(key);
    }
    match obj.get_item(key) {
        Ok(v) => Ok(Some(v)),
        Err(err) if err.is_instance_of::<pyo3::exceptions::PyKeyError>(obj.py()) => Ok(None),
        Err(err) => Err(err),
    }
}

pub(crate) fn mapping_get_item_any<'py>(
    obj: &Bound<'py, PyAny>,
    key: &Bound<'py, PyAny>,
) -> PyResult<Option<Bound<'py, PyAny>>> {
    if let Ok(d) = obj.cast::<PyDict>() {
        return d.get_item(key);
    }
    match obj.get_item(key) {
        Ok(v) => Ok(Some(v)),
        Err(err) if err.is_instance_of::<pyo3::exceptions::PyKeyError>(obj.py()) => Ok(None),
        Err(err) => Err(err),
    }
}

#[allow(clippy::too_many_arguments)]
fn extract_sheet_data(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    name: String,
    header_opt: Option<&Bound<'_, PyAny>>,
    col_widths: Vec<ColWidthSpec>,
    freeze_pane: Option<(usize, usize)>,
    auto_filter_obj: Option<&Bound<'_, PyAny>>,
    merges: Vec<String>,
) -> PyResult<SheetInput> {
    let (auto_filter, auto_filter_all) = if let Some(af) = auto_filter_obj {
        if af.is_none() {
            (None, false)
        } else if let Ok(b) = af.extract::<bool>() {
            (None, b)
        } else {
            (Some(af.extract::<String>()?), false)
        }
    } else {
        (None, false)
    };

    let explicit_headers: Option<Vec<String>> = if let Some(h) = header_opt {
        if let Ok(b) = h.extract::<bool>() {
            if b { None } else { Some(Vec::new()) }
        } else {
            Some(h.extract::<Vec<String>>()?)
        }
    } else {
        None
    };
    let suppress_header = header_opt
        .and_then(|h| h.extract::<bool>().ok())
        .is_some_and(|b| !b);

    // Check if columnar mapping: dict[str, Sequence/array] or frozendict[str, Sequence/array]
    if is_mapping_obj(data) {
        let pairs = mapping_items(data)?;
        let mut keys = Vec::with_capacity(pairs.len());
        let mut cols: Vec<Vec<CellInput>> = Vec::with_capacity(pairs.len());
        let mut max_rows = 0usize;
        for (k, v) in pairs {
            keys.push(k.extract::<String>()?);
            let vp = v.as_ptr();
            let col_vals = unsafe {
                if ffi::PyList_CheckExact(vp) != 0 {
                    let n = ffi::PyList_GET_SIZE(vp) as usize;
                    let mut vec = Vec::with_capacity(n);
                    for i in 0..n {
                        vec.push(extract_cell_ptr(
                            py,
                            ffi::PyList_GET_ITEM(vp, i as ffi::Py_ssize_t),
                        )?);
                    }
                    vec
                } else if ffi::PyTuple_CheckExact(vp) != 0 {
                    let n = ffi::PyTuple_GET_SIZE(vp) as usize;
                    let mut vec = Vec::with_capacity(n);
                    for i in 0..n {
                        vec.push(extract_cell_ptr(
                            py,
                            ffi::PyTuple_GET_ITEM(vp, i as ffi::Py_ssize_t),
                        )?);
                    }
                    vec
                } else if let Ok(buf) = PyBuffer::<f64>::get(&v)
                    && buf.dimensions() == 1
                    && buf.is_c_contiguous()
                {
                    let n = buf.len_bytes() / std::mem::size_of::<f64>();
                    let raw = buf.buf_ptr().cast::<f64>();
                    let mut vec = Vec::with_capacity(n);
                    for i in 0..n {
                        vec.push(CellInput::Float(std::ptr::read_unaligned(raw.add(i))));
                    }
                    vec
                } else if let Ok(buf) = PyBuffer::<i64>::get(&v)
                    && buf.dimensions() == 1
                    && buf.is_c_contiguous()
                {
                    let n = buf.len_bytes() / std::mem::size_of::<i64>();
                    let raw = buf.buf_ptr().cast::<i64>();
                    let mut vec = Vec::with_capacity(n);
                    for i in 0..n {
                        vec.push(CellInput::Int(std::ptr::read_unaligned(raw.add(i))));
                    }
                    vec
                } else {
                    let mut vec = Vec::new();
                    for item in v.try_iter()? {
                        vec.push(extract_cell_input(&item?)?);
                    }
                    vec
                }
            };
            max_rows = max_rows.max(col_vals.len());
            cols.push(col_vals);
        }
        let mut rows = vec![vec![CellInput::Null; cols.len()]; max_rows];
        for (c_idx, col) in cols.into_iter().enumerate() {
            for (r_idx, val) in col.into_iter().enumerate() {
                rows[r_idx][c_idx] = val;
            }
        }
        let headers = if suppress_header {
            None
        } else if let Some(eh) = explicit_headers {
            Some(eh)
        } else {
            Some(keys)
        };
        return Ok(SheetInput {
            name,
            headers,
            rows,
            col_widths,
            freeze_pane,
            auto_filter,
            auto_filter_all,
            merges,
        });
    }

    // Sequence of rows (dicts or sequences), streamed without holding raw_items alongside converted rows
    let mut iter = data.try_iter()?;
    let Some(first_res) = iter.next() else {
        let headers = if suppress_header {
            None
        } else {
            explicit_headers.filter(|h| !h.is_empty())
        };
        return Ok(SheetInput {
            name,
            headers,
            rows: Vec::new(),
            col_widths,
            freeze_pane,
            auto_filter,
            auto_filter_all,
            merges,
        });
    };
    let first = first_res?;

    if is_mapping_obj(&first) {
        let mut keys: Vec<String> = Vec::new();
        let mut key_to_col: HashMap<String, usize> = HashMap::new();
        let mut key_objs: Vec<Bound<'_, PyAny>> = Vec::new();
        let has_explicit_keys = explicit_headers.as_ref().is_some_and(|eh| !eh.is_empty());
        if let Some(ref eh) = explicit_headers
            && !eh.is_empty()
        {
            keys = eh.clone();
            for (c_idx, k) in keys.iter().enumerate() {
                key_to_col.insert(k.clone(), c_idx);
                key_objs.push(pyo3::types::PyString::new(py, k).into_any());
            }
        }

        let mut rows: Vec<Vec<CellInput>> = Vec::new();
        for item_res in std::iter::once(Ok(first)).chain(iter) {
            let item = item_res?;
            if !is_mapping_obj(&item) {
                return Err(pyo3::exceptions::PyTypeError::new_err(
                    "Mixed mapping and non-mapping rows are not supported",
                ));
            }
            if has_explicit_keys {
                let mut row = Vec::with_capacity(key_objs.len());
                if let Ok(d) = item.cast::<PyDict>() {
                    for ko in &key_objs {
                        if let Some(v) = d.get_item(ko)? {
                            row.push(extract_cell_input(&v)?);
                        } else {
                            row.push(CellInput::Null);
                        }
                    }
                } else {
                    for ko in &key_objs {
                        if let Some(v) = mapping_get_item_any(&item, ko)? {
                            row.push(extract_cell_input(&v)?);
                        } else {
                            row.push(CellInput::Null);
                        }
                    }
                }
                rows.push(row);
            } else {
                let mut row = vec![CellInput::Null; keys.len()];
                for (k_obj, v_obj) in mapping_items(&item)? {
                    let ks = k_obj.extract::<String>()?;
                    let c_idx = if let Some(&idx) = key_to_col.get(&ks) {
                        idx
                    } else {
                        let idx = keys.len();
                        key_to_col.insert(ks.clone(), idx);
                        keys.push(ks);
                        row.push(CellInput::Null);
                        idx
                    };
                    row[c_idx] = extract_cell_input(&v_obj)?;
                }
                rows.push(row);
            }
        }
        if !has_explicit_keys {
            let max_len = keys.len();
            for row in &mut rows {
                if row.len() < max_len {
                    row.resize(max_len, CellInput::Null);
                }
            }
        }
        let headers = if suppress_header { None } else { Some(keys) };
        return Ok(SheetInput {
            name,
            headers,
            rows,
            col_widths,
            freeze_pane,
            auto_filter,
            auto_filter_all,
            merges,
        });
    }

    // Sequences (list/tuple) — fast exact list/tuple pointer loop when available
    let data_ptr = data.as_ptr();
    let rows = unsafe {
        if ffi::PyList_CheckExact(data_ptr) != 0 {
            let n = ffi::PyList_GET_SIZE(data_ptr) as usize;
            let mut rows = Vec::with_capacity(n);
            for r_i in 0..n {
                let r_ptr = ffi::PyList_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t);
                if ffi::PyList_CheckExact(r_ptr) != 0 {
                    let m = ffi::PyList_GET_SIZE(r_ptr) as usize;
                    let mut row = Vec::with_capacity(m);
                    for c_i in 0..m {
                        row.push(extract_cell_ptr(
                            py,
                            ffi::PyList_GET_ITEM(r_ptr, c_i as ffi::Py_ssize_t),
                        )?);
                    }
                    rows.push(row);
                } else if ffi::PyTuple_CheckExact(r_ptr) != 0 {
                    let m = ffi::PyTuple_GET_SIZE(r_ptr) as usize;
                    let mut row = Vec::with_capacity(m);
                    for c_i in 0..m {
                        row.push(extract_cell_ptr(
                            py,
                            ffi::PyTuple_GET_ITEM(r_ptr, c_i as ffi::Py_ssize_t),
                        )?);
                    }
                    rows.push(row);
                } else {
                    let r_bound = Bound::from_borrowed_ptr(py, r_ptr);
                    let mut row = Vec::new();
                    for cell in r_bound.try_iter()? {
                        row.push(extract_cell_input(&cell?)?);
                    }
                    rows.push(row);
                }
            }
            rows
        } else {
            let mut rows = Vec::new();
            for item_res in std::iter::once(Ok(first)).chain(iter) {
                let item = item_res?;
                let ip = item.as_ptr();
                if ffi::PyList_CheckExact(ip) != 0 {
                    let m = ffi::PyList_GET_SIZE(ip) as usize;
                    let mut row = Vec::with_capacity(m);
                    for c_i in 0..m {
                        row.push(extract_cell_ptr(
                            py,
                            ffi::PyList_GET_ITEM(ip, c_i as ffi::Py_ssize_t),
                        )?);
                    }
                    rows.push(row);
                } else if ffi::PyTuple_CheckExact(ip) != 0 {
                    let m = ffi::PyTuple_GET_SIZE(ip) as usize;
                    let mut row = Vec::with_capacity(m);
                    for c_i in 0..m {
                        row.push(extract_cell_ptr(
                            py,
                            ffi::PyTuple_GET_ITEM(ip, c_i as ffi::Py_ssize_t),
                        )?);
                    }
                    rows.push(row);
                } else {
                    let mut row = Vec::new();
                    for cell in item.try_iter()? {
                        row.push(extract_cell_input(&cell?)?);
                    }
                    rows.push(row);
                }
            }
            rows
        }
    };
    let headers = if suppress_header {
        None
    } else {
        explicit_headers.filter(|h| !h.is_empty())
    };
    Ok(SheetInput {
        name,
        headers,
        rows,
        col_widths,
        freeze_pane,
        auto_filter,
        auto_filter_all,
        merges,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn extract_workbook_sheets(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    sheet_name: &str,
    header: Option<&Bound<'_, PyAny>>,
    col_widths: Option<&Bound<'_, PyAny>>,
    freeze_pane: Option<&Bound<'_, PyAny>>,
    auto_filter: Option<&Bound<'_, PyAny>>,
    merges: Option<&Bound<'_, PyAny>>,
) -> PyResult<Vec<SheetInput>> {
    let default_cw = extract_col_widths(col_widths)?;
    let default_fp = extract_freeze_pane(freeze_pane)?;
    let default_merges: Vec<String> = match merges {
        Some(m) if !m.is_none() => m.extract()?,
        _ => Vec::new(),
    };

    // Check list of Sheet objects (`__supaxlsx_sheet__`) without double-buffering non-Sheet rows
    if !is_mapping_obj(data)
        && let Ok(mut seq) = data.try_iter()
    {
        let Some(first_res) = seq.next() else {
            return Ok(vec![extract_sheet_data(
                py,
                PyList::empty(py).as_any(),
                sheet_name.to_owned(),
                header,
                default_cw,
                default_fp,
                auto_filter,
                default_merges,
            )?]);
        };
        let first = first_res?;
        if first.hasattr("__supaxlsx_sheet__")? {
            let mut sheets = Vec::new();
            for (idx, item_res) in std::iter::once(Ok(first)).chain(seq).enumerate() {
                let item = item_res?;
                let s_name = item
                    .getattr("name")
                    .ok()
                    .and_then(|v| v.extract::<String>().ok())
                    .unwrap_or_else(|| format!("Sheet{}", idx + 1));
                let s_data = item.getattr("data")?;
                let s_hdr = item.getattr("header").ok().filter(|v| !v.is_none());
                let s_cw = extract_col_widths(item.getattr("col_widths").ok().as_ref())?;
                let s_fp = extract_freeze_pane(item.getattr("freeze_pane").ok().as_ref())?;
                let s_af = item.getattr("auto_filter").ok().filter(|v| !v.is_none());
                let s_merges: Vec<String> = match item.getattr("merges") {
                    Ok(m) if !m.is_none() => m.extract()?,
                    _ => Vec::new(),
                };
                sheets.push(extract_sheet_data(
                    py,
                    &s_data,
                    s_name,
                    s_hdr.as_ref().or(header),
                    s_cw,
                    s_fp,
                    s_af.as_ref(),
                    s_merges,
                )?);
            }
            return Ok(sheets);
        }
        // Re-chain first + remaining items in a single PyList or stream? Wait: if `data` is a generator,
        // `first` was consumed from it! Chaining via a small Python generator or passing chained items
        // is avoided if `data` wasn't a Sheet list: check `data.hasattr("__getitem__")` or chain via itertools.chain!
        // Actually, if `data` is a sequence (list/tuple), we don't need to re-wrap `data` at all!
        if data.cast::<PyList>().is_ok() || data.cast::<pyo3::types::PyTuple>().is_ok() {
            drop(first);
            drop(seq);
            return Ok(vec![extract_sheet_data(
                py,
                data,
                sheet_name.to_owned(),
                header,
                default_cw,
                default_fp,
                auto_filter,
                default_merges,
            )?]);
        }
        let itertools = py.import("itertools")?;
        let chained = itertools.call_method1("chain", ((first,), seq.into_any()))?;
        return Ok(vec![extract_sheet_data(
            py,
            &chained,
            sheet_name.to_owned(),
            header,
            default_cw,
            default_fp,
            auto_filter,
            default_merges,
        )?]);
    }

    Ok(vec![extract_sheet_data(
        py,
        data,
        sheet_name.to_owned(),
        header,
        default_cw,
        default_fp,
        auto_filter,
        default_merges,
    )?])
}

#[inline]
#[allow(clippy::too_many_arguments)]
unsafe fn encode_py_cell_direct(
    py: Python<'_>,
    out: &mut Vec<u8>,
    row_idx: usize,
    col_idx: usize,
    ptr: *mut ffi::PyObject,
    date1904: bool,
    styles: &mut StylesBuilder,
    sst: Option<&mut SharedStringsBuilder>,
    hyperlinks: &mut Vec<(String, String)>,
    fenc: &mut FloatEncoder,
) -> PyResult<()> {
    unsafe {
        if ffi::Py_IsNone(ptr) != 0 {
            return Ok(());
        }
        if ffi::PyBool_Check(ptr) != 0 {
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            if ptr == ffi::Py_True() {
                out.extend_from_slice(b"\" t=\"b\"><v>1</v></c>");
            } else {
                out.extend_from_slice(b"\" t=\"b\"><v>0</v></c>");
            }
            return Ok(());
        }
        if ffi::PyLong_Check(ptr) != 0 {
            let v = ffi::PyLong_AsLongLong(ptr);
            if v == -1 && !ffi::PyErr_Occurred().is_null() {
                ffi::PyErr_Clear();
                let fv = ffi::PyLong_AsDouble(ptr);
                out.extend_from_slice(b"<c r=\"");
                write_cell_ref_fast(out, row_idx, col_idx);
                if !fv.is_finite() {
                    out.extend_from_slice(if fv.is_nan() {
                        b"\" t=\"e\"><v>#NUM!</v></c>"
                    } else {
                        b"\" t=\"e\"><v>#DIV/0!</v></c>"
                    });
                } else {
                    out.extend_from_slice(b"\"><v>");
                    fenc.write(out, fv);
                    out.extend_from_slice(b"</v></c>");
                }
                return Ok(());
            }
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            out.extend_from_slice(b"\"><v>");
            let mut ib = itoa::Buffer::new();
            out.extend_from_slice(ib.format(v).as_bytes());
            out.extend_from_slice(b"</v></c>");
            return Ok(());
        }
        if ffi::PyFloat_Check(ptr) != 0 {
            let fv = ffi::PyFloat_AS_DOUBLE(ptr);
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            if !fv.is_finite() {
                out.extend_from_slice(if fv.is_nan() {
                    b"\" t=\"e\"><v>#NUM!</v></c>"
                } else {
                    b"\" t=\"e\"><v>#DIV/0!</v></c>"
                });
            } else {
                out.extend_from_slice(b"\"><v>");
                fenc.write(out, fv);
                out.extend_from_slice(b"</v></c>");
            }
            return Ok(());
        }
        if ffi::PyUnicode_Check(ptr) != 0 {
            let mut size: ffi::Py_ssize_t = 0;
            let raw = ffi::PyUnicode_AsUTF8AndSize(ptr, &mut size);
            if !raw.is_null() {
                let slice = std::slice::from_raw_parts(raw.cast::<u8>(), size as usize);
                if let Ok(s) = std::str::from_utf8(slice) {
                    write_str_cell_direct(out, row_idx, col_idx, s, sst);
                    return Ok(());
                }
            }
            if !ffi::PyErr_Occurred().is_null() {
                ffi::PyErr_Clear();
            }
            let obj = Bound::from_borrowed_ptr(py, ptr);
            let owned = obj.extract::<String>()?;
            write_str_cell_direct(out, row_idx, col_idx, &owned, sst);
            return Ok(());
        }
        ensure_datetime_capi();
        if ffi::PyDateTime_Check(ptr) != 0 {
            let dp = DateParts {
                year: ffi::PyDateTime_GET_YEAR(ptr),
                month: ffi::PyDateTime_GET_MONTH(ptr) as u8,
                day: ffi::PyDateTime_GET_DAY(ptr) as u8,
                hour: ffi::PyDateTime_DATE_GET_HOUR(ptr) as u8,
                minute: ffi::PyDateTime_DATE_GET_MINUTE(ptr) as u8,
                second: ffi::PyDateTime_DATE_GET_SECOND(ptr) as u8,
                microsecond: ffi::PyDateTime_DATE_GET_MICROSECOND(ptr) as u32,
            };
            let serial = date_parts_to_serial(dp, date1904);
            let mut ib = itoa::Buffer::new();
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            out.extend_from_slice(b"\" s=\"");
            out.extend_from_slice(ib.format(styles.date_xf_index).as_bytes());
            out.extend_from_slice(b"\"><v>");
            fenc.write(out, serial);
            out.extend_from_slice(b"</v></c>");
            return Ok(());
        }
        if ffi::PyDate_Check(ptr) != 0 {
            let dp = DateParts {
                year: ffi::PyDateTime_GET_YEAR(ptr),
                month: ffi::PyDateTime_GET_MONTH(ptr) as u8,
                day: ffi::PyDateTime_GET_DAY(ptr) as u8,
                hour: 0,
                minute: 0,
                second: 0,
                microsecond: 0,
            };
            let serial = date_parts_to_serial(dp, date1904);
            let mut ib = itoa::Buffer::new();
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            out.extend_from_slice(b"\" s=\"");
            out.extend_from_slice(ib.format(styles.date_xf_index).as_bytes());
            out.extend_from_slice(b"\"><v>");
            fenc.write(out, serial);
            out.extend_from_slice(b"</v></c>");
            return Ok(());
        }
    }
    let cell = unsafe { extract_cell_ptr(py, ptr)? };
    encode_cell_xml(
        out, row_idx, col_idx, &cell, date1904, styles, sst, hyperlinks,
    );
    Ok(())
}

#[inline]
fn write_str_cell_direct(
    out: &mut Vec<u8>,
    row_idx: usize,
    col_idx: usize,
    s: &str,
    sst: Option<&mut SharedStringsBuilder>,
) {
    out.extend_from_slice(b"<c r=\"");
    write_cell_ref_fast(out, row_idx, col_idx);
    if let Some(sb) = sst {
        let idx = sb.intern(s);
        let mut ib = itoa::Buffer::new();
        out.extend_from_slice(b"\" t=\"s\"><v>");
        out.extend_from_slice(ib.format(idx).as_bytes());
        out.extend_from_slice(b"</v></c>");
    } else {
        let needs_preserve = !s.is_empty()
            && (s.as_bytes()[0] <= 32 || s.as_bytes()[s.len() - 1] <= 32 || s.contains('\n'));
        if needs_preserve {
            out.extend_from_slice(b"\" t=\"inlineStr\"><is><t xml:space=\"preserve\">");
        } else {
            out.extend_from_slice(b"\" t=\"inlineStr\"><is><t>");
        }
        write_escaped_xml_fast(out, s, true);
        out.extend_from_slice(b"</t></is></c>");
    }
}

struct PigzJob {
    seq: usize,
    xml: Vec<u8>,
    is_final: bool,
}

struct PigzRes {
    seq: usize,
    res: Result<(Vec<u8>, CrcHasher, u64), XlsxError>,
    xml_buf: Vec<u8>,
}

const STREAM_XML_CHUNK_BYTES: usize = 512 * 1024;

struct PigzPool {
    job_tx: Option<mpsc::SyncSender<PigzJob>>,
    res_rx: mpsc::Receiver<PigzRes>,
    buf_pool: Vec<Vec<u8>>,
    reorder: BTreeMap<usize, (Vec<u8>, CrcHasher, u64)>,
    next_seq: usize,
    next_write_seq: usize,
    in_flight: usize,
    max_in_flight: usize,
    handles: Vec<JoinHandle<()>>,
}

impl PigzPool {
    fn new(level: u32, n_workers: usize) -> Self {
        let max_in_flight = n_workers;
        let (job_tx, job_rx) = mpsc::sync_channel::<PigzJob>(max_in_flight);
        let (res_tx, res_rx) = mpsc::sync_channel::<PigzRes>(max_in_flight + 2);
        let shared_rx = Arc::new(Mutex::new(job_rx));
        let mut handles = Vec::with_capacity(n_workers);
        for _ in 0..n_workers {
            let rx_c = Arc::clone(&shared_rx);
            let tx_c = res_tx.clone();
            handles.push(std::thread::spawn(move || {
                loop {
                    let job = {
                        let guard = rx_c.lock().unwrap_or_else(|e| e.into_inner());
                        guard.recv()
                    };
                    let Ok(job) = job else {
                        break;
                    };
                    let mut ch = CrcHasher::new();
                    ch.update(&job.xml);
                    let uncomp_len = job.xml.len() as u64;
                    let res = compress_raw_deflate_block(&job.xml, level, job.is_final)
                        .map(|comp| (comp, ch, uncomp_len));
                    if tx_c
                        .send(PigzRes {
                            seq: job.seq,
                            res,
                            xml_buf: job.xml,
                        })
                        .is_err()
                    {
                        break;
                    }
                }
            }));
        }
        drop(res_tx);
        Self {
            job_tx: Some(job_tx),
            res_rx,
            buf_pool: Vec::with_capacity(max_in_flight + 2),
            reorder: BTreeMap::new(),
            next_seq: 0,
            next_write_seq: 0,
            in_flight: 0,
            max_in_flight,
            handles,
        }
    }

    fn acquire_buf(&mut self) -> Vec<u8> {
        if let Some(mut b) = self.buf_pool.pop() {
            b.clear();
            b
        } else {
            Vec::with_capacity(STREAM_XML_CHUNK_BYTES + 64 * 1024)
        }
    }

    fn drain_ready<W: Write>(
        &mut self,
        zip: &mut ZipStreamWriter<W>,
        block_for_one: bool,
    ) -> Result<(), XlsxError> {
        let mut waited = false;
        loop {
            let msg = if block_for_one && !waited {
                waited = true;
                self.res_rx.recv().ok()
            } else {
                self.res_rx.try_recv().ok()
            };
            let Some(m) = msg else {
                break;
            };
            self.in_flight = self.in_flight.saturating_sub(1);
            if self.buf_pool.len() < self.max_in_flight + 2 {
                self.buf_pool.push(m.xml_buf);
            }
            let (comp, crc, ulen) = m.res?;
            self.reorder.insert(m.seq, (comp, crc, ulen));
            while let Some((c_data, c_crc, c_len)) = self.reorder.remove(&self.next_write_seq) {
                zip.write_precompressed_stream_chunk(&c_data, c_len, &c_crc)?;
                self.next_write_seq += 1;
            }
        }
        Ok(())
    }

    fn submit<W: Write + Send>(
        &mut self,
        py: Python<'_>,
        zip: &mut ZipStreamWriter<W>,
        xml: Vec<u8>,
        is_final: bool,
    ) -> Result<(), XlsxError> {
        while self.in_flight >= self.max_in_flight {
            py.detach(|| self.drain_ready(zip, true))?;
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        if let Some(ref tx) = self.job_tx {
            let job = PigzJob { seq, xml, is_final };
            py.detach(|| tx.send(job))
                .map_err(|_| XlsxError::Format("Compression worker channel closed".to_owned()))?;
            self.in_flight += 1;
        }
        self.drain_ready(zip, false)?;
        Ok(())
    }

    fn finish<W: Write + Send>(
        mut self,
        py: Python<'_>,
        zip: &mut ZipStreamWriter<W>,
    ) -> Result<(), XlsxError> {
        self.job_tx = None;
        py.detach(|| -> Result<(), XlsxError> {
            while self.in_flight > 0 {
                self.drain_ready(zip, true)?;
            }
            while let Some((c_data, c_crc, c_len)) = self.reorder.remove(&self.next_write_seq) {
                zip.write_precompressed_stream_chunk(&c_data, c_len, &c_crc)?;
                self.next_write_seq += 1;
            }
            for h in self.handles.drain(..) {
                let _ = h.join();
            }
            Ok(())
        })
    }
}

impl Drop for PigzPool {
    fn drop(&mut self) {
        self.job_tx = None;
        for h in self.handles.drain(..) {
            let _ = h.join();
        }
    }
}

struct SheetXmlSink<'a, W: Write + Send> {
    zip: &'a mut ZipStreamWriter<W>,
    pool: Option<PigzPool>,
    xml_buf: Vec<u8>,
    pending_buf: Option<Vec<u8>>,
}

impl<'a, W: Write + Send> SheetXmlSink<'a, W> {
    fn open(
        zip: &'a mut ZipStreamWriter<W>,
        entry_name: &str,
        compression_level: u32,
    ) -> Result<Self, XlsxError> {
        let n_workers = default_threads().min(6);
        let use_pigz = compression_level > 0 && n_workers > 1;
        let pool = if use_pigz {
            zip.begin_precompressed_stream_entry(entry_name)?;
            Some(PigzPool::new(compression_level, n_workers))
        } else {
            zip.begin_stream_entry(entry_name)?;
            None
        };
        Ok(Self {
            zip,
            pool,
            xml_buf: Vec::with_capacity(STREAM_XML_CHUNK_BYTES + 64 * 1024),
            pending_buf: None,
        })
    }

    #[inline]
    fn flush_if_full(&mut self, py: Python<'_>) -> Result<(), XlsxError> {
        if self.xml_buf.len() < STREAM_XML_CHUNK_BYTES {
            return Ok(());
        }
        if let Some(ref mut pool) = self.pool {
            let next_buf = pool.acquire_buf();
            let filled = std::mem::replace(&mut self.xml_buf, next_buf);
            if let Some(prev) = self.pending_buf.replace(filled) {
                pool.submit(py, self.zip, prev, false)?;
            }
        } else {
            py.detach(|| self.zip.write_stream_chunk(&self.xml_buf))?;
            self.xml_buf.clear();
        }
        Ok(())
    }

    fn finish(mut self, py: Python<'_>) -> Result<(), XlsxError> {
        if let Some(mut pool) = self.pool.take() {
            if let Some(prev) = self.pending_buf.take() {
                if self.xml_buf.is_empty() {
                    pool.submit(py, self.zip, prev, true)?;
                } else {
                    pool.submit(py, self.zip, prev, false)?;
                    let last = std::mem::take(&mut self.xml_buf);
                    pool.submit(py, self.zip, last, true)?;
                }
            } else {
                let last = std::mem::take(&mut self.xml_buf);
                pool.submit(py, self.zip, last, true)?;
            }
            pool.finish(py, self.zip)?;
            self.zip.end_stream_entry()?;
        } else {
            py.detach(|| -> Result<(), XlsxError> {
                if !self.xml_buf.is_empty() {
                    self.zip.write_stream_chunk(&self.xml_buf)?;
                    self.xml_buf.clear();
                }
                self.zip.end_stream_entry()
            })?;
        }
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
fn stream_encode_single_sheet<W: Write + Send>(
    py: Python<'_>,
    zip: &mut ZipStreamWriter<W>,
    sheet_idx: usize,
    data: &Bound<'_, PyAny>,
    header_opt: Option<&Bound<'_, PyAny>>,
    col_widths: &[ColWidthSpec],
    freeze_pane: Option<(usize, usize)>,
    auto_filter_obj: Option<&Bound<'_, PyAny>>,
    merges: &[String],
    compression_level: u32,
    date1904: bool,
    styles: &mut StylesBuilder,
    mut sst: Option<&mut SharedStringsBuilder>,
) -> PyResult<Vec<(String, String)>> {
    let (auto_filter, auto_filter_all) = if let Some(af) = auto_filter_obj {
        if af.is_none() {
            (None, false)
        } else if let Ok(b) = af.extract::<bool>() {
            (None, b)
        } else {
            (Some(af.extract::<String>()?), false)
        }
    } else {
        (None, false)
    };

    let explicit_headers: Option<Vec<String>> = if let Some(h) = header_opt {
        if let Ok(b) = h.extract::<bool>() {
            if b { None } else { Some(Vec::new()) }
        } else {
            Some(h.extract::<Vec<String>>()?)
        }
    } else {
        None
    };
    let suppress_header = header_opt
        .and_then(|h| h.extract::<bool>().ok())
        .is_some_and(|b| !b);

    let entry_name = format!("xl/worksheets/sheet{sheet_idx}.xml");
    let mut sink = SheetXmlSink::open(zip, &entry_name, compression_level).map_err(map_xlsx_err)?;
    sink.xml_buf.extend_from_slice(
        b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
          <worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" \
          xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">",
    );

    if let Some((fy, fx)) = freeze_pane
        && (fy > 0 || fx > 0)
    {
        sink.xml_buf
            .extend_from_slice(b"<sheetViews><sheetView workbookViewId=\"0\"><pane");
        if fx > 0 {
            sink.xml_buf
                .extend_from_slice(format!(" xSplit=\"{fx}\"").as_bytes());
        }
        if fy > 0 {
            sink.xml_buf
                .extend_from_slice(format!(" ySplit=\"{fy}\"").as_bytes());
        }
        sink.xml_buf.extend_from_slice(b" topLeftCell=\"");
        write_cell_ref_fast(&mut sink.xml_buf, fy, fx);
        let active = if fy > 0 && fx > 0 {
            "bottomRight"
        } else if fy > 0 {
            "bottomLeft"
        } else {
            "topRight"
        };
        sink.xml_buf.extend_from_slice(
            format!("\" activePane=\"{active}\" state=\"frozen\"/></sheetView></sheetViews>")
                .as_bytes(),
        );
    }

    if !col_widths.is_empty() {
        sink.xml_buf.extend_from_slice(b"<cols>");
        for cw in col_widths {
            sink.xml_buf.extend_from_slice(
                format!(
                    "<col min=\"{}\" max=\"{}\" width=\"{}\" customWidth=\"1\"/>",
                    cw.min, cw.max, cw.width
                )
                .as_bytes(),
            );
        }
        sink.xml_buf.extend_from_slice(b"</cols>");
    }

    sink.xml_buf.extend_from_slice(b"<sheetData>");

    let mut xml_row = 0usize;
    let mut max_cols = 0usize;
    let mut sheet_hls: Vec<(String, String)> = Vec::new();
    let mut ib = itoa::Buffer::new();
    let mut fenc = FloatEncoder::new();

    let emit_header_row = |sink: &mut SheetXmlSink<'_, W>,
                           hdrs: &[String],
                           xml_row: &mut usize,
                           max_cols: &mut usize,
                           sst: &mut Option<&mut SharedStringsBuilder>| {
        if hdrs.is_empty() {
            return;
        }
        if hdrs.len() > *max_cols {
            *max_cols = hdrs.len();
        }
        let mut ib_h = itoa::Buffer::new();
        sink.xml_buf.extend_from_slice(b"<row r=\"");
        sink.xml_buf
            .extend_from_slice(ib_h.format(*xml_row + 1).as_bytes());
        sink.xml_buf.extend_from_slice(b"\">");
        for (c, h) in hdrs.iter().enumerate() {
            write_str_cell_direct(&mut sink.xml_buf, *xml_row, c, h, sst.as_deref_mut());
        }
        sink.xml_buf.extend_from_slice(b"</row>");
        *xml_row += 1;
    };

    if is_mapping_obj(data) {
        enum ColSource<'py> {
            F64(PyBuffer<f64>, usize),
            I64(PyBuffer<i64>, usize),
            PySeq(Bound<'py, PyAny>, usize),
            Generic(Vec<Bound<'py, PyAny>>),
        }
        let pairs = mapping_items(data)?;
        let mut keys = Vec::with_capacity(pairs.len());
        let mut col_sources = Vec::with_capacity(pairs.len());
        let mut max_rows = 0usize;
        for (k, v) in pairs {
            keys.push(k.extract::<String>()?);
            let vp = v.as_ptr();
            let src = unsafe {
                if ffi::PyList_CheckExact(vp) != 0 {
                    let n = ffi::PyList_GET_SIZE(vp) as usize;
                    ColSource::PySeq(v, n)
                } else if ffi::PyTuple_CheckExact(vp) != 0 {
                    let n = ffi::PyTuple_GET_SIZE(vp) as usize;
                    ColSource::PySeq(v, n)
                } else if let Ok(buf) = PyBuffer::<f64>::get(&v)
                    && buf.dimensions() == 1
                    && buf.is_c_contiguous()
                {
                    let n = buf.len_bytes() / std::mem::size_of::<f64>();
                    ColSource::F64(buf, n)
                } else if let Ok(buf) = PyBuffer::<i64>::get(&v)
                    && buf.dimensions() == 1
                    && buf.is_c_contiguous()
                {
                    let n = buf.len_bytes() / std::mem::size_of::<i64>();
                    ColSource::I64(buf, n)
                } else {
                    let mut vec = Vec::new();
                    for item in v.try_iter()? {
                        vec.push(item?);
                    }
                    ColSource::Generic(vec)
                }
            };
            let len = match &src {
                ColSource::F64(_, n) | ColSource::I64(_, n) | ColSource::PySeq(_, n) => *n,
                ColSource::Generic(v) => v.len(),
            };
            max_rows = max_rows.max(len);
            col_sources.push(src);
        }
        if !suppress_header {
            let hdrs = explicit_headers.as_deref().unwrap_or(&keys);
            emit_header_row(&mut sink, hdrs, &mut xml_row, &mut max_cols, &mut sst);
        }
        if col_sources.len() > max_cols {
            max_cols = col_sources.len();
        }
        for r in 0..max_rows {
            sink.xml_buf.extend_from_slice(b"<row r=\"");
            sink.xml_buf
                .extend_from_slice(ib.format(xml_row + 1).as_bytes());
            sink.xml_buf.extend_from_slice(b"\">");
            for (c, src) in col_sources.iter().enumerate() {
                match src {
                    ColSource::F64(buf, n) => {
                        if r < *n {
                            let fv = unsafe {
                                std::ptr::read_unaligned(buf.buf_ptr().cast::<f64>().add(r))
                            };
                            sink.xml_buf.extend_from_slice(b"<c r=\"");
                            write_cell_ref_fast(&mut sink.xml_buf, xml_row, c);
                            if !fv.is_finite() {
                                sink.xml_buf.extend_from_slice(if fv.is_nan() {
                                    b"\" t=\"e\"><v>#NUM!</v></c>"
                                } else {
                                    b"\" t=\"e\"><v>#DIV/0!</v></c>"
                                });
                            } else {
                                sink.xml_buf.extend_from_slice(b"\"><v>");
                                fenc.write(&mut sink.xml_buf, fv);
                                sink.xml_buf.extend_from_slice(b"</v></c>");
                            }
                        }
                    }
                    ColSource::I64(buf, n) => {
                        if r < *n {
                            let iv = unsafe {
                                std::ptr::read_unaligned(buf.buf_ptr().cast::<i64>().add(r))
                            };
                            sink.xml_buf.extend_from_slice(b"<c r=\"");
                            write_cell_ref_fast(&mut sink.xml_buf, xml_row, c);
                            sink.xml_buf.extend_from_slice(b"\"><v>");
                            sink.xml_buf.extend_from_slice(ib.format(iv).as_bytes());
                            sink.xml_buf.extend_from_slice(b"</v></c>");
                        }
                    }
                    ColSource::PySeq(seq, n) => {
                        if r < *n {
                            let sp = seq.as_ptr();
                            let item_ptr = unsafe {
                                if ffi::PyList_CheckExact(sp) != 0 {
                                    ffi::PyList_GET_ITEM(sp, r as ffi::Py_ssize_t)
                                } else {
                                    ffi::PyTuple_GET_ITEM(sp, r as ffi::Py_ssize_t)
                                }
                            };
                            unsafe {
                                encode_py_cell_direct(
                                    py,
                                    &mut sink.xml_buf,
                                    xml_row,
                                    c,
                                    item_ptr,
                                    date1904,
                                    styles,
                                    sst.as_deref_mut(),
                                    &mut sheet_hls,
                                    &mut fenc,
                                )?;
                            }
                        }
                    }
                    ColSource::Generic(vec) => {
                        if r < vec.len() {
                            unsafe {
                                encode_py_cell_direct(
                                    py,
                                    &mut sink.xml_buf,
                                    xml_row,
                                    c,
                                    vec[r].as_ptr(),
                                    date1904,
                                    styles,
                                    sst.as_deref_mut(),
                                    &mut sheet_hls,
                                    &mut fenc,
                                )?;
                            }
                        }
                    }
                }
            }
            sink.xml_buf.extend_from_slice(b"</row>");
            xml_row += 1;
            sink.flush_if_full(py).map_err(map_xlsx_err)?;
        }
    } else {
        let data_ptr = data.as_ptr();
        let is_list = unsafe { ffi::PyList_CheckExact(data_ptr) != 0 };
        let is_tuple = unsafe { ffi::PyTuple_CheckExact(data_ptr) != 0 };
        if is_list || is_tuple {
            let n = unsafe {
                if is_list {
                    ffi::PyList_GET_SIZE(data_ptr) as usize
                } else {
                    ffi::PyTuple_GET_SIZE(data_ptr) as usize
                }
            };
            if n == 0 {
                if !suppress_header
                    && let Some(ref eh) = explicit_headers
                    && !eh.is_empty()
                {
                    emit_header_row(&mut sink, eh, &mut xml_row, &mut max_cols, &mut sst);
                }
            } else {
                let first_ptr = unsafe {
                    if is_list {
                        ffi::PyList_GET_ITEM(data_ptr, 0)
                    } else {
                        ffi::PyTuple_GET_ITEM(data_ptr, 0)
                    }
                };
                let first_bound = unsafe { Bound::from_borrowed_ptr(py, first_ptr) };
                if is_mapping_obj(&first_bound) {
                    let keys: Vec<String> = if let Some(ref eh) = explicit_headers
                        && !eh.is_empty()
                    {
                        eh.clone()
                    } else {
                        let mut ks: Vec<String> = Vec::new();
                        let mut seen: HashSet<String> = HashSet::new();
                        // Fast key-only scan over all rows (preserves union of keys for heterogeneous dicts)
                        for r_i in 0..n {
                            let r_ptr = unsafe {
                                if is_list {
                                    ffi::PyList_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t)
                                } else {
                                    ffi::PyTuple_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t)
                                }
                            };
                            let r_bound = unsafe { Bound::from_borrowed_ptr(py, r_ptr) };
                            if !is_mapping_obj(&r_bound) {
                                return Err(pyo3::exceptions::PyTypeError::new_err(
                                    "Mixed mapping and non-mapping rows are not supported",
                                ));
                            }
                            if let Ok(d) = r_bound.cast::<PyDict>() {
                                let mut ppos: ffi::Py_ssize_t = 0;
                                let mut kptr: *mut ffi::PyObject = std::ptr::null_mut();
                                let mut vptr: *mut ffi::PyObject = std::ptr::null_mut();
                                while unsafe {
                                    ffi::PyDict_Next(d.as_ptr(), &mut ppos, &mut kptr, &mut vptr)
                                        != 0
                                } {
                                    let kb = unsafe { Bound::from_borrowed_ptr(py, kptr) };
                                    let kstr = kb.extract::<String>()?;
                                    if seen.insert(kstr.clone()) {
                                        ks.push(kstr);
                                    }
                                }
                            } else {
                                for (k_obj, _) in mapping_items(&r_bound)? {
                                    let kstr = k_obj.extract::<String>()?;
                                    if seen.insert(kstr.clone()) {
                                        ks.push(kstr);
                                    }
                                }
                            }
                        }
                        ks
                    };

                    let py_keys = PyHeaderKeys::build(py, &keys)?;
                    if !suppress_header {
                        emit_header_row(&mut sink, &keys, &mut xml_row, &mut max_cols, &mut sst);
                    }
                    if keys.len() > max_cols {
                        max_cols = keys.len();
                    }
                    for r_i in 0..n {
                        let r_ptr = unsafe {
                            if is_list {
                                ffi::PyList_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t)
                            } else {
                                ffi::PyTuple_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t)
                            }
                        };
                        let is_exact_dict = unsafe { ffi::PyDict_CheckExact(r_ptr) != 0 };
                        if !is_exact_dict {
                            let r_bound = unsafe { Bound::from_borrowed_ptr(py, r_ptr) };
                            if !is_mapping_obj(&r_bound) {
                                return Err(pyo3::exceptions::PyTypeError::new_err(
                                    "Mixed mapping and non-mapping rows are not supported",
                                ));
                            }
                        }
                        sink.xml_buf.extend_from_slice(b"<row r=\"");
                        sink.xml_buf
                            .extend_from_slice(ib.format(xml_row + 1).as_bytes());
                        sink.xml_buf.extend_from_slice(b"\">");
                        if is_exact_dict {
                            for (c, &(k_ptr, k_hash)) in py_keys.keys.iter().enumerate() {
                                #[cfg(not(windows))]
                                let v_ptr =
                                    unsafe { _PyDict_GetItem_KnownHash(r_ptr, k_ptr, k_hash) };
                                #[cfg(windows)]
                                let v_ptr = {
                                    let _ = k_hash;
                                    unsafe { ffi::PyDict_GetItemWithError(r_ptr, k_ptr) }
                                };
                                if !v_ptr.is_null() {
                                    unsafe {
                                        encode_py_cell_direct(
                                            py,
                                            &mut sink.xml_buf,
                                            xml_row,
                                            c,
                                            v_ptr,
                                            date1904,
                                            styles,
                                            sst.as_deref_mut(),
                                            &mut sheet_hls,
                                            &mut fenc,
                                        )?;
                                    }
                                } else if unsafe { !ffi::PyErr_Occurred().is_null() } {
                                    return Err(PyErr::fetch(py));
                                }
                            }
                        } else {
                            for (c, &(k_ptr, _)) in py_keys.keys.iter().enumerate() {
                                let v_ptr = unsafe { ffi::PyObject_GetItem(r_ptr, k_ptr) };
                                if !v_ptr.is_null() {
                                    let res = unsafe {
                                        encode_py_cell_direct(
                                            py,
                                            &mut sink.xml_buf,
                                            xml_row,
                                            c,
                                            v_ptr,
                                            date1904,
                                            styles,
                                            sst.as_deref_mut(),
                                            &mut sheet_hls,
                                            &mut fenc,
                                        )
                                    };
                                    unsafe { ffi::Py_DECREF(v_ptr) };
                                    res?;
                                } else if unsafe {
                                    ffi::PyErr_ExceptionMatches(ffi::PyExc_KeyError) != 0
                                } {
                                    unsafe { ffi::PyErr_Clear() };
                                } else {
                                    return Err(PyErr::fetch(py));
                                }
                            }
                        }
                        sink.xml_buf.extend_from_slice(b"</row>");
                        xml_row += 1;
                        sink.flush_if_full(py).map_err(map_xlsx_err)?;
                    }
                } else {
                    if !suppress_header
                        && let Some(ref eh) = explicit_headers
                        && !eh.is_empty()
                    {
                        emit_header_row(&mut sink, eh, &mut xml_row, &mut max_cols, &mut sst);
                    }
                    for r_i in 0..n {
                        let r_ptr = unsafe {
                            if is_list {
                                ffi::PyList_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t)
                            } else {
                                ffi::PyTuple_GET_ITEM(data_ptr, r_i as ffi::Py_ssize_t)
                            }
                        };
                        sink.xml_buf.extend_from_slice(b"<row r=\"");
                        sink.xml_buf
                            .extend_from_slice(ib.format(xml_row + 1).as_bytes());
                        sink.xml_buf.extend_from_slice(b"\">");
                        unsafe {
                            if ffi::PyList_CheckExact(r_ptr) != 0 {
                                let m = ffi::PyList_GET_SIZE(r_ptr) as usize;
                                if m > max_cols {
                                    max_cols = m;
                                }
                                for c in 0..m {
                                    encode_py_cell_direct(
                                        py,
                                        &mut sink.xml_buf,
                                        xml_row,
                                        c,
                                        ffi::PyList_GET_ITEM(r_ptr, c as ffi::Py_ssize_t),
                                        date1904,
                                        styles,
                                        sst.as_deref_mut(),
                                        &mut sheet_hls,
                                        &mut fenc,
                                    )?;
                                }
                            } else if ffi::PyTuple_CheckExact(r_ptr) != 0 {
                                let m = ffi::PyTuple_GET_SIZE(r_ptr) as usize;
                                if m > max_cols {
                                    max_cols = m;
                                }
                                for c in 0..m {
                                    encode_py_cell_direct(
                                        py,
                                        &mut sink.xml_buf,
                                        xml_row,
                                        c,
                                        ffi::PyTuple_GET_ITEM(r_ptr, c as ffi::Py_ssize_t),
                                        date1904,
                                        styles,
                                        sst.as_deref_mut(),
                                        &mut sheet_hls,
                                        &mut fenc,
                                    )?;
                                }
                            } else {
                                let r_bound = Bound::from_borrowed_ptr(py, r_ptr);
                                let mut c = 0usize;
                                for cell in r_bound.try_iter()? {
                                    let cell = cell?;
                                    encode_py_cell_direct(
                                        py,
                                        &mut sink.xml_buf,
                                        xml_row,
                                        c,
                                        cell.as_ptr(),
                                        date1904,
                                        styles,
                                        sst.as_deref_mut(),
                                        &mut sheet_hls,
                                        &mut fenc,
                                    )?;
                                    c += 1;
                                }
                                if c > max_cols {
                                    max_cols = c;
                                }
                            }
                        }
                        sink.xml_buf.extend_from_slice(b"</row>");
                        xml_row += 1;
                        sink.flush_if_full(py).map_err(map_xlsx_err)?;
                    }
                }
            }
        } else {
            // Generic iterable / generator
            let mut iter = data.try_iter()?;
            if let Some(first_res) = iter.next() {
                let first = first_res?;
                if is_mapping_obj(&first) {
                    let keys: Vec<String> = if let Some(ref eh) = explicit_headers
                        && !eh.is_empty()
                    {
                        eh.clone()
                    } else {
                        let mut ks = Vec::new();
                        for (k_obj, _) in mapping_items(&first)? {
                            ks.push(k_obj.extract::<String>()?);
                        }
                        ks
                    };
                    let py_keys = PyHeaderKeys::build(py, &keys)?;
                    if !suppress_header {
                        emit_header_row(&mut sink, &keys, &mut xml_row, &mut max_cols, &mut sst);
                    }
                    if keys.len() > max_cols {
                        max_cols = keys.len();
                    }
                    for item_res in std::iter::once(Ok(first)).chain(iter) {
                        let item = item_res?;
                        if !is_mapping_obj(&item) {
                            return Err(pyo3::exceptions::PyTypeError::new_err(
                                "Mixed mapping and non-mapping rows are not supported",
                            ));
                        }
                        sink.xml_buf.extend_from_slice(b"<row r=\"");
                        sink.xml_buf
                            .extend_from_slice(ib.format(xml_row + 1).as_bytes());
                        sink.xml_buf.extend_from_slice(b"\">");
                        let r_ptr = item.as_ptr();
                        for (c, &(k_ptr, _)) in py_keys.keys.iter().enumerate() {
                            let v_ptr = unsafe { ffi::PyObject_GetItem(r_ptr, k_ptr) };
                            if !v_ptr.is_null() {
                                let res = unsafe {
                                    encode_py_cell_direct(
                                        py,
                                        &mut sink.xml_buf,
                                        xml_row,
                                        c,
                                        v_ptr,
                                        date1904,
                                        styles,
                                        sst.as_deref_mut(),
                                        &mut sheet_hls,
                                        &mut fenc,
                                    )
                                };
                                unsafe { ffi::Py_DECREF(v_ptr) };
                                res?;
                            } else if unsafe {
                                ffi::PyErr_ExceptionMatches(ffi::PyExc_KeyError) != 0
                            } {
                                unsafe { ffi::PyErr_Clear() };
                            } else {
                                return Err(PyErr::fetch(py));
                            }
                        }
                        sink.xml_buf.extend_from_slice(b"</row>");
                        xml_row += 1;
                        sink.flush_if_full(py).map_err(map_xlsx_err)?;
                    }
                } else {
                    if !suppress_header
                        && let Some(ref eh) = explicit_headers
                        && !eh.is_empty()
                    {
                        emit_header_row(&mut sink, eh, &mut xml_row, &mut max_cols, &mut sst);
                    }
                    for item_res in std::iter::once(Ok(first)).chain(iter) {
                        let item = item_res?;
                        sink.xml_buf.extend_from_slice(b"<row r=\"");
                        sink.xml_buf
                            .extend_from_slice(ib.format(xml_row + 1).as_bytes());
                        sink.xml_buf.extend_from_slice(b"\">");
                        let mut c = 0usize;
                        for cell in item.try_iter()? {
                            let cell = cell?;
                            unsafe {
                                encode_py_cell_direct(
                                    py,
                                    &mut sink.xml_buf,
                                    xml_row,
                                    c,
                                    cell.as_ptr(),
                                    date1904,
                                    styles,
                                    sst.as_deref_mut(),
                                    &mut sheet_hls,
                                    &mut fenc,
                                )?;
                            }
                            c += 1;
                        }
                        if c > max_cols {
                            max_cols = c;
                        }
                        sink.xml_buf.extend_from_slice(b"</row>");
                        xml_row += 1;
                        sink.flush_if_full(py).map_err(map_xlsx_err)?;
                    }
                }
            } else if !suppress_header
                && let Some(ref eh) = explicit_headers
                && !eh.is_empty()
            {
                emit_header_row(&mut sink, eh, &mut xml_row, &mut max_cols, &mut sst);
            }
        }
    }

    // Write worksheet tail
    sink.xml_buf.extend_from_slice(b"</sheetData>");
    if let Some(ref af) = auto_filter {
        sink.xml_buf.extend_from_slice(b"<autoFilter ref=\"");
        write_escaped_xml_fast(&mut sink.xml_buf, af, false);
        sink.xml_buf.extend_from_slice(b"\"/>");
    } else if auto_filter_all {
        sink.xml_buf.extend_from_slice(b"<autoFilter ref=\"A1:");
        write_col_letters_fast(&mut sink.xml_buf, max_cols.saturating_sub(1));
        sink.xml_buf
            .extend_from_slice(ib.format(xml_row.max(1)).as_bytes());
        sink.xml_buf.extend_from_slice(b"\"/>");
    }
    if !merges.is_empty() {
        sink.xml_buf
            .extend_from_slice(format!("<mergeCells count=\"{}\">", merges.len()).as_bytes());
        for m in merges {
            sink.xml_buf.extend_from_slice(b"<mergeCell ref=\"");
            write_escaped_xml_fast(&mut sink.xml_buf, m, false);
            sink.xml_buf.extend_from_slice(b"\"/>");
        }
        sink.xml_buf.extend_from_slice(b"</mergeCells>");
    }
    if !sheet_hls.is_empty() {
        sink.xml_buf.extend_from_slice(b"<hyperlinks>");
        for (hl_idx, (cell_ref, _)) in sheet_hls.iter().enumerate() {
            sink.xml_buf.extend_from_slice(
                format!("<hyperlink ref=\"{cell_ref}\" r:id=\"rId{}\"/>", hl_idx + 1).as_bytes(),
            );
        }
        sink.xml_buf.extend_from_slice(b"</hyperlinks>");
    }
    sink.xml_buf.extend_from_slice(b"</worksheet>");
    sink.finish(py).map_err(map_xlsx_err)?;
    Ok(sheet_hls)
}

#[allow(clippy::too_many_arguments)]
fn stream_encode_workbook_py<W: Write + Send>(
    py: Python<'_>,
    writer: W,
    data: &Bound<'_, PyAny>,
    sheet_name: &str,
    header: Option<&Bound<'_, PyAny>>,
    use_sst: bool,
    compression_level: u32,
    date1904: bool,
    force_zip64: bool,
    col_widths: Option<&Bound<'_, PyAny>>,
    freeze_pane: Option<&Bound<'_, PyAny>>,
    auto_filter: Option<&Bound<'_, PyAny>>,
    merges: Option<&Bound<'_, PyAny>>,
) -> PyResult<W> {
    let default_cw = extract_col_widths(col_widths)?;
    let default_fp = extract_freeze_pane(freeze_pane)?;
    let default_merges: Vec<String> = match merges {
        Some(m) if !m.is_none() => m.extract()?,
        _ => Vec::new(),
    };

    let mut styles = StylesBuilder::new();
    let mut sst = if use_sst {
        Some(SharedStringsBuilder::new())
    } else {
        None
    };
    let mut zip = ZipStreamWriter::new(writer, compression_level, force_zip64);
    let mut sheet_names: Vec<String> = Vec::new();
    let mut seen_lower: HashSet<String> = HashSet::new();
    let mut all_hyperlinks: Vec<Vec<(String, String)>> = Vec::new();

    // Detect list/iterable of Sheet objects (`__supaxlsx_sheet__`) without double-buffering rows
    let mut handled_sheets = false;
    if !is_mapping_obj(data)
        && let Ok(mut seq) = data.try_iter()
    {
        if let Some(first_res) = seq.next() {
            let first = first_res?;
            if first.hasattr("__supaxlsx_sheet__")? {
                handled_sheets = true;
                let mut sheet_items = Vec::new();
                for item_res in std::iter::once(Ok(first)).chain(seq) {
                    sheet_items.push(item_res?);
                }
                for (idx, item) in sheet_items.iter().enumerate() {
                    let s_name = item
                        .getattr("name")
                        .ok()
                        .and_then(|v| v.extract::<String>().ok())
                        .unwrap_or_else(|| format!("Sheet{}", idx + 1));
                    validate_sheet_name(&s_name, &mut seen_lower).map_err(map_xlsx_err)?;
                    sheet_names.push(s_name);
                }
                for (idx, item) in sheet_items.iter().enumerate() {
                    let s_data = item.getattr("data")?;
                    let s_hdr = item.getattr("header").ok().filter(|v| !v.is_none());
                    let s_cw = extract_col_widths(item.getattr("col_widths").ok().as_ref())?;
                    let s_fp = extract_freeze_pane(item.getattr("freeze_pane").ok().as_ref())?;
                    let s_af = item.getattr("auto_filter").ok().filter(|v| !v.is_none());
                    let s_merges: Vec<String> = match item.getattr("merges") {
                        Ok(m) if !m.is_none() => m.extract()?,
                        _ => Vec::new(),
                    };
                    let hls = stream_encode_single_sheet(
                        py,
                        &mut zip,
                        idx + 1,
                        &s_data,
                        s_hdr.as_ref().or(header),
                        &s_cw,
                        s_fp,
                        s_af.as_ref(),
                        &s_merges,
                        compression_level,
                        date1904,
                        &mut styles,
                        sst.as_mut(),
                    )?;
                    all_hyperlinks.push(hls);
                }
            } else if data.cast::<PyList>().is_err() && data.cast::<PyTuple>().is_err() {
                handled_sheets = true;
                validate_sheet_name(sheet_name, &mut seen_lower).map_err(map_xlsx_err)?;
                sheet_names.push(sheet_name.to_owned());
                let itertools = py.import("itertools")?;
                let chained = itertools.call_method1("chain", ((first,), seq.into_any()))?;
                let hls = stream_encode_single_sheet(
                    py,
                    &mut zip,
                    1,
                    &chained,
                    header,
                    &default_cw,
                    default_fp,
                    auto_filter,
                    &default_merges,
                    compression_level,
                    date1904,
                    &mut styles,
                    sst.as_mut(),
                )?;
                all_hyperlinks.push(hls);
            }
        } else {
            handled_sheets = true;
            validate_sheet_name(sheet_name, &mut seen_lower).map_err(map_xlsx_err)?;
            sheet_names.push(sheet_name.to_owned());
            let hls = stream_encode_single_sheet(
                py,
                &mut zip,
                1,
                PyList::empty(py).as_any(),
                header,
                &default_cw,
                default_fp,
                auto_filter,
                &default_merges,
                compression_level,
                date1904,
                &mut styles,
                sst.as_mut(),
            )?;
            all_hyperlinks.push(hls);
        }
    }

    if !handled_sheets {
        validate_sheet_name(sheet_name, &mut seen_lower).map_err(map_xlsx_err)?;
        sheet_names.push(sheet_name.to_owned());
        let hls = stream_encode_single_sheet(
            py,
            &mut zip,
            1,
            data,
            header,
            &default_cw,
            default_fp,
            auto_filter,
            &default_merges,
            compression_level,
            date1904,
            &mut styles,
            sst.as_mut(),
        )?;
        all_hyperlinks.push(hls);
    }

    let out = py
        .detach(|| -> Result<W, XlsxError> {
            let has_sst = sst.as_ref().is_some_and(|s| s.unique_count() > 0);
            let meta = build_package_meta_files(&sheet_names, has_sst, date1904, &all_hyperlinks);
            for (p, mdata) in meta {
                zip.write_entry(&p, &mdata)?;
            }
            zip.write_entry("xl/styles.xml", &styles.build_xml())?;
            if has_sst && let Some(ref sb) = sst {
                zip.write_entry("xl/sharedStrings.xml", &sb.build_xml())?;
            }
            zip.finish()
        })
        .map_err(map_xlsx_err)?;
    Ok(out)
}

#[pyfunction]
#[pyo3(signature = (
    data,
    sheet_name = "Sheet1",
    header = None,
    strings = "shared",
    compression_level = 1,
    date1904 = false,
    force_zip64 = false,
    col_widths = None,
    freeze_pane = None,
    auto_filter = None,
    merges = None,
    evaluate = false
))]
#[allow(clippy::too_many_arguments)]
pub fn dumps_py(
    py: Python<'_>,
    data: &Bound<'_, PyAny>,
    sheet_name: &str,
    header: Option<&Bound<'_, PyAny>>,
    strings: &str,
    compression_level: u32,
    date1904: bool,
    force_zip64: bool,
    col_widths: Option<&Bound<'_, PyAny>>,
    freeze_pane: Option<&Bound<'_, PyAny>>,
    auto_filter: Option<&Bound<'_, PyAny>>,
    merges: Option<&Bound<'_, PyAny>>,
    evaluate: bool,
) -> PyResult<Vec<u8>> {
    let use_sst = strings != "inline";
    if !evaluate {
        return stream_encode_workbook_py(
            py,
            Vec::with_capacity(8192),
            data,
            sheet_name,
            header,
            use_sst,
            compression_level,
            date1904,
            force_zip64,
            col_widths,
            freeze_pane,
            auto_filter,
            merges,
        );
    }
    let mut sheets = extract_workbook_sheets(
        py,
        data,
        sheet_name,
        header,
        col_widths,
        freeze_pane,
        auto_filter,
        merges,
    )?;
    let out = py
        .detach(|| {
            let inputs = crate::py_formula::sheet_inputs_to_data_inputs(&sheets, date1904);
            let eng = crate::core::formula::FormulaEngineCore::from_sheets(inputs, date1904, &[]);
            crate::py_formula::apply_evaluated_cache_to_sheets(&mut sheets, &eng);
            write_workbook(
                Vec::with_capacity(8192),
                &sheets,
                use_sst,
                compression_level,
                date1904,
                force_zip64,
            )
        })
        .map_err(map_xlsx_err)?;
    Ok(out)
}

#[pyfunction]
#[pyo3(signature = (
    path,
    data,
    sheet_name = "Sheet1",
    header = None,
    strings = "shared",
    compression_level = 1,
    date1904 = false,
    force_zip64 = false,
    col_widths = None,
    freeze_pane = None,
    auto_filter = None,
    merges = None,
    evaluate = false
))]
#[allow(clippy::too_many_arguments)]
pub fn dump_path_py(
    py: Python<'_>,
    path: &str,
    data: &Bound<'_, PyAny>,
    sheet_name: &str,
    header: Option<&Bound<'_, PyAny>>,
    strings: &str,
    compression_level: u32,
    date1904: bool,
    force_zip64: bool,
    col_widths: Option<&Bound<'_, PyAny>>,
    freeze_pane: Option<&Bound<'_, PyAny>>,
    auto_filter: Option<&Bound<'_, PyAny>>,
    merges: Option<&Bound<'_, PyAny>>,
    evaluate: bool,
) -> PyResult<()> {
    let use_sst = strings != "inline";
    if !evaluate {
        let f = File::create(path)?;
        let bw = BufWriter::with_capacity(256 * 1024, f);
        stream_encode_workbook_py(
            py,
            bw,
            data,
            sheet_name,
            header,
            use_sst,
            compression_level,
            date1904,
            force_zip64,
            col_widths,
            freeze_pane,
            auto_filter,
            merges,
        )?;
        return Ok(());
    }
    let mut sheets = extract_workbook_sheets(
        py,
        data,
        sheet_name,
        header,
        col_widths,
        freeze_pane,
        auto_filter,
        merges,
    )?;
    py.detach(|| -> Result<(), crate::core::XlsxError> {
        let inputs = crate::py_formula::sheet_inputs_to_data_inputs(&sheets, date1904);
        let eng = crate::core::formula::FormulaEngineCore::from_sheets(inputs, date1904, &[]);
        crate::py_formula::apply_evaluated_cache_to_sheets(&mut sheets, &eng);
        let f = File::create(path)?;
        let bw = BufWriter::with_capacity(256 * 1024, f);
        write_workbook(
            bw,
            &sheets,
            use_sst,
            compression_level,
            date1904,
            force_zip64,
        )?;
        Ok(())
    })
    .map_err(map_xlsx_err)?;
    Ok(())
}
