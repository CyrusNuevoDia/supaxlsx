use std::ffi::{c_char, c_int};
use std::ptr;

use pyo3::create_exception;
use pyo3::ffi;
use pyo3::prelude::*;

use crate::core::XlsxError;
use crate::core::dates::{
    date_parts_to_serial, parse_iso_to_date_parts, try_serial_to_date_parts, try_serial_to_iso,
};
use crate::core::reader::{CellSlab, CellVal, CompactCell, CompactTag};

create_exception!(_core, XLSXError, pyo3::exceptions::PyValueError);
create_exception!(_core, XLSXSecurityError, pyo3::exceptions::PyValueError);
create_exception!(_core, XLSXLimitError, pyo3::exceptions::PyOverflowError);

pub fn map_xlsx_err(err: XlsxError) -> PyErr {
    match err {
        XlsxError::Security(msg) => XLSXSecurityError::new_err(msg),
        XlsxError::Limit(msg) => XLSXLimitError::new_err(msg),
        XlsxError::Format(msg) => XLSXError::new_err(msg),
        XlsxError::Io(e) => PyErr::from(e),
    }
}

#[cfg(not(windows))]
unsafe extern "C" {
    fn _PyDict_SetItem_KnownHash(
        dict: *mut ffi::PyObject,
        key: *mut ffi::PyObject,
        value: *mut ffi::PyObject,
        hash: ffi::Py_hash_t,
    ) -> c_int;
}

type PyDictFromItemsFn = unsafe extern "C" fn(
    *const *mut ffi::PyObject,
    ffi::Py_ssize_t,
    *const *mut ffi::PyObject,
    ffi::Py_ssize_t,
    ffi::Py_ssize_t,
) -> *mut ffi::PyObject;

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn resolve_py_dict_from_items() -> Option<PyDictFromItemsFn> {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    unsafe extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    static CACHED: OnceLock<Option<PyDictFromItemsFn>> = OnceLock::new();
    *CACHED.get_or_init(|| {
        #[cfg(target_os = "macos")]
        let handle = (-2isize) as *mut c_void;
        #[cfg(target_os = "linux")]
        let handle = ptr::null_mut();

        let sym = unsafe { dlsym(handle, c"_PyDict_FromItems".as_ptr()) };
        if sym.is_null() {
            None
        } else {
            Some(unsafe { std::mem::transmute::<*mut c_void, PyDictFromItemsFn>(sym) })
        }
    })
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn resolve_py_dict_from_items() -> Option<PyDictFromItemsFn> {
    None
}

/// Allocate an empty dict that stays `DICT_KEYS_UNICODE` (unlike `_PyDict_NewPresized`, which creates a 24B/entry generic table).
#[inline(always)]
pub unsafe fn dict_new_presized(_minused: ffi::Py_ssize_t) -> *mut ffi::PyObject {
    unsafe { ffi::PyDict_New() }
}

/// Build a `DICT_KEYS_UNICODE` dict from parallel key/value pointer slices.
/// Borrows `keys` and `values` (increfs both); caller owns and must decref `values`.
#[inline(always)]
pub unsafe fn dict_from_items_unicode(
    keys: &PyHeaderKeys,
    values: &[*mut ffi::PyObject],
) -> *mut ffi::PyObject {
    if values.is_empty() {
        return unsafe { ffi::PyDict_New() };
    }
    if let Some(from_items) = resolve_py_dict_from_items() {
        return unsafe {
            from_items(
                keys.key_ptrs.as_ptr(),
                1,
                values.as_ptr(),
                1,
                values.len() as ffi::Py_ssize_t,
            )
        };
    }
    let d = unsafe { ffi::PyDict_New() };
    if d.is_null() {
        return ptr::null_mut();
    }
    for (&(key_ptr, key_hash), &val_ptr) in keys.keys.iter().zip(values.iter()) {
        let rc = unsafe { dict_set_item_known_hash(d, key_ptr, val_ptr, key_hash) };
        if rc != 0 {
            unsafe { ffi::Py_DECREF(d) };
            return ptr::null_mut();
        }
    }
    d
}

#[inline(always)]
pub unsafe fn dict_set_item_known_hash(
    dict: *mut ffi::PyObject,
    key: *mut ffi::PyObject,
    value: *mut ffi::PyObject,
    hash: ffi::Py_hash_t,
) -> c_int {
    #[cfg(not(windows))]
    {
        unsafe { _PyDict_SetItem_KnownHash(dict, key, value, hash) }
    }
    #[cfg(windows)]
    {
        let _ = hash;
        unsafe { ffi::PyDict_SetItem(dict, key, value) }
    }
}

#[inline(always)]
pub unsafe fn new_py_str(py: Python<'_>, s: &str) -> PyResult<*mut ffi::PyObject> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        let obj = unsafe { ffi::PyUnicode_New(0, 127) };
        if obj.is_null() {
            return Err(PyErr::fetch(py));
        }
        return Ok(obj);
    }
    if bytes.len() == 1 && bytes[0] < 128 {
        let obj = unsafe { ffi::PyUnicode_FromOrdinal(i32::from(bytes[0])) };
        if obj.is_null() {
            return Err(PyErr::fetch(py));
        }
        return Ok(obj);
    }
    if bytes.is_ascii() {
        let obj = unsafe { ffi::PyUnicode_New(bytes.len() as ffi::Py_ssize_t, 127) };
        if obj.is_null() {
            return Err(PyErr::fetch(py));
        }
        unsafe {
            let dest = obj.cast::<ffi::PyASCIIObject>().add(1).cast::<u8>();
            ptr::copy_nonoverlapping(bytes.as_ptr(), dest, bytes.len());
        }
        return Ok(obj);
    }
    let obj = unsafe {
        ffi::PyUnicode_FromStringAndSize(
            bytes.as_ptr() as *const c_char,
            bytes.len() as ffi::Py_ssize_t,
        )
    };
    if obj.is_null() {
        return Err(PyErr::fetch(py));
    }
    Ok(obj)
}

#[inline]
pub unsafe fn ensure_datetime_capi() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| unsafe {
        ffi::PyDateTime_IMPORT();
    });
}

pub struct PySstTable {
    ptrs: Vec<*mut ffi::PyObject>,
}

impl PySstTable {
    pub fn build(py: Python<'_>, sst: &[String]) -> PyResult<Self> {
        let mut ptrs = Vec::with_capacity(sst.len());
        for s in sst {
            let obj = unsafe { new_py_str(py, s)? };
            ptrs.push(obj);
        }
        Ok(Self { ptrs })
    }

    #[inline(always)]
    pub unsafe fn get_incref(&self, idx: usize) -> *mut ffi::PyObject {
        let p = self.ptrs[idx];
        unsafe { ffi::Py_INCREF(p) };
        p
    }
}

impl Drop for PySstTable {
    fn drop(&mut self) {
        for &p in &self.ptrs {
            if !p.is_null() {
                unsafe { ffi::Py_DECREF(p) };
            }
        }
    }
}

pub struct PyHeaderKeys {
    pub keys: Vec<(*mut ffi::PyObject, ffi::Py_hash_t)>,
    #[cfg_attr(any(windows, target_arch = "wasm32"), allow(dead_code))]
    pub key_ptrs: Vec<*mut ffi::PyObject>,
}

impl PyHeaderKeys {
    pub fn build(py: Python<'_>, names: &[String]) -> PyResult<Self> {
        let mut keys = Vec::with_capacity(names.len());
        let mut key_ptrs = Vec::with_capacity(names.len());
        for name in names {
            let obj = unsafe { new_py_str(py, name)? };
            let hash = unsafe { ffi::PyObject_Hash(obj) };
            if hash == -1 {
                unsafe { ffi::Py_DECREF(obj) };
                return Err(PyErr::fetch(py));
            }
            keys.push((obj, hash));
            key_ptrs.push(obj);
        }
        Ok(Self { keys, key_ptrs })
    }
}

impl Drop for PyHeaderKeys {
    fn drop(&mut self) {
        for &(p, _) in &self.keys {
            if !p.is_null() {
                unsafe { ffi::Py_DECREF(p) };
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DatesMode {
    Date,
    Iso,
    Serial,
}

impl DatesMode {
    pub fn parse(s: &str) -> PyResult<Self> {
        match s {
            "date" => Ok(Self::Date),
            "iso" => Ok(Self::Iso),
            "serial" => Ok(Self::Serial),
            _ => Err(XLSXError::new_err(format!("Invalid dates mode: {s}"))),
        }
    }
}

pub struct PyConstructors {
    pub formula_cls: *mut ffi::PyObject,
    pub error_cls: *mut ffi::PyObject,
    pub frozendict_cls: Option<*mut ffi::PyObject>,
    pub array_fn: *mut ffi::PyObject,
}

impl PyConstructors {
    pub fn load(
        py: Python<'_>,
        formula_cls: Option<&Bound<'_, PyAny>>,
        error_cls: Option<&Bound<'_, PyAny>>,
        frozendict_cls: Option<&Bound<'_, PyAny>>,
        array_fn: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<Self> {
        unsafe { ensure_datetime_capi() };
        let null_or_incref = |opt: Option<&Bound<'_, PyAny>>| -> *mut ffi::PyObject {
            match opt {
                Some(b) => b.clone().into_ptr(),
                None => ptr::null_mut(),
            }
        };
        let array_ptr = if let Some(a) = array_fn {
            a.clone().into_ptr()
        } else {
            let arr_mod = py.import("array")?;
            arr_mod.getattr("array")?.into_ptr()
        };
        Ok(Self {
            formula_cls: null_or_incref(formula_cls),
            error_cls: null_or_incref(error_cls),
            frozendict_cls: frozendict_cls.map(|b| b.clone().into_ptr()),
            array_fn: array_ptr,
        })
    }
}

impl Drop for PyConstructors {
    fn drop(&mut self) {
        for p in [self.formula_cls, self.error_cls, self.array_fn] {
            if !p.is_null() {
                unsafe { ffi::Py_DECREF(p) };
            }
        }
        if let Some(fd) = self.frozendict_cls
            && !fd.is_null()
        {
            unsafe { ffi::Py_DECREF(fd) };
        }
    }
}

#[inline]
pub unsafe fn cell_to_py(
    py: Python<'_>,
    val: &CellVal,
    sst: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<*mut ffi::PyObject> {
    match val {
        CellVal::Null => Ok(unsafe { ffi::Py_NewRef(ffi::Py_None()) }),
        CellVal::Int(n) => {
            let p = unsafe { ffi::PyLong_FromLongLong(*n) };
            if p.is_null() {
                return Err(PyErr::fetch(py));
            }
            Ok(p)
        }
        CellVal::Float(f) => {
            let p = unsafe { ffi::PyFloat_FromDouble(*f) };
            if p.is_null() {
                return Err(PyErr::fetch(py));
            }
            Ok(p)
        }
        CellVal::Bool(b) => {
            Ok(unsafe { ffi::Py_NewRef(if *b { ffi::Py_True() } else { ffi::Py_False() }) })
        }
        CellVal::Str(s) => unsafe { new_py_str(py, s) },
        CellVal::SstIdx(idx) => Ok(unsafe { sst.get_incref(*idx) }),
        CellVal::DateSerial(serial) => match dates_mode {
            DatesMode::Serial => {
                let p = unsafe { ffi::PyFloat_FromDouble(*serial) };
                if p.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(p)
            }
            DatesMode::Date => {
                if let Some(dp) = try_serial_to_date_parts(*serial, date1904)
                    && (1..=9999).contains(&dp.year)
                {
                    let p = unsafe {
                        ffi::PyDateTime_FromDateAndTime(
                            dp.year,
                            i32::from(dp.month),
                            i32::from(dp.day),
                            i32::from(dp.hour),
                            i32::from(dp.minute),
                            i32::from(dp.second),
                            dp.microsecond as i32,
                        )
                    };
                    if p.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(p);
                }
                let p = unsafe { ffi::PyFloat_FromDouble(*serial) };
                if p.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(p)
            }
            DatesMode::Iso => {
                if let Some(iso) = try_serial_to_iso(*serial, date1904) {
                    unsafe { new_py_str(py, &iso) }
                } else {
                    let p = unsafe { ffi::PyFloat_FromDouble(*serial) };
                    if p.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    Ok(p)
                }
            }
        },
        CellVal::IsoDate(s) => match dates_mode {
            DatesMode::Iso => unsafe { new_py_str(py, s) },
            DatesMode::Date => {
                if let Some(dp) = parse_iso_to_date_parts(s) {
                    let p = unsafe {
                        ffi::PyDateTime_FromDateAndTime(
                            dp.year,
                            i32::from(dp.month),
                            i32::from(dp.day),
                            i32::from(dp.hour),
                            i32::from(dp.minute),
                            i32::from(dp.second),
                            dp.microsecond as i32,
                        )
                    };
                    if p.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(p);
                }
                unsafe { new_py_str(py, s) }
            }
            DatesMode::Serial => {
                if let Some(dp) = parse_iso_to_date_parts(s) {
                    let serial = date_parts_to_serial(dp, date1904);
                    let p = unsafe { ffi::PyFloat_FromDouble(serial) };
                    if p.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    return Ok(p);
                }
                unsafe { new_py_str(py, s) }
            }
        },
        CellVal::Error(code) => {
            let s_obj = unsafe { new_py_str(py, code)? };
            if !ctors.error_cls.is_null() {
                let res = unsafe { ffi::PyObject_CallOneArg(ctors.error_cls, s_obj) };
                unsafe { ffi::Py_DECREF(s_obj) };
                if res.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(res)
            } else {
                Ok(s_obj)
            }
        }
        CellVal::Formula {
            formula,
            val: inner,
        } => {
            let f_obj = unsafe { new_py_str(py, formula)? };
            let v_obj = match unsafe { cell_to_py(py, inner, sst, date1904, dates_mode, ctors) } {
                Ok(v) => v,
                Err(e) => {
                    unsafe { ffi::Py_DECREF(f_obj) };
                    return Err(e);
                }
            };
            if !ctors.formula_cls.is_null() {
                let args = [f_obj, v_obj];
                let res = unsafe {
                    ffi::PyObject_Vectorcall(ctors.formula_cls, args.as_ptr(), 2, ptr::null_mut())
                };
                unsafe {
                    ffi::Py_DECREF(f_obj);
                    ffi::Py_DECREF(v_obj);
                }
                if res.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(res)
            } else {
                let tup = unsafe { ffi::PyTuple_New(2) };
                if tup.is_null() {
                    unsafe {
                        ffi::Py_DECREF(f_obj);
                        ffi::Py_DECREF(v_obj);
                    }
                    return Err(PyErr::fetch(py));
                }
                unsafe {
                    ffi::PyTuple_SET_ITEM(tup, 0, f_obj);
                    ffi::PyTuple_SET_ITEM(tup, 1, v_obj);
                }
                Ok(tup)
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub unsafe fn row_to_py_dict(
    py: Python<'_>,
    row: &[CellVal],
    keys: &PyHeaderKeys,
    proj_indices: Option<&[Option<usize>]>,
    sst: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<*mut ffi::PyObject> {
    let out_len = keys.keys.len();
    let mut vals: Vec<*mut ffi::PyObject> = Vec::with_capacity(out_len);
    for out_idx in 0..out_len {
        let src_idx = match proj_indices {
            Some(p) => p[out_idx],
            None => Some(out_idx),
        };
        let val_ptr = match src_idx.and_then(|idx| row.get(idx)) {
            Some(cv) => match unsafe { cell_to_py(py, cv, sst, date1904, dates_mode, ctors) } {
                Ok(p) => p,
                Err(e) => {
                    for p in vals {
                        unsafe { ffi::Py_DECREF(p) };
                    }
                    return Err(e);
                }
            },
            None => unsafe { ffi::Py_NewRef(ffi::Py_None()) },
        };
        vals.push(val_ptr);
    }

    let d = unsafe { dict_from_items_unicode(keys, &vals) };
    for p in vals {
        unsafe { ffi::Py_DECREF(p) };
    }
    if d.is_null() {
        return Err(PyErr::fetch(py));
    }

    if let Some(fd_cls) = ctors.frozendict_cls {
        let frozen = unsafe { ffi::PyObject_CallOneArg(fd_cls, d) };
        unsafe { ffi::Py_DECREF(d) };
        if frozen.is_null() {
            return Err(PyErr::fetch(py));
        }
        return Ok(frozen);
    }

    Ok(d)
}

#[inline]
pub unsafe fn compact_cell_to_py(
    py: Python<'_>,
    cell: CompactCell,
    slab: &CellSlab,
    sst: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<*mut ffi::PyObject> {
    match cell.tag {
        CompactTag::Null => Ok(unsafe { ffi::Py_NewRef(ffi::Py_None()) }),
        CompactTag::Int => {
            let p = unsafe { ffi::PyLong_FromLongLong(cell.payload as i64) };
            if p.is_null() {
                return Err(PyErr::fetch(py));
            }
            Ok(p)
        }
        CompactTag::Float => {
            let p = unsafe { ffi::PyFloat_FromDouble(f64::from_bits(cell.payload)) };
            if p.is_null() {
                return Err(PyErr::fetch(py));
            }
            Ok(p)
        }
        CompactTag::Bool => Ok(unsafe {
            ffi::Py_NewRef(if cell.payload != 0 {
                ffi::Py_True()
            } else {
                ffi::Py_False()
            })
        }),
        CompactTag::SstIdx => Ok(unsafe { sst.get_incref(cell.payload as usize) }),
        CompactTag::Str => unsafe { new_py_str(py, slab.get_str(cell.payload)) },
        CompactTag::DateSerial => {
            let serial = f64::from_bits(cell.payload);
            match dates_mode {
                DatesMode::Serial => {
                    let p = unsafe { ffi::PyFloat_FromDouble(serial) };
                    if p.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    Ok(p)
                }
                DatesMode::Date => {
                    if let Some(dp) = try_serial_to_date_parts(serial, date1904)
                        && (1..=9999).contains(&dp.year)
                    {
                        let p = unsafe {
                            ffi::PyDateTime_FromDateAndTime(
                                dp.year,
                                i32::from(dp.month),
                                i32::from(dp.day),
                                i32::from(dp.hour),
                                i32::from(dp.minute),
                                i32::from(dp.second),
                                dp.microsecond as i32,
                            )
                        };
                        if p.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        return Ok(p);
                    }
                    let p = unsafe { ffi::PyFloat_FromDouble(serial) };
                    if p.is_null() {
                        return Err(PyErr::fetch(py));
                    }
                    Ok(p)
                }
                DatesMode::Iso => {
                    if let Some(iso) = try_serial_to_iso(serial, date1904) {
                        unsafe { new_py_str(py, &iso) }
                    } else {
                        let p = unsafe { ffi::PyFloat_FromDouble(serial) };
                        if p.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        Ok(p)
                    }
                }
            }
        }
        CompactTag::IsoDate => {
            let s = slab.get_str(cell.payload);
            match dates_mode {
                DatesMode::Iso => unsafe { new_py_str(py, s) },
                DatesMode::Date => {
                    if let Some(dp) = parse_iso_to_date_parts(s) {
                        let p = unsafe {
                            ffi::PyDateTime_FromDateAndTime(
                                dp.year,
                                i32::from(dp.month),
                                i32::from(dp.day),
                                i32::from(dp.hour),
                                i32::from(dp.minute),
                                i32::from(dp.second),
                                dp.microsecond as i32,
                            )
                        };
                        if p.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        return Ok(p);
                    }
                    unsafe { new_py_str(py, s) }
                }
                DatesMode::Serial => {
                    if let Some(dp) = parse_iso_to_date_parts(s) {
                        let serial = date_parts_to_serial(dp, date1904);
                        let p = unsafe { ffi::PyFloat_FromDouble(serial) };
                        if p.is_null() {
                            return Err(PyErr::fetch(py));
                        }
                        return Ok(p);
                    }
                    unsafe { new_py_str(py, s) }
                }
            }
        }
        CompactTag::Error => {
            let code = slab.get_str(cell.payload);
            let s_obj = unsafe { new_py_str(py, code)? };
            if !ctors.error_cls.is_null() {
                let res = unsafe { ffi::PyObject_CallOneArg(ctors.error_cls, s_obj) };
                unsafe { ffi::Py_DECREF(s_obj) };
                if res.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(res)
            } else {
                Ok(s_obj)
            }
        }
        CompactTag::Formula => {
            let (formula, inner) = &slab.formulas[cell.payload as usize];
            let f_obj = unsafe { new_py_str(py, formula)? };
            let v_obj = match unsafe { cell_to_py(py, inner, sst, date1904, dates_mode, ctors) } {
                Ok(v) => v,
                Err(e) => {
                    unsafe { ffi::Py_DECREF(f_obj) };
                    return Err(e);
                }
            };
            if !ctors.formula_cls.is_null() {
                let args = [f_obj, v_obj];
                let res = unsafe {
                    ffi::PyObject_Vectorcall(ctors.formula_cls, args.as_ptr(), 2, ptr::null_mut())
                };
                unsafe {
                    ffi::Py_DECREF(f_obj);
                    ffi::Py_DECREF(v_obj);
                }
                if res.is_null() {
                    return Err(PyErr::fetch(py));
                }
                Ok(res)
            } else {
                let tup = unsafe { ffi::PyTuple_New(2) };
                if tup.is_null() {
                    unsafe {
                        ffi::Py_DECREF(f_obj);
                        ffi::Py_DECREF(v_obj);
                    }
                    return Err(PyErr::fetch(py));
                }
                unsafe {
                    ffi::PyTuple_SET_ITEM(tup, 0, f_obj);
                    ffi::PyTuple_SET_ITEM(tup, 1, v_obj);
                }
                Ok(tup)
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub unsafe fn slab_row_to_py_dict(
    py: Python<'_>,
    row: &[CompactCell],
    slab: &CellSlab,
    keys: &PyHeaderKeys,
    proj_indices: Option<&[Option<usize>]>,
    sst: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
    vals_buf: &mut Vec<*mut ffi::PyObject>,
) -> PyResult<*mut ffi::PyObject> {
    let out_len = keys.keys.len();
    vals_buf.clear();
    vals_buf.reserve(out_len);
    for out_idx in 0..out_len {
        let src_idx = match proj_indices {
            Some(p) => p[out_idx],
            None => Some(out_idx),
        };
        let val_ptr = match src_idx.and_then(|idx| row.get(idx).copied()) {
            Some(cc) => {
                match unsafe { compact_cell_to_py(py, cc, slab, sst, date1904, dates_mode, ctors) }
                {
                    Ok(p) => p,
                    Err(e) => {
                        for &p in vals_buf.iter() {
                            unsafe { ffi::Py_DECREF(p) };
                        }
                        vals_buf.clear();
                        return Err(e);
                    }
                }
            }
            None => unsafe { ffi::Py_NewRef(ffi::Py_None()) },
        };
        vals_buf.push(val_ptr);
    }

    let d = unsafe { dict_from_items_unicode(keys, vals_buf) };
    for &p in vals_buf.iter() {
        unsafe { ffi::Py_DECREF(p) };
    }
    vals_buf.clear();
    if d.is_null() {
        return Err(PyErr::fetch(py));
    }

    if let Some(fd_cls) = ctors.frozendict_cls {
        let frozen = unsafe { ffi::PyObject_CallOneArg(fd_cls, d) };
        unsafe { ffi::Py_DECREF(d) };
        if frozen.is_null() {
            return Err(PyErr::fetch(py));
        }
        return Ok(frozen);
    }
    Ok(d)
}

#[allow(clippy::too_many_arguments)]
pub unsafe fn slab_row_to_py_tuple(
    py: Python<'_>,
    row: &[CompactCell],
    slab: &CellSlab,
    proj_indices: Option<&[Option<usize>]>,
    sst: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<*mut ffi::PyObject> {
    let out_len = match proj_indices {
        Some(p) => p.len(),
        None => row.len(),
    };
    let tup = unsafe { ffi::PyTuple_New(out_len as ffi::Py_ssize_t) };
    if tup.is_null() {
        return Err(PyErr::fetch(py));
    }
    for out_idx in 0..out_len {
        let src_idx = match proj_indices {
            Some(p) => p[out_idx],
            None => Some(out_idx),
        };
        let val_ptr = match src_idx.and_then(|idx| row.get(idx).copied()) {
            Some(cc) => {
                match unsafe { compact_cell_to_py(py, cc, slab, sst, date1904, dates_mode, ctors) }
                {
                    Ok(p) => p,
                    Err(e) => {
                        unsafe { ffi::Py_DECREF(tup) };
                        return Err(e);
                    }
                }
            }
            None => unsafe { ffi::Py_NewRef(ffi::Py_None()) },
        };
        unsafe { ffi::PyTuple_SET_ITEM(tup, out_idx as ffi::Py_ssize_t, val_ptr) };
    }
    Ok(tup)
}

pub unsafe fn row_to_py_tuple(
    py: Python<'_>,
    row: &[CellVal],
    proj_indices: Option<&[Option<usize>]>,
    sst: &PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<*mut ffi::PyObject> {
    let out_len = match proj_indices {
        Some(p) => p.len(),
        None => row.len(),
    };
    let tup = unsafe { ffi::PyTuple_New(out_len as ffi::Py_ssize_t) };
    if tup.is_null() {
        return Err(PyErr::fetch(py));
    }

    for out_idx in 0..out_len {
        let src_idx = match proj_indices {
            Some(p) => p[out_idx],
            None => Some(out_idx),
        };
        let val_ptr = match src_idx.and_then(|idx| row.get(idx)) {
            Some(cv) => match unsafe { cell_to_py(py, cv, sst, date1904, dates_mode, ctors) } {
                Ok(p) => p,
                Err(e) => {
                    unsafe { ffi::Py_DECREF(tup) };
                    return Err(e);
                }
            },
            None => unsafe { ffi::Py_NewRef(ffi::Py_None()) },
        };
        unsafe { ffi::PyTuple_SET_ITEM(tup, out_idx as ffi::Py_ssize_t, val_ptr) };
    }
    Ok(tup)
}
