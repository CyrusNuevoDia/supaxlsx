use std::collections::{HashSet, VecDeque};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::{Arc, Mutex};

use pyo3::prelude::*;
use pyo3::types::{PyAny, PyBytes};

use crate::core::ooxml::{
    inspect_archive, parse_shared_strings, parse_styles, write_cell_ref, write_col_letters,
};
use crate::core::reader::{CellVal, SheetScanOptions, SheetScanner};
use crate::core::writer::{
    CellInput, StylesBuilder, build_package_meta_files, encode_cell_xml, validate_sheet_name,
};
use crate::core::xml::write_escaped_xml;
use crate::core::zip::ZipStreamWriter;

use crate::py_encode::{
    extract_cell_input, extract_col_widths, is_mapping_obj, mapping_get_item, mapping_items,
};
use crate::py_parse::{
    ColumnSelector, HeaderConfig, cell_to_header_name, compute_projection, deduplicate_headers,
    extract_limits, open_zip_from_source, parse_columns_selector, parse_header_config,
    parse_sheet_selector, resolve_sheet,
};
use crate::py_util::{
    DatesMode, PyConstructors, PyHeaderKeys, PySstTable, map_xlsx_err, row_to_py_dict,
    row_to_py_tuple,
};

#[pyclass]
pub struct StreamReader {
    scanner: Option<SheetScanner>,
    xf_is_date: Vec<bool>,
    sst_raw: Vec<String>,
    sst_len: usize,
    sst_py: PySstTable,
    date1904: bool,
    dates_mode: DatesMode,
    include_formulas: bool,
    ctors: PyConstructors,

    columns: Option<Vec<ColumnSelector>>,
    proj_indices: Option<Vec<Option<usize>>>,
    keep_cols: Option<HashSet<usize>>,
    py_keys: Option<PyHeaderKeys>,
    need_header_row: bool,

    skip: usize,
    skipped: usize,
    limit: Option<usize>,
    emitted: usize,
    queue: VecDeque<Vec<CellVal>>,
    closed: bool,
}

unsafe impl Send for StreamReader {}
unsafe impl Sync for StreamReader {}

#[pymethods]
impl StreamReader {
    fn __iter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __enter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __exit__(
        &mut self,
        _exc_type: Option<&Bound<'_, PyAny>>,
        _exc_val: Option<&Bound<'_, PyAny>>,
        _exc_tb: Option<&Bound<'_, PyAny>>,
    ) {
        self.close();
    }

    pub fn close(&mut self) {
        self.closed = true;
        if let Some(ref mut sc) = self.scanner {
            sc.stop();
        }
        self.scanner = None;
        self.queue.clear();
    }

    fn __next__(&mut self, py: Python<'_>) -> PyResult<Option<Py<PyAny>>> {
        if self.closed {
            return Ok(None);
        }
        loop {
            if let Some(row) = self.queue.pop_front() {
                if self.need_header_row {
                    self.need_header_row = false;
                    // Build header strings from SST
                    let raw_hdrs: Vec<String> = row
                        .iter()
                        .enumerate()
                        .map(|(i, c)| {
                            cell_to_header_name(c, i, &self.sst_raw, self.date1904, self.dates_mode)
                        })
                        .collect();
                    self.sst_raw.clear();
                    self.sst_raw.shrink_to_fit();
                    let dedup = deduplicate_headers(raw_hdrs);
                    let final_hdrs = if let Some(ref cols) = self.columns {
                        let (p_names, p_idx, k_set) = compute_projection(&dedup, cols);
                        self.proj_indices = Some(p_idx);
                        self.keep_cols = Some(k_set);
                        p_names
                    } else {
                        dedup
                    };
                    self.py_keys = Some(PyHeaderKeys::build(py, &final_hdrs)?);
                    if self.limit == Some(0) {
                        self.close();
                        return Ok(None);
                    }
                    continue;
                }

                if self.skipped < self.skip {
                    self.skipped += 1;
                    continue;
                }
                if let Some(lim) = self.limit
                    && self.emitted >= lim
                {
                    self.close();
                    return Ok(None);
                }

                let item_ptr = if let Some(ref keys) = self.py_keys {
                    unsafe {
                        row_to_py_dict(
                            py,
                            &row,
                            keys,
                            self.proj_indices.as_deref(),
                            &self.sst_py,
                            self.date1904,
                            self.dates_mode,
                            &self.ctors,
                        )?
                    }
                } else {
                    unsafe {
                        row_to_py_tuple(
                            py,
                            &row,
                            self.proj_indices.as_deref(),
                            &self.sst_py,
                            self.date1904,
                            self.dates_mode,
                            &self.ctors,
                        )?
                    }
                };
                self.emitted += 1;
                if let Some(lim) = self.limit
                    && self.emitted >= lim
                {
                    self.close();
                }
                return Ok(Some(unsafe {
                    Bound::from_owned_ptr(py, item_ptr).unbind()
                }));
            }

            let Some(ref mut scanner) = self.scanner else {
                return Ok(None);
            };
            let mut batch: Vec<Vec<CellVal>> = Vec::new();
            let xf_ref = &self.xf_is_date;
            let sst_len = self.sst_len;
            let inc_f = self.include_formulas;
            let keep_ref = if self.need_header_row {
                None
            } else {
                self.keep_cols.as_ref()
            };

            let cont = py
                .detach(|| {
                    let opts = SheetScanOptions {
                        xf_is_date: xf_ref,
                        sst_len,
                        include_formulas: inc_f,
                        include_metadata: false,
                        keep_cols: keep_ref,
                    };
                    scanner.next_chunk_rows(&opts, &mut batch)
                })
                .map_err(map_xlsx_err)?;

            if !batch.is_empty() {
                self.queue.extend(batch);
            }
            if !cont {
                self.scanner = None;
                if self.queue.is_empty() {
                    return Ok(None);
                }
            }
        }
    }
}

#[pyfunction]
#[pyo3(signature = (
    source,
    is_path = false,
    sheet = None,
    header = None,
    columns = None,
    skip = 0,
    limit = None,
    dates = "date",
    formulas = false,
    limits = None,
    formula_cls = None,
    error_cls = None,
    frozendict_cls = None
))]
#[allow(clippy::too_many_arguments)]
pub fn create_stream_reader(
    py: Python<'_>,
    source: &Bound<'_, PyAny>,
    is_path: bool,
    sheet: Option<&Bound<'_, PyAny>>,
    header: Option<&Bound<'_, PyAny>>,
    columns: Option<&Bound<'_, PyAny>>,
    skip: usize,
    limit: Option<usize>,
    dates: &str,
    formulas: bool,
    limits: Option<&Bound<'_, PyAny>>,
    formula_cls: Option<&Bound<'_, PyAny>>,
    error_cls: Option<&Bound<'_, PyAny>>,
    frozendict_cls: Option<&Bound<'_, PyAny>>,
) -> PyResult<StreamReader> {
    let sec_limits = extract_limits(limits)?;
    let sheet_sel = parse_sheet_selector(sheet)?;
    let header_cfg = parse_header_config(header)?;
    let col_sel = parse_columns_selector(columns)?;
    let dates_mode = DatesMode::parse(dates)?;
    let ctors = PyConstructors::load(py, formula_cls, error_cls, frozendict_cls, None)?;
    let zip = open_zip_from_source(source, is_path, sec_limits)?;

    let (info, xf, sst) = py
        .detach(|| -> Result<_, crate::core::XlsxError> {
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
    let scanner = py
        .detach(|| SheetScanner::new(&zip, &target, false))
        .map_err(map_xlsx_err)?;

    let sst_len = sst.len();
    let sst_py = PySstTable::build(py, &sst)?;
    let sst_raw = if matches!(header_cfg, HeaderConfig::FirstRow) {
        sst
    } else {
        Vec::new()
    };

    let mut proj_indices: Option<Vec<Option<usize>>> = None;
    let mut keep_cols: Option<HashSet<usize>> = None;
    let mut py_keys: Option<PyHeaderKeys> = None;
    let need_header_row = matches!(header_cfg, HeaderConfig::FirstRow);

    if let HeaderConfig::Explicit(ref hdrs) = header_cfg {
        let final_hdrs = if let Some(ref cols) = col_sel {
            let (p_names, p_idx, k_set) = compute_projection(hdrs, cols);
            proj_indices = Some(p_idx);
            keep_cols = Some(k_set);
            p_names
        } else {
            hdrs.clone()
        };
        py_keys = Some(PyHeaderKeys::build(py, &final_hdrs)?);
    } else if matches!(header_cfg, HeaderConfig::None)
        && let Some(ref cols) = col_sel
    {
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

    Ok(StreamReader {
        scanner: Some(scanner),
        xf_is_date: xf,
        sst_raw,
        sst_len,
        sst_py,
        date1904: info.date1904,
        dates_mode,
        include_formulas: formulas,
        ctors,
        columns: col_sel,
        proj_indices,
        keep_cols,
        py_keys,
        need_header_row,
        skip,
        skipped: 0,
        limit,
        emitted: 0,
        queue: VecDeque::new(),
        closed: false,
    })
}

enum StreamSink {
    File(BufWriter<File>),
    Chunks(Arc<Mutex<Vec<u8>>>),
}

impl Write for StreamSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::File(bw) => bw.write(buf),
            Self::Chunks(chunks) => {
                let mut guard = chunks.lock().unwrap_or_else(|e| e.into_inner());
                guard.extend_from_slice(buf);
                Ok(buf.len())
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::File(bw) => bw.flush(),
            Self::Chunks(_) => Ok(()),
        }
    }
}

#[pyclass]
pub struct StreamWriter {
    zip: Option<ZipStreamWriter<StreamSink>>,
    chunk_sink: Option<Arc<Mutex<Vec<u8>>>>,
    styles: StylesBuilder,
    date1904: bool,
    sheet_names: Vec<String>,
    seen_sheet_names_lower: HashSet<String>,
    active_sheet: Option<ActiveSheetWrite>,
    xml_buf: Vec<u8>,
    closed: bool,
}

struct ActiveSheetWrite {
    row_idx: usize,
    max_cols: usize,
    header_keys: Option<Vec<String>>,
    header_pending: HeaderConfig,
    auto_filter: Option<String>,
    auto_filter_all: bool,
    merges: Vec<String>,
}

unsafe impl Send for StreamWriter {}
unsafe impl Sync for StreamWriter {}

impl StreamWriter {
    fn flush_active_sheet(&mut self) -> Result<(), crate::core::XlsxError> {
        let Some(sheet) = self.active_sheet.take() else {
            return Ok(());
        };
        self.xml_buf.extend_from_slice(b"</sheetData>");
        if let Some(ref af) = sheet.auto_filter {
            self.xml_buf.extend_from_slice(b"<autoFilter ref=\"");
            write_escaped_xml(&mut self.xml_buf, af, false);
            self.xml_buf.extend_from_slice(b"\"/>");
        } else if sheet.auto_filter_all {
            let mut ib = itoa::Buffer::new();
            self.xml_buf.extend_from_slice(b"<autoFilter ref=\"A1:");
            write_col_letters(&mut self.xml_buf, sheet.max_cols.saturating_sub(1));
            self.xml_buf
                .extend_from_slice(ib.format(sheet.row_idx.max(1)).as_bytes());
            self.xml_buf.extend_from_slice(b"\"/>");
        }
        if !sheet.merges.is_empty() {
            self.xml_buf.extend_from_slice(
                format!("<mergeCells count=\"{}\">", sheet.merges.len()).as_bytes(),
            );
            for m in &sheet.merges {
                self.xml_buf.extend_from_slice(b"<mergeCell ref=\"");
                write_escaped_xml(&mut self.xml_buf, m, false);
                self.xml_buf.extend_from_slice(b"\"/>");
            }
            self.xml_buf.extend_from_slice(b"</mergeCells>");
        }
        self.xml_buf.extend_from_slice(b"</worksheet>");

        let zip = self.zip.as_mut().unwrap();
        zip.write_stream_chunk(&self.xml_buf)?;
        self.xml_buf.clear();
        zip.end_stream_entry()?;
        Ok(())
    }

    fn write_cell_slice(&mut self, cells: &[CellInput]) -> Result<(), crate::core::XlsxError> {
        let sheet = self.active_sheet.as_mut().unwrap();
        if cells.len() > sheet.max_cols {
            sheet.max_cols = cells.len();
        }
        let mut ib = itoa::Buffer::new();
        self.xml_buf.extend_from_slice(b"<row r=\"");
        self.xml_buf
            .extend_from_slice(ib.format(sheet.row_idx + 1).as_bytes());
        self.xml_buf.extend_from_slice(b"\">");
        let mut hls = Vec::new();
        for (c, cell) in cells.iter().enumerate() {
            encode_cell_xml(
                &mut self.xml_buf,
                sheet.row_idx,
                c,
                cell,
                self.date1904,
                &mut self.styles,
                None,
                &mut hls,
            );
        }
        self.xml_buf.extend_from_slice(b"</row>");
        sheet.row_idx += 1;

        if self.xml_buf.len() >= 256 * 1024 {
            let zip = self.zip.as_mut().unwrap();
            zip.write_stream_chunk(&self.xml_buf)?;
            self.xml_buf.clear();
        }
        Ok(())
    }
}

#[pymethods]
impl StreamWriter {
    #[new]
    #[pyo3(signature = (path = None, compression_level = 1, date1904 = false, force_zip64 = false))]
    fn new(
        path: Option<&str>,
        compression_level: u32,
        date1904: bool,
        force_zip64: bool,
    ) -> PyResult<Self> {
        let (sink, chunk_sink) = match path {
            Some(p) => {
                let file = File::create(p)?;
                (
                    StreamSink::File(BufWriter::with_capacity(256 * 1024, file)),
                    None,
                )
            }
            None => {
                let shared = Arc::new(Mutex::new(Vec::with_capacity(64 * 1024)));
                (StreamSink::Chunks(Arc::clone(&shared)), Some(shared))
            }
        };
        Ok(Self {
            zip: Some(ZipStreamWriter::new(sink, compression_level, force_zip64)),
            chunk_sink,
            styles: StylesBuilder::new(),
            date1904,
            sheet_names: Vec::new(),
            seen_sheet_names_lower: HashSet::new(),
            active_sheet: None,
            xml_buf: Vec::with_capacity(256 * 1024),
            closed: false,
        })
    }

    pub fn drain_bytes<'py>(&mut self, py: Python<'py>) -> Bound<'py, PyBytes> {
        if let Some(ref sink) = self.chunk_sink {
            let mut guard = sink.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.is_empty() {
                let out = PyBytes::new(py, &guard);
                guard.clear();
                return out;
            }
        }
        PyBytes::new(py, &[])
    }

    fn __enter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __exit__(
        &mut self,
        py: Python<'_>,
        _exc_type: Option<&Bound<'_, PyAny>>,
        _exc_val: Option<&Bound<'_, PyAny>>,
        _exc_tb: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<()> {
        if !self.closed {
            self.close(py)?;
        }
        Ok(())
    }

    #[pyo3(signature = (name = "Sheet1", header = None, freeze_pane = None, auto_filter = None, merges = None, col_widths = None))]
    #[allow(clippy::too_many_arguments)]
    pub fn begin_sheet(
        &mut self,
        py: Python<'_>,
        name: &str,
        header: Option<&Bound<'_, PyAny>>,
        freeze_pane: Option<(usize, usize)>,
        auto_filter: Option<&Bound<'_, PyAny>>,
        merges: Option<Vec<String>>,
        col_widths: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<()> {
        validate_sheet_name(name, &mut self.seen_sheet_names_lower).map_err(map_xlsx_err)?;
        let header_cfg = parse_header_config(header)?;
        let extracted_col_widths = extract_col_widths(col_widths)?;
        let (af, af_all) = if let Some(a) = auto_filter {
            if a.is_none() {
                (None, false)
            } else if let Ok(b) = a.extract::<bool>() {
                (None, b)
            } else {
                (Some(a.extract::<String>()?), false)
            }
        } else {
            (None, false)
        };

        let sheet_idx = self.sheet_names.len() + 1;
        self.sheet_names.push(name.to_owned());

        py.detach(|| -> Result<(), crate::core::XlsxError> {
            self.flush_active_sheet()?;
            let zip = self.zip.as_mut().unwrap();
            zip.begin_stream_entry(&format!("xl/worksheets/sheet{sheet_idx}.xml"))?;
            self.xml_buf.clear();
            self.xml_buf.extend_from_slice(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">");
            if let Some((fy, fx)) = freeze_pane
                && (fy > 0 || fx > 0)
            {
                self.xml_buf
                    .extend_from_slice(b"<sheetViews><sheetView workbookViewId=\"0\"><pane");
                if fx > 0 {
                    self.xml_buf
                        .extend_from_slice(format!(" xSplit=\"{fx}\"").as_bytes());
                }
                if fy > 0 {
                    self.xml_buf
                        .extend_from_slice(format!(" ySplit=\"{fy}\"").as_bytes());
                }
                self.xml_buf.extend_from_slice(b" topLeftCell=\"");
                write_cell_ref(&mut self.xml_buf, fy, fx);
                self.xml_buf
                    .extend_from_slice(b"\" state=\"frozen\"/></sheetView></sheetViews>");
            }
            if !extracted_col_widths.is_empty() {
                self.xml_buf.extend_from_slice(b"<cols>");
                for cw in &extracted_col_widths {
                    self.xml_buf.extend_from_slice(
                        format!(
                            "<col min=\"{}\" max=\"{}\" width=\"{}\" customWidth=\"1\"/>",
                            cw.min, cw.max, cw.width
                        )
                        .as_bytes(),
                    );
                }
                self.xml_buf.extend_from_slice(b"</cols>");
            }
            self.xml_buf.extend_from_slice(b"<sheetData>");
            Ok(())
        })
        .map_err(map_xlsx_err)?;

        let explicit = match &header_cfg {
            HeaderConfig::Explicit(h) => Some(h.clone()),
            _ => None,
        };
        self.active_sheet = Some(ActiveSheetWrite {
            row_idx: 0,
            max_cols: 0,
            header_keys: explicit.clone(),
            header_pending: header_cfg,
            auto_filter: af,
            auto_filter_all: af_all,
            merges: merges.unwrap_or_default(),
        });

        if let Some(hdrs) = explicit {
            let cells: Vec<CellInput> = hdrs.into_iter().map(CellInput::Str).collect();
            self.write_cell_slice(&cells).map_err(map_xlsx_err)?;
        }
        Ok(())
    }

    pub fn write_row(&mut self, py: Python<'_>, row: &Bound<'_, PyAny>) -> PyResult<()> {
        if self.active_sheet.is_none() {
            self.begin_sheet(py, "Sheet1", None, None, None, None, None)?;
        }
        let cells: Vec<CellInput> = if is_mapping_obj(row) {
            let sheet = self.active_sheet.as_mut().unwrap();
            let emit_hdr = if sheet.header_keys.is_none() {
                let mut keys = Vec::new();
                for (k, _) in mapping_items(row)? {
                    keys.push(k.extract::<String>()?);
                }
                if keys.is_empty() {
                    return Ok(());
                }
                let do_emit = !matches!(sheet.header_pending, HeaderConfig::None);
                sheet.header_keys = Some(keys);
                do_emit
            } else {
                false
            };
            if emit_hdr {
                let hdr_cells: Vec<CellInput> = sheet
                    .header_keys
                    .as_ref()
                    .unwrap()
                    .iter()
                    .cloned()
                    .map(CellInput::Str)
                    .collect();
                self.write_cell_slice(&hdr_cells).map_err(map_xlsx_err)?;
            }
            let keys = self
                .active_sheet
                .as_ref()
                .unwrap()
                .header_keys
                .as_ref()
                .unwrap();
            let mut out = Vec::with_capacity(keys.len());
            for k in keys {
                if let Some(v) = mapping_get_item(row, py, k)? {
                    out.push(extract_cell_input(&v)?);
                } else {
                    out.push(CellInput::Null);
                }
            }
            out
        } else {
            let mut out = Vec::new();
            for item in row.try_iter()? {
                out.push(extract_cell_input(&item?)?);
            }
            out
        };

        py.detach(|| self.write_cell_slice(&cells))
            .map_err(map_xlsx_err)
    }

    pub fn write_rows(&mut self, py: Python<'_>, rows: &Bound<'_, PyAny>) -> PyResult<()> {
        if self.active_sheet.is_none() {
            self.begin_sheet(py, "Sheet1", None, None, None, None, None)?;
        }
        // Batch rows into Rust Vecs bounded by rows or cell count so GIL is released while compressing XML!
        let mut batch: Vec<Vec<CellInput>> = Vec::with_capacity(256);
        let mut batch_cells = 0usize;
        for item in rows.try_iter()? {
            let row = item?;
            let cells = if is_mapping_obj(&row) {
                let sheet = self.active_sheet.as_mut().unwrap();
                let emit_hdr = if sheet.header_keys.is_none() {
                    let mut keys = Vec::new();
                    for (k, _) in mapping_items(&row)? {
                        keys.push(k.extract::<String>()?);
                    }
                    if keys.is_empty() {
                        continue;
                    }
                    let do_emit = !matches!(sheet.header_pending, HeaderConfig::None);
                    sheet.header_keys = Some(keys);
                    do_emit
                } else {
                    false
                };
                if emit_hdr {
                    let hdr_cells: Vec<CellInput> = sheet
                        .header_keys
                        .as_ref()
                        .unwrap()
                        .iter()
                        .cloned()
                        .map(CellInput::Str)
                        .collect();
                    batch_cells += hdr_cells.len();
                    batch.push(hdr_cells);
                }
                let keys = self
                    .active_sheet
                    .as_ref()
                    .unwrap()
                    .header_keys
                    .as_ref()
                    .unwrap();
                let mut out = Vec::with_capacity(keys.len());
                for k in keys {
                    if let Some(v) = mapping_get_item(&row, py, k)? {
                        out.push(extract_cell_input(&v)?);
                    } else {
                        out.push(CellInput::Null);
                    }
                }
                out
            } else {
                let mut out = Vec::new();
                for cell in row.try_iter()? {
                    out.push(extract_cell_input(&cell?)?);
                }
                out
            };
            batch_cells += cells.len();
            batch.push(cells);
            if batch.len() >= 4096 || batch_cells >= 65_536 {
                let drain_batch = std::mem::take(&mut batch);
                batch_cells = 0;
                py.detach(|| -> Result<(), crate::core::XlsxError> {
                    for r in &drain_batch {
                        self.write_cell_slice(r)?;
                    }
                    Ok(())
                })
                .map_err(map_xlsx_err)?;
            }
        }
        if !batch.is_empty() {
            py.detach(|| -> Result<(), crate::core::XlsxError> {
                for r in &batch {
                    self.write_cell_slice(r)?;
                }
                Ok(())
            })
            .map_err(map_xlsx_err)?;
        }
        Ok(())
    }

    pub fn close(&mut self, py: Python<'_>) -> PyResult<()> {
        if self.closed {
            return Ok(());
        }
        self.closed = true;
        if self.sheet_names.is_empty() {
            self.begin_sheet(py, "Sheet1", None, None, None, None, None)?;
        }
        py.detach(|| -> Result<(), crate::core::XlsxError> {
            self.flush_active_sheet()?;
            let mut zip = self.zip.take().unwrap();
            let hls: Vec<Vec<(String, String)>> = vec![Vec::new(); self.sheet_names.len()];
            let meta = build_package_meta_files(&self.sheet_names, false, self.date1904, &hls);
            for (p, data) in meta {
                zip.write_entry(&p, &data)?;
            }
            zip.write_entry("xl/styles.xml", &self.styles.build_xml())?;
            zip.finish()?;
            Ok(())
        })
        .map_err(map_xlsx_err)
    }
}
