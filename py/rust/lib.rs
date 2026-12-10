pub mod core;
mod py_encode;
mod py_formula;
mod py_parse;
mod py_stream;
mod py_util;

use pyo3::prelude::*;

#[pymodule(gil_used = false)]
fn _core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add("XLSXError", m.py().get_type::<py_util::XLSXError>())?;
    m.add(
        "XLSXSecurityError",
        m.py().get_type::<py_util::XLSXSecurityError>(),
    )?;
    m.add(
        "XLSXLimitError",
        m.py().get_type::<py_util::XLSXLimitError>(),
    )?;

    m.add_function(wrap_pyfunction!(py_parse::inspect_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::load_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_parse::load_workbook_py, m)?)?;

    m.add_function(wrap_pyfunction!(py_encode::dumps_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_encode::dump_path_py, m)?)?;

    m.add_function(wrap_pyfunction!(py_formula::create_formula_engine_py, m)?)?;
    m.add_function(wrap_pyfunction!(py_formula::evaluate_workbook_py, m)?)?;
    m.add_class::<py_formula::FormulaEnginePy>()?;

    m.add_function(wrap_pyfunction!(py_stream::create_stream_reader, m)?)?;
    m.add_class::<py_stream::StreamReader>()?;
    m.add_class::<py_stream::StreamWriter>()?;
    Ok(())
}
