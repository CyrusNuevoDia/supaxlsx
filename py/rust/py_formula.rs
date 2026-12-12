use pyo3::prelude::*;
use pyo3::types::{PyAny, PyDict, PyList};

use crate::core::dates::{DateParts, date_parts_to_serial};
use crate::core::formula::engine::CellSeed;
use crate::core::formula::{FormulaEngineCore, FormulaScalar, SheetDataInput};
use crate::core::reader::CellVal;
use crate::core::writer::{CellInput, SheetInput};
use crate::py_encode::{extract_cell_input, extract_workbook_sheets};
use crate::py_parse::extract_limits;
use crate::py_util::{DatesMode, PyConstructors, cell_to_py, map_xlsx_err};

fn cell_input_to_seed(ci: &CellInput, date1904: bool) -> CellSeed {
    match ci {
        CellInput::Null => CellSeed::Scalar(FormulaScalar::Empty),
        CellInput::Int(n) => CellSeed::Scalar(FormulaScalar::Number(*n as f64)),
        CellInput::Float(f) => CellSeed::Scalar(FormulaScalar::Number(*f)),
        CellInput::Bool(b) => CellSeed::Scalar(FormulaScalar::Bool(*b)),
        CellInput::Str(s) => CellSeed::Scalar(FormulaScalar::Str(s.clone())),
        CellInput::Date(dp) => CellSeed::Scalar(FormulaScalar::Number(date_parts_to_serial(
            DateParts {
                year: dp.year,
                month: dp.month,
                day: dp.day,
                hour: dp.hour,
                minute: dp.minute,
                second: dp.second,
                microsecond: dp.microsecond,
            },
            date1904,
        ))),
        CellInput::Error(e) => CellSeed::Scalar(FormulaScalar::Error(
            crate::core::formula::FormulaError::from_code_str(e),
        )),
        CellInput::Formula { formula, val } => {
            let inner = match cell_input_to_seed(val, date1904) {
                CellSeed::Scalar(s) => s,
                CellSeed::Formula { value, .. } => value,
            };
            CellSeed::Formula {
                formula: formula.clone(),
                value: inner,
            }
        }
        CellInput::Styled { val, .. } => cell_input_to_seed(val, date1904),
    }
}

fn cell_input_into_seed(ci: CellInput, date1904: bool) -> CellSeed {
    match ci {
        CellInput::Null => CellSeed::Scalar(FormulaScalar::Empty),
        CellInput::Int(n) => CellSeed::Scalar(FormulaScalar::Number(n as f64)),
        CellInput::Float(f) => CellSeed::Scalar(FormulaScalar::Number(f)),
        CellInput::Bool(b) => CellSeed::Scalar(FormulaScalar::Bool(b)),
        CellInput::Str(s) => CellSeed::Scalar(FormulaScalar::Str(s)),
        CellInput::Date(dp) => CellSeed::Scalar(FormulaScalar::Number(date_parts_to_serial(
            DateParts {
                year: dp.year,
                month: dp.month,
                day: dp.day,
                hour: dp.hour,
                minute: dp.minute,
                second: dp.second,
                microsecond: dp.microsecond,
            },
            date1904,
        ))),
        CellInput::Error(e) => CellSeed::Scalar(FormulaScalar::Error(
            crate::core::formula::FormulaError::from_code_str(&e),
        )),
        CellInput::Formula { formula, val } => {
            let inner = match cell_input_into_seed(*val, date1904) {
                CellSeed::Scalar(s) => s,
                CellSeed::Formula { value, .. } => value,
            };
            CellSeed::Formula {
                formula,
                value: inner,
            }
        }
        CellInput::Styled { val, .. } => cell_input_into_seed(*val, date1904),
    }
}

pub fn sheets_into_data_inputs(sheets: Vec<SheetInput>, date1904: bool) -> Vec<SheetDataInput> {
    sheets
        .into_iter()
        .map(|sh| {
            let mut rows = Vec::with_capacity(sh.rows.len() + usize::from(sh.headers.is_some()));
            if let Some(hdrs) = sh.headers {
                rows.push(
                    hdrs.into_iter()
                        .map(|h| CellSeed::Scalar(FormulaScalar::Str(h)))
                        .collect(),
                );
            }
            for row in sh.rows {
                rows.push(
                    row.into_iter()
                        .map(|c| cell_input_into_seed(c, date1904))
                        .collect(),
                );
            }
            SheetDataInput::dense(sh.name, rows)
        })
        .collect()
}

pub fn sheet_inputs_to_data_inputs(sheets: &[SheetInput], date1904: bool) -> Vec<SheetDataInput> {
    sheets
        .iter()
        .map(|sh| {
            let mut rows = Vec::with_capacity(sh.rows.len() + usize::from(sh.headers.is_some()));
            if let Some(ref hdrs) = sh.headers {
                rows.push(
                    hdrs.iter()
                        .map(|h| CellSeed::Scalar(FormulaScalar::Str(h.clone())))
                        .collect(),
                );
            }
            for row in &sh.rows {
                rows.push(
                    row.iter()
                        .map(|c| cell_input_to_seed(c, date1904))
                        .collect(),
                );
            }
            SheetDataInput::dense(sh.name.clone(), rows)
        })
        .collect()
}

pub fn apply_evaluated_cache_to_sheets(sheets: &mut [SheetInput], engine: &FormulaEngineCore) {
    for (s_idx, sh) in sheets.iter_mut().enumerate() {
        let row_offset = usize::from(sh.headers.is_some());
        for (r_idx, row) in sh.rows.iter_mut().enumerate() {
            for (c_idx, cell) in row.iter_mut().enumerate() {
                update_cell_input_with_eval(
                    cell,
                    engine.get_cell(s_idx, r_idx + row_offset, c_idx),
                );
            }
        }
    }
}

fn update_cell_input_with_eval(cell: &mut CellInput, evaluated: FormulaScalar) {
    match cell {
        CellInput::Formula { val, .. } => {
            **val = scalar_to_val_input(&evaluated);
        }
        CellInput::Styled { val, .. } => update_cell_input_with_eval(val, evaluated),
        _ => {}
    }
}

fn scalar_to_val_input(s: &FormulaScalar) -> CellInput {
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

pub fn scalar_to_cell_val(s: &FormulaScalar) -> CellVal {
    match s {
        FormulaScalar::Empty => CellVal::Null,
        FormulaScalar::Number(n) => {
            if n.fract() == 0.0 && *n >= (i64::MIN as f64) && *n <= (i64::MAX as f64) {
                CellVal::Int(*n as i64)
            } else {
                CellVal::Float(*n)
            }
        }
        FormulaScalar::Bool(b) => CellVal::Bool(*b),
        FormulaScalar::Str(txt) => CellVal::Str(txt.clone()),
        FormulaScalar::Error(e) => CellVal::Error(e.as_str().to_owned()),
    }
}

fn scalar_to_py<'py>(
    py: Python<'py>,
    s: &FormulaScalar,
    date1904: bool,
    dates_mode: DatesMode,
    ctors: &PyConstructors,
) -> PyResult<Py<PyAny>> {
    let cv = scalar_to_cell_val(s);
    let empty_sst = crate::py_util::PySstTable::build(py, &[])?;
    let ptr = unsafe { cell_to_py(py, &cv, &empty_sst, date1904, dates_mode, ctors)? };
    Ok(unsafe { Bound::from_owned_ptr(py, ptr).unbind() })
}

fn resolve_engine_sheet_idx(
    engine: &FormulaEngineCore,
    sheet: &Bound<'_, PyAny>,
) -> PyResult<usize> {
    if let Ok(idx) = sheet.extract::<isize>() {
        let n = engine.sheet_names.len() as isize;
        let norm = if idx < 0 { n + idx } else { idx };
        if norm < 0 || norm >= n {
            return Err(pyo3::exceptions::PyIndexError::new_err(format!(
                "Sheet index out of range: {idx}"
            )));
        }
        return Ok(norm as usize);
    }
    if let Ok(name) = sheet.extract::<String>() {
        return engine.resolve_sheet_name_or_idx(&name).ok_or_else(|| {
            pyo3::exceptions::PyKeyError::new_err(format!("Sheet not found: {name}"))
        });
    }
    Err(pyo3::exceptions::PyTypeError::new_err(
        "sheet must be int or str",
    ))
}

#[pyclass(name = "FormulaEngine")]
pub struct FormulaEnginePy {
    inner: FormulaEngineCore,
    dates_mode: DatesMode,
    formula_cls: Option<Py<PyAny>>,
    error_cls: Option<Py<PyAny>>,
}

#[pymethods]
impl FormulaEnginePy {
    #[getter]
    fn sheet_names(&self) -> Vec<String> {
        self.inner.sheet_names.clone()
    }

    #[getter]
    fn date1904(&self) -> bool {
        self.inner.date1904
    }

    fn get_cell(
        &self,
        py: Python<'_>,
        sheet: &Bound<'_, PyAny>,
        row: usize,
        col: usize,
    ) -> PyResult<Py<PyAny>> {
        let s_idx = resolve_engine_sheet_idx(&self.inner, sheet)?;
        let val = self.inner.get_cell(s_idx, row, col);
        let f_ref = self.formula_cls.as_ref().map(|o| o.bind(py));
        let e_ref = self.error_cls.as_ref().map(|o| o.bind(py));
        let ctors = PyConstructors::load(py, f_ref, e_ref, None, None)?;
        scalar_to_py(py, &val, self.inner.date1904, self.dates_mode, &ctors)
    }

    fn set_cell(
        &mut self,
        _py: Python<'_>,
        sheet: &Bound<'_, PyAny>,
        row: usize,
        col: usize,
        value: &Bound<'_, PyAny>,
    ) -> PyResult<()> {
        let s_idx = resolve_engine_sheet_idx(&self.inner, sheet)?;
        let ci = extract_cell_input(value)?;
        let seed = cell_input_to_seed(&ci, self.inner.date1904);
        self.inner
            .set_cell(s_idx, row, col, seed)
            .map_err(pyo3::exceptions::PyValueError::new_err)
    }

    fn recalculate(&mut self, py: Python<'_>) {
        py.detach(|| self.inner.recalculate());
    }

    fn get_sheet_values(&self, py: Python<'_>, sheet: &Bound<'_, PyAny>) -> PyResult<Py<PyAny>> {
        let s_idx = resolve_engine_sheet_idx(&self.inner, sheet)?;
        let rows = self.inner.sheet_values(s_idx);
        let f_ref = self.formula_cls.as_ref().map(|o| o.bind(py));
        let e_ref = self.error_cls.as_ref().map(|o| o.bind(py));
        let ctors = PyConstructors::load(py, f_ref, e_ref, None, None)?;
        let empty_sst = crate::py_util::PySstTable::build(py, &[])?;
        let py_rows = PyList::empty(py);
        for row in rows {
            let py_r = PyList::empty(py);
            for cell in row {
                let cv = scalar_to_cell_val(&cell);
                let ptr = unsafe {
                    cell_to_py(
                        py,
                        &cv,
                        &empty_sst,
                        self.inner.date1904,
                        self.dates_mode,
                        &ctors,
                    )?
                };
                py_r.append(unsafe { Bound::from_owned_ptr(py, ptr).unbind() })?;
            }
            py_rows.append(py_r)?;
        }
        Ok(py_rows.into_any().unbind())
    }

    #[pyo3(signature = (compression_level = 1))]
    fn to_bytes(&self, py: Python<'_>, compression_level: u32) -> PyResult<Vec<u8>> {
        py.detach(|| self.inner.to_xlsx_bytes(compression_level))
            .map_err(map_xlsx_err)
    }

    fn get_precedents(
        &self,
        py: Python<'_>,
        sheet: &Bound<'_, PyAny>,
        row: usize,
        col: usize,
    ) -> PyResult<Py<PyAny>> {
        let s_idx = resolve_engine_sheet_idx(&self.inner, sheet)?;
        let list = PyList::empty(py);
        for c in self.inner.get_precedents(s_idx, row, col) {
            let d = PyDict::new(py);
            d.set_item("sheet", c.sheet)?;
            d.set_item("sheet_name", c.sheet_name)?;
            d.set_item("row", c.row)?;
            d.set_item("col", c.col)?;
            list.append(d)?;
        }
        Ok(list.into_any().unbind())
    }

    fn get_dependents(
        &self,
        py: Python<'_>,
        sheet: &Bound<'_, PyAny>,
        row: usize,
        col: usize,
    ) -> PyResult<Py<PyAny>> {
        let s_idx = resolve_engine_sheet_idx(&self.inner, sheet)?;
        let list = PyList::empty(py);
        for c in self.inner.get_dependents(s_idx, row, col) {
            let d = PyDict::new(py);
            d.set_item("sheet", c.sheet)?;
            d.set_item("sheet_name", c.sheet_name)?;
            d.set_item("row", c.row)?;
            d.set_item("col", c.col)?;
            list.append(d)?;
        }
        Ok(list.into_any().unbind())
    }

    fn get_spill_range(
        &self,
        py: Python<'_>,
        sheet: &Bound<'_, PyAny>,
        row: usize,
        col: usize,
    ) -> PyResult<Option<Py<PyAny>>> {
        let s_idx = resolve_engine_sheet_idx(&self.inner, sheet)?;
        let Some(sr) = self.inner.get_spill_range(s_idx, row, col) else {
            return Ok(None);
        };
        let d = PyDict::new(py);
        d.set_item("sheet", sr.sheet)?;
        d.set_item("r0", sr.r0)?;
        d.set_item("c0", sr.c0)?;
        d.set_item("r1", sr.r1)?;
        d.set_item("c1", sr.c1)?;
        Ok(Some(d.into_any().unbind()))
    }
}

pub fn build_engine_from_source(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: Option<bool>,
    date1904: Option<bool>,
    limits: Option<&Bound<'_, PyAny>>,
) -> PyResult<FormulaEngineCore> {
    let sec_limits = extract_limits(limits)?;
    if let Ok(b) = source.extract::<Vec<u8>>() {
        let eng = py
            .detach(|| -> Result<FormulaEngineCore, crate::core::XlsxError> {
                let zip = crate::core::zip::OwnedZipArchive::from_bytes(b, sec_limits)?;
                FormulaEngineCore::from_archive(&zip)
            })
            .map_err(map_xlsx_err)?;
        return Ok(eng);
    }
    if is_path == Some(true) || source.is_instance_of::<pyo3::types::PyString>() {
        let p = source.extract::<String>()?;
        let eng = py
            .detach(|| -> Result<FormulaEngineCore, crate::core::XlsxError> {
                let zip = crate::core::zip::OwnedZipArchive::open_path(&p, sec_limits)?;
                FormulaEngineCore::from_archive(&zip)
            })
            .map_err(map_xlsx_err)?;
        return Ok(eng);
    }

    let d1904 = date1904.unwrap_or(false);
    let sheets = extract_workbook_sheets(py, source, "Sheet1", None, None, None, None, None)?;
    let inputs = sheets_into_data_inputs(sheets, d1904);
    Ok(py.detach(|| FormulaEngineCore::from_sheets(inputs, d1904, &[])))
}

#[pyfunction]
#[pyo3(signature = (
    source,
    is_path = None,
    date1904 = None,
    dates = "date",
    limits = None,
    formula_cls = None,
    error_cls = None
))]
#[allow(clippy::too_many_arguments)]
pub fn create_formula_engine_py(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: Option<bool>,
    date1904: Option<bool>,
    dates: &str,
    limits: Option<&Bound<'_, PyAny>>,
    formula_cls: Option<&Bound<'_, PyAny>>,
    error_cls: Option<&Bound<'_, PyAny>>,
) -> PyResult<FormulaEnginePy> {
    let dates_mode = DatesMode::parse(dates)?;
    let inner = build_engine_from_source(py, source, is_path, date1904, limits)?;
    Ok(FormulaEnginePy {
        inner,
        dates_mode,
        formula_cls: formula_cls
            .filter(|o| !o.is_none())
            .map(|o| o.clone().unbind()),
        error_cls: error_cls
            .filter(|o| !o.is_none())
            .map(|o| o.clone().unbind()),
    })
}

#[pyfunction]
#[pyo3(signature = (
    source,
    is_path = None,
    date1904 = None,
    dates = "date",
    limits = None,
    formula_cls = None,
    error_cls = None
))]
#[allow(clippy::too_many_arguments)]
pub fn evaluate_workbook_py(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: Option<bool>,
    date1904: Option<bool>,
    dates: &str,
    limits: Option<&Bound<'_, PyAny>>,
    formula_cls: Option<&Bound<'_, PyAny>>,
    error_cls: Option<&Bound<'_, PyAny>>,
) -> PyResult<Py<PyAny>> {
    let eng = create_formula_engine_py(
        py,
        source,
        is_path,
        date1904,
        dates,
        limits,
        formula_cls,
        error_cls,
    )?;
    let wb = PyDict::new(py);
    wb.set_item("date1904", eng.inner.date1904)?;
    let sheet_names = PyList::new(py, &eng.inner.sheet_names)?;
    wb.set_item("sheet_names", sheet_names)?;
    let py_sheets = PyList::empty(py);
    for (idx, name) in eng.inner.sheet_names.iter().enumerate() {
        let sd = PyDict::new(py);
        sd.set_item("name", name)?;
        sd.set_item("index", idx)?;
        let idx_obj = idx.into_pyobject(py)?;
        let vals = eng.get_sheet_values(py, idx_obj.as_any())?;
        sd.set_item("rows", vals)?;
        py_sheets.append(sd)?;
    }
    wb.set_item("sheets", py_sheets)?;
    Ok(wb.into_any().unbind())
}
