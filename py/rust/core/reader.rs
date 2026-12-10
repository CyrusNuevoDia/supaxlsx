use std::collections::{HashMap, HashSet};

use memchr::{memchr, memrchr};

use super::XlsxError;
use super::ooxml::{
    ColWidthInfo, HyperlinkInfo, SheetMetadata, parse_attrs_map, parse_cell_ref_bytes,
    parse_cell_ref_strict, parse_range_ref, scan_simple_xml, write_col_letters,
};
use super::simd_xml::parse_number_fast;
use super::xml::{
    decode_excel_escapes, decode_xml_entities, decode_xml_text, find_tag_end, strip_ns_prefix,
    validate_no_dtd,
};
use super::zip::{OwnedEntryReader, OwnedZipArchive};

#[derive(Clone, Debug)]
pub enum CellVal {
    Null,
    Int(i64),
    Float(f64),
    Bool(bool),
    Str(String),
    SstIdx(usize),
    DateSerial(f64),
    IsoDate(String),
    Error(String),
    Formula { formula: String, val: Box<CellVal> },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CellType {
    Num,
    Sst,
    Bool,
    Err,
    Str,
    InlineStr,
    IsoDate,
}

#[derive(Clone)]
struct SharedFormulaDef {
    formula: String,
    master_row: usize,
    master_col: usize,
}

#[inline]
fn parse_fast_uint(b: &[u8]) -> usize {
    let mut val = 0usize;
    for &c in b {
        if c.is_ascii_digit() {
            val = val.saturating_mul(10).saturating_add((c - b'0') as usize);
        } else {
            break;
        }
    }
    val
}

#[inline]
fn parse_strict_row_uint(b: &[u8]) -> Result<usize, XlsxError> {
    let s = b.trim_ascii();
    if s.is_empty() {
        return Err(XlsxError::Format("Empty row index".to_owned()));
    }
    let mut val = 0usize;
    for &c in s {
        if !c.is_ascii_digit() {
            return Err(XlsxError::Format(format!(
                "Invalid row index: {}",
                String::from_utf8_lossy(b)
            )));
        }
        val = val.saturating_mul(10).saturating_add((c - b'0') as usize);
    }
    if val == 0 || val > 1_048_576 {
        return Err(XlsxError::Format(format!("Row index out of bounds: {val}")));
    }
    Ok(val - 1)
}

#[inline]
fn parse_number_bytes(b: &[u8]) -> Option<CellVal> {
    parse_number_fast(b)
}

fn shift_shared_formula(formula: &str, d_row: isize, d_col: isize) -> String {
    if d_row == 0 && d_col == 0 {
        return formula.to_owned();
    }
    let bytes = formula.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 8);
    let mut i = 0usize;
    while i < len {
        let ch = bytes[i];
        if ch == b'"' {
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'"' {
                    i += 1;
                    if i < len && bytes[i] == b'"' {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            out.push_str(&formula[start..i]);
            continue;
        }
        if ch == b'\'' {
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\'' {
                    i += 1;
                    if i < len && bytes[i] == b'\'' {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            out.push_str(&formula[start..i]);
            continue;
        }
        let prev = if i > 0 { bytes[i - 1] } else { 0 };
        let prev_ident = prev.is_ascii_alphanumeric() || prev == b'_';
        if !prev_ident && (ch == b'$' || ch.is_ascii_alphabetic()) {
            let mut j = i;
            let col_abs = bytes[j] == b'$';
            if col_abs {
                j += 1;
            }
            let col_start = j;
            while j < len && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            let col_len = j - col_start;
            if (1..=3).contains(&col_len) && j < len {
                let row_abs = bytes[j] == b'$';
                if row_abs {
                    j += 1;
                }
                let row_start = j;
                while j < len && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                let row_len = j - row_start;
                let next = if j < len { bytes[j] } else { 0 };
                let is_non_ref =
                    next == b'(' || next == b'!' || next.is_ascii_alphabetic() || next == b'_';
                if row_len >= 1 && !is_non_ref {
                    let (_, col_idx) = parse_cell_ref_bytes(&bytes[col_start..j]);
                    if let Ok(row_num) = formula[row_start..j].parse::<isize>()
                        && col_idx < 16_384
                        && (1..=1_048_576).contains(&row_num)
                    {
                        let shifted_col = if col_abs {
                            Some(col_idx)
                        } else {
                            let nc = (col_idx as isize) + d_col;
                            if !(0..16_384).contains(&nc) {
                                None
                            } else {
                                Some(nc as usize)
                            }
                        };
                        let shifted_row = if row_abs {
                            Some(row_num)
                        } else {
                            let nr = row_num + d_row;
                            if !(1..=1_048_576).contains(&nr) {
                                None
                            } else {
                                Some(nr)
                            }
                        };
                        let (Some(sc), Some(sr)) = (shifted_col, shifted_row) else {
                            out.push_str("#REF!");
                            i = j;
                            continue;
                        };
                        if col_abs {
                            out.push('$');
                            out.push_str(&formula[col_start..col_start + col_len]);
                        } else {
                            let mut tmp = Vec::with_capacity(4);
                            write_col_letters(&mut tmp, sc);
                            out.push_str(std::str::from_utf8(&tmp).unwrap_or("A"));
                        }
                        if row_abs {
                            out.push('$');
                            out.push_str(&formula[row_start..j]);
                        } else {
                            let mut itoa_buf = itoa::Buffer::new();
                            out.push_str(itoa_buf.format(sr));
                        }
                        i = j;
                        continue;
                    }
                }
            }
        }
        let ch_char = formula[i..].chars().next().unwrap();
        out.push(ch_char);
        i += ch_char.len_utf8();
    }
    out
}

pub struct SheetScanOptions<'a> {
    pub xf_is_date: &'a [bool],
    pub sst_len: usize,
    pub include_formulas: bool,
    pub include_metadata: bool,
    pub keep_cols: Option<&'a HashSet<usize>>,
}

pub struct SheetScanner {
    reader: OwnedEntryReader,
    carry: Vec<u8>,
    read_buf: Vec<u8>,
    done_reading: bool,
    stopped: bool,

    in_sheet_data: bool,
    in_row: bool,
    current_row_idx: usize,
    first_row_seen: bool,
    row_cells: Vec<CellVal>,
    row_max_col: isize,
    row_has_non_null: bool,

    in_cell: bool,
    cell_col: isize,
    cell_type: CellType,
    cell_style: usize,
    skip_cell: bool,
    skip_cell_non_null: bool,

    in_v: bool,
    in_t: bool,
    in_f: bool,
    phonetic_depth: usize,
    v_buf: Vec<u8>,
    v_str: String,
    v_use_str: bool,
    t_str: String,
    f_str: String,
    f_type: String,
    f_si: String,
    has_formula: bool,
    shared_formulas: HashMap<String, SharedFormulaDef>,

    pub metadata: SheetMetadata,
    pub last_row_indices: Vec<usize>,
    hyperlink_rels: HashMap<String, String>,
    in_cols: bool,
}

impl SheetScanner {
    pub fn new(
        zip: &OwnedZipArchive,
        target: &str,
        include_metadata: bool,
    ) -> Result<Self, XlsxError> {
        let reader = zip
            .open_entry_reader(target)?
            .ok_or_else(|| XlsxError::Format(format!("Missing worksheet entry: {target}")))?;
        let mut hyperlink_rels = HashMap::new();
        if include_metadata {
            let rels_path = match target.rfind('/') {
                Some(idx) => format!("{}/_rels/{}.rels", &target[..idx], &target[idx + 1..]),
                None => format!("_rels/{target}.rels"),
            };
            if let Some(rels_bytes) = zip.read_entry(&rels_path)? {
                scan_simple_xml(&rels_bytes, |name, attrs, _| {
                    if name == "Relationship" {
                        let mut id = "";
                        let mut tgt = "";
                        for (k, v) in attrs {
                            if k == "Id" {
                                id = v;
                            } else if k == "Target" {
                                tgt = v;
                            }
                        }
                        if !id.is_empty() && !tgt.is_empty() {
                            hyperlink_rels.insert(id.to_owned(), tgt.to_owned());
                        }
                    }
                    Ok(())
                })?;
            }
        }
        Ok(Self {
            reader,
            carry: Vec::with_capacity(256 * 1024),
            read_buf: vec![0u8; 256 * 1024],
            done_reading: false,
            stopped: false,
            in_sheet_data: false,
            in_row: false,
            current_row_idx: 0,
            first_row_seen: false,
            row_cells: Vec::with_capacity(32),
            row_max_col: -1,
            row_has_non_null: false,
            in_cell: false,
            cell_col: -1,
            cell_type: CellType::Num,
            cell_style: 0,
            skip_cell: false,
            skip_cell_non_null: false,
            in_v: false,
            in_t: false,
            in_f: false,
            phonetic_depth: 0,
            v_buf: Vec::with_capacity(64),
            v_str: String::new(),
            v_use_str: false,
            t_str: String::new(),
            f_str: String::new(),
            f_type: String::new(),
            f_si: String::new(),
            has_formula: false,
            shared_formulas: HashMap::new(),
            metadata: SheetMetadata::default(),
            last_row_indices: Vec::new(),
            hyperlink_rels,
            in_cols: false,
        })
    }

    pub fn stop(&mut self) {
        self.stopped = true;
    }

    /// Read and parse one chunk into `out_rows`. Returns `Ok(false)` at EOF or stop.
    pub fn next_chunk_rows(
        &mut self,
        opts: &SheetScanOptions<'_>,
        out_rows: &mut Vec<Vec<CellVal>>,
    ) -> Result<bool, XlsxError> {
        self.last_row_indices.clear();
        if self.stopped || self.done_reading {
            return Ok(false);
        }
        let n = self.reader.read_chunk(&mut self.read_buf)?;
        if n == 0 {
            self.done_reading = true;
            for &b in &self.carry {
                if b > 32 {
                    return Err(XlsxError::Format(
                        "Truncated XML at end of worksheet".to_owned(),
                    ));
                }
            }
            self.carry.clear();
            return Ok(false);
        }

        self.carry.extend_from_slice(&self.read_buf[..n]);
        let consumed = self.scan_carry(opts, out_rows)?;
        if consumed > 0 {
            self.carry.drain(..consumed);
        }
        Ok(!self.stopped)
    }

    fn scan_carry(
        &mut self,
        opts: &SheetScanOptions<'_>,
        out_rows: &mut Vec<Vec<CellVal>>,
    ) -> Result<usize, XlsxError> {
        let len = self.carry.len();
        let mut pos = 0usize;

        while pos < len && !self.stopped {
            let Some(rel_lt) = memchr(b'<', &self.carry[pos..]) else {
                break;
            };
            let lt = pos + rel_lt;
            if lt > pos {
                let slice = &self.carry[pos..lt];
                if !self.skip_cell {
                    if self.in_v {
                        if self.v_use_str {
                            let s = std::str::from_utf8(slice).map_err(|_| {
                                XlsxError::Security(
                                    "Invalid UTF-8 byte sequence in worksheet XML".to_owned(),
                                )
                            })?;
                            let dec = decode_xml_entities(s)?;
                            self.v_str.push_str(&dec);
                        } else {
                            self.v_buf.extend_from_slice(slice);
                        }
                    } else if self.in_t && self.phonetic_depth == 0 {
                        let s = std::str::from_utf8(slice).map_err(|_| {
                            XlsxError::Security(
                                "Invalid UTF-8 byte sequence in worksheet XML".to_owned(),
                            )
                        })?;
                        let dec = decode_xml_entities(s)?;
                        self.t_str.push_str(&dec);
                    } else if self.in_f {
                        let s = std::str::from_utf8(slice).map_err(|_| {
                            XlsxError::Security("Invalid UTF-8 byte sequence in formula".to_owned())
                        })?;
                        let dec = decode_xml_entities(s)?;
                        self.f_str.push_str(&dec);
                    }
                } else if self.in_v {
                    if matches!(self.cell_type, CellType::Str | CellType::Err)
                        || slice.iter().any(|&b| b > 32)
                    {
                        self.skip_cell_non_null = true;
                    }
                } else if ((self.in_t && self.phonetic_depth == 0)
                    || (self.in_f && opts.include_formulas))
                    && !slice.is_empty()
                {
                    self.skip_cell_non_null = true;
                }
            }

            if lt + 1 >= len {
                pos = lt;
                break;
            }

            let next = self.carry[lt + 1];
            if next == b'!' {
                validate_no_dtd(&self.carry, lt + 2)?;
                if lt + 4 <= len && &self.carry[lt + 2..lt + 4] == b"--" {
                    if let Some(end) = self.carry[lt + 4..].windows(3).position(|w| w == b"-->") {
                        pos = lt + 4 + end + 3;
                        continue;
                    }
                    pos = lt;
                    break;
                }
                if lt + 9 <= len && &self.carry[lt + 2..lt + 9] == b"[CDATA[" {
                    if let Some(end) = self.carry[lt + 9..].windows(3).position(|w| w == b"]]>") {
                        let txt = std::str::from_utf8(&self.carry[lt + 9..lt + 9 + end]).map_err(
                            |_| XlsxError::Security("Invalid UTF-8 in CDATA".to_owned()),
                        )?;
                        if !self.skip_cell {
                            if self.in_v {
                                if !self.v_use_str {
                                    if !self.v_buf.is_empty() {
                                        let prev = decode_xml_text(&self.v_buf, false)?;
                                        self.v_str.push_str(&prev);
                                        self.v_buf.clear();
                                    }
                                    self.v_use_str = true;
                                }
                                self.v_str.push_str(txt);
                            } else if self.in_t && self.phonetic_depth == 0 {
                                self.t_str.push_str(txt);
                            } else if self.in_f {
                                self.f_str.push_str(txt);
                            }
                        } else if (self.in_v
                            || (self.in_t && self.phonetic_depth == 0)
                            || (self.in_f && opts.include_formulas))
                            && !txt.is_empty()
                        {
                            self.skip_cell_non_null = true;
                        }
                        pos = lt + 9 + end + 3;
                        continue;
                    }
                    pos = lt;
                    break;
                }
                if lt + 9 > len {
                    pos = lt;
                    break;
                }
                return Err(XlsxError::Security(
                    "Unsupported XML declaration starting with <!".to_owned(),
                ));
            }

            if next == b'?' {
                if let Some(end) = self.carry[lt + 2..].windows(2).position(|w| w == b"?>") {
                    pos = lt + 2 + end + 2;
                    continue;
                }
                pos = lt;
                break;
            }

            let Some(gt) = find_tag_end(&self.carry, lt + 1) else {
                pos = lt;
                break;
            };

            if next == b'/' {
                let mut n_start = lt + 2;
                while n_start < gt && self.carry[n_start] <= 32 {
                    n_start += 1;
                }
                let mut n_end = gt;
                while n_end > n_start && self.carry[n_end - 1] <= 32 {
                    n_end -= 1;
                }
                let tag = strip_ns_prefix(&self.carry[n_start..n_end]);
                if self.in_sheet_data {
                    if tag == b"v" {
                        self.in_v = false;
                    } else if tag == b"t" {
                        self.in_t = false;
                    } else if tag == b"f" {
                        self.in_f = false;
                    } else if tag == b"c" {
                        if self.in_cell {
                            self.finalize_cell(opts)?;
                            self.in_cell = false;
                        }
                    } else if tag == b"row" {
                        if self.in_row {
                            self.flush_row(out_rows);
                            self.in_row = false;
                        }
                    } else if tag == b"rPh" {
                        self.phonetic_depth = self.phonetic_depth.saturating_sub(1);
                    } else if tag == b"sheetData" {
                        self.in_sheet_data = false;
                    }
                } else if self.in_cols && tag == b"cols" {
                    self.in_cols = false;
                }
            } else {
                let self_closing = self.carry[gt - 1] == b'/';
                let content_end = if self_closing { gt - 1 } else { gt };
                let n_start = lt + 1;
                let mut n_end = n_start;
                while n_end < content_end && self.carry[n_end] > 32 {
                    n_end += 1;
                }
                let tag = strip_ns_prefix(&self.carry[n_start..n_end]);
                if self.in_sheet_data {
                    if tag == b"c" {
                        self.open_cell(n_end, content_end, self_closing, opts)?;
                        if !self_closing
                            && !self.skip_cell
                            && self.cell_type != CellType::InlineStr
                            && !opts.include_formulas
                            && gt + 4 <= len
                            && &self.carry[gt + 1..gt + 4] == b"<v>"
                            && let Some(rel_close_lt) = memchr(b'<', &self.carry[gt + 4..])
                        {
                            let close_lt = gt + 4 + rel_close_lt;
                            if close_lt + 8 <= len
                                && &self.carry[close_lt..close_lt + 8] == b"</v></c>"
                            {
                                let val = parse_typed_v_bytes(
                                    self.cell_type,
                                    self.cell_style,
                                    &self.carry[gt + 4..close_lt],
                                    opts.xf_is_date,
                                    opts.sst_len,
                                )?;
                                self.record_cell_val(val);
                                self.in_cell = false;
                                pos = close_lt + 8;
                                continue;
                            }
                        }
                    } else if tag == b"v" {
                        if self.in_cell {
                            if self.skip_cell {
                                if !self_closing {
                                    self.in_v = true;
                                }
                                if matches!(self.cell_type, CellType::Str | CellType::Err) {
                                    self.skip_cell_non_null = true;
                                }
                            } else if !self_closing {
                                // Fast single-tag lookahead when </v> sits right after <v> in carry!
                                if let Some(rel_close_lt) = memchr(b'<', &self.carry[gt + 1..]) {
                                    let close_lt = gt + 1 + rel_close_lt;
                                    if close_lt + 4 <= len
                                        && self.carry[close_lt + 1] == b'/'
                                        && self.carry[close_lt + 2] == b'v'
                                        && self.carry[close_lt + 3] == b'>'
                                    {
                                        self.v_buf.clear();
                                        self.v_str.clear();
                                        self.v_use_str = false;
                                        self.v_buf.extend_from_slice(&self.carry[gt + 1..close_lt]);
                                        self.in_v = false;
                                        pos = close_lt + 4;
                                        continue;
                                    }
                                }
                                self.in_v = true;
                                self.v_buf.clear();
                                self.v_str.clear();
                                self.v_use_str = false;
                            }
                        }
                    } else if tag == b"t" {
                        if self.in_cell {
                            if self.skip_cell {
                                if !self_closing {
                                    self.in_t = true;
                                }
                                if self.cell_type == CellType::InlineStr && self.phonetic_depth == 0
                                {
                                    self.skip_cell_non_null = true;
                                }
                            } else if !self_closing {
                                self.in_t = true;
                            }
                        }
                    } else if tag == b"f" {
                        if self.in_cell && opts.include_formulas {
                            if self.skip_cell {
                                self.skip_cell_non_null = true;
                                if !self_closing {
                                    self.in_f = true;
                                }
                            } else {
                                self.open_formula(n_end, content_end, self_closing)?;
                            }
                        }
                    } else if tag == b"row" {
                        self.open_row(n_end, content_end, self_closing, out_rows)?;
                    } else if tag == b"rPh" && !self_closing {
                        self.phonetic_depth += 1;
                    }
                } else if tag == b"sheetData" {
                    if !self_closing {
                        self.in_sheet_data = true;
                    }
                } else if opts.include_metadata {
                    let mut tag_buf = [0u8; 32];
                    let tlen = tag.len().min(32);
                    tag_buf[..tlen].copy_from_slice(&tag[..tlen]);
                    self.handle_metadata_tag(&tag_buf[..tlen], n_end, content_end, self_closing)?;
                }
            }

            pos = gt + 1;
        }
        Ok(pos)
    }

    fn handle_metadata_tag(
        &mut self,
        tag: &[u8],
        attr_start: usize,
        attr_end: usize,
        self_closing: bool,
    ) -> Result<(), XlsxError> {
        if tag == b"cols" {
            if !self_closing {
                self.in_cols = true;
            }
            return Ok(());
        }
        let slice = &self.carry[attr_start..attr_end];
        if self.in_cols && tag == b"col" {
            let attrs = parse_attrs_map(slice)?;
            let mut min = 1u32;
            let mut max = 1u32;
            let mut width = 0.0f64;
            let mut custom = false;
            for (k, v) in attrs {
                if k == "min" {
                    min = v.parse().unwrap_or(1);
                } else if k == "max" {
                    max = v.parse().unwrap_or(min);
                } else if k == "width" {
                    width = v.parse().unwrap_or(0.0);
                } else if k == "customWidth" {
                    custom = v == "1" || v == "true";
                }
            }
            if width > 0.0 {
                self.metadata.col_widths.push(ColWidthInfo {
                    min,
                    max,
                    width,
                    custom_width: custom,
                });
            }
        } else if tag == b"pane" {
            let attrs = parse_attrs_map(slice)?;
            let mut y = 0usize;
            let mut x = 0usize;
            for (k, v) in attrs {
                if k == "ySplit" {
                    y = v.parse().unwrap_or(0);
                } else if k == "xSplit" {
                    x = v.parse().unwrap_or(0);
                }
            }
            if x > 0 || y > 0 {
                self.metadata.freeze_pane = Some((y, x));
            }
        } else if tag == b"autoFilter" {
            for (k, v) in parse_attrs_map(slice)? {
                if k == "ref" {
                    self.metadata.auto_filter = Some(v);
                }
            }
        } else if tag == b"mergeCell" {
            for (k, v) in parse_attrs_map(slice)? {
                if k == "ref" {
                    self.metadata.merges.push(parse_range_ref(&v));
                }
            }
        } else if tag == b"hyperlink" {
            let attrs = parse_attrs_map(slice)?;
            let mut ref_str = String::new();
            let mut r_id = String::new();
            let mut location = String::new();
            let mut display = None;
            let mut tooltip = None;
            for (k, v) in attrs {
                if k == "ref" {
                    ref_str = v;
                } else if k == "id" {
                    r_id = v;
                } else if k == "location" {
                    location = v;
                } else if k == "display" {
                    display = Some(v);
                } else if k == "tooltip" {
                    tooltip = Some(v);
                }
            }
            if !ref_str.is_empty() {
                let (row, col) = parse_cell_ref_bytes(ref_str.as_bytes());
                let target = if let Some(t) = self.hyperlink_rels.get(&r_id) {
                    t.clone()
                } else if !location.is_empty() {
                    format!("#{location}")
                } else {
                    String::new()
                };
                self.metadata.hyperlinks.push(HyperlinkInfo {
                    ref_str,
                    row,
                    col,
                    target,
                    display,
                    tooltip,
                });
            }
        }
        Ok(())
    }

    fn recompute_row_max_col(&mut self) {
        let mut mc = self.row_max_col;
        while mc >= 0 {
            let idx = mc as usize;
            if idx < self.row_cells.len() && !matches!(self.row_cells[idx], CellVal::Null) {
                break;
            }
            mc -= 1;
        }
        self.row_max_col = mc;
    }

    fn open_row(
        &mut self,
        attr_start: usize,
        attr_end: usize,
        self_closing: bool,
        out_rows: &mut Vec<Vec<CellVal>>,
    ) -> Result<(), XlsxError> {
        let mut r_val: Option<usize> = None;
        let b = &self.carry;
        let mut i = attr_start;
        while i < attr_end {
            while i < attr_end && b[i] <= 32 {
                i += 1;
            }
            if i >= attr_end {
                break;
            }
            let k_start = i;
            while i < attr_end && b[i] != b'=' && b[i] > 32 {
                i += 1;
            }
            let k_end = i;
            while i < attr_end && b[i] <= 32 {
                i += 1;
            }
            if i >= attr_end || b[i] != b'=' {
                continue;
            }
            i += 1;
            while i < attr_end && b[i] <= 32 {
                i += 1;
            }
            if i >= attr_end {
                break;
            }
            let q = b[i];
            i += 1;
            let v_start = i;
            let Some(rel_end) = memchr(q, &b[v_start..attr_end]) else {
                break;
            };
            let v_end = v_start + rel_end;
            if k_end - k_start == 1 && b[k_start] == b'r' {
                r_val = Some(parse_strict_row_uint(&b[v_start..v_end])?);
            }
            i = v_end + 1;
        }

        if let Some(rv) = r_val {
            self.current_row_idx = rv;
        } else if self.first_row_seen {
            let next_row = self.current_row_idx + 1;
            if next_row >= 1_048_576 {
                return Err(XlsxError::Format("Row index out of bounds".to_owned()));
            }
            self.current_row_idx = next_row;
        } else {
            self.current_row_idx = 0;
        }
        self.first_row_seen = true;
        self.row_max_col = -1;
        self.row_has_non_null = false;
        self.cell_col = -1;
        self.row_cells.clear();
        if self_closing {
            self.flush_row(out_rows);
        } else {
            self.in_row = true;
        }
        Ok(())
    }

    fn open_cell(
        &mut self,
        attr_start: usize,
        attr_end: usize,
        self_closing: bool,
        opts: &SheetScanOptions<'_>,
    ) -> Result<(), XlsxError> {
        let mut cell_type = CellType::Num;
        let mut style_idx = 0usize;
        let mut col_idx: Option<usize> = None;

        let b = &self.carry;
        let mut i = attr_start;
        while i < attr_end {
            while i < attr_end && b[i] <= 32 {
                i += 1;
            }
            if i >= attr_end {
                break;
            }
            let k_start = i;
            while i < attr_end && b[i] != b'=' && b[i] > 32 {
                i += 1;
            }
            let k_end = i;
            while i < attr_end && b[i] <= 32 {
                i += 1;
            }
            if i >= attr_end || b[i] != b'=' {
                continue;
            }
            i += 1;
            while i < attr_end && b[i] <= 32 {
                i += 1;
            }
            if i >= attr_end {
                break;
            }
            let q = b[i];
            i += 1;
            let v_start = i;
            let Some(rel_end) = memchr(q, &b[v_start..attr_end]) else {
                break;
            };
            let v_end = v_start + rel_end;
            if k_end - k_start == 1 {
                match b[k_start] {
                    b'r' => {
                        col_idx = Some(parse_cell_ref_strict(&b[v_start..v_end])?.1);
                    }
                    b's' => {
                        style_idx = parse_fast_uint(&b[v_start..v_end]);
                    }
                    b't' => {
                        let vt = &b[v_start..v_end];
                        cell_type = match vt {
                            b"s" => CellType::Sst,
                            b"b" => CellType::Bool,
                            b"e" => CellType::Err,
                            b"d" => CellType::IsoDate,
                            b"str" => CellType::Str,
                            b"inlineStr" => CellType::InlineStr,
                            _ => CellType::Num,
                        };
                    }
                    _ => {}
                }
            }
            i = v_end + 1;
        }

        let col = match col_idx {
            Some(c) => c,
            None => {
                let next_c = self.cell_col + 1;
                if !(0..16_384).contains(&next_c) {
                    return Err(XlsxError::Format(
                        "Cell column index exceeds Excel limit".to_owned(),
                    ));
                }
                next_c as usize
            }
        };
        self.cell_col = col as isize;
        self.cell_type = cell_type;
        self.cell_style = style_idx;
        self.v_buf.clear();
        self.v_str.clear();
        self.v_use_str = false;
        self.t_str.clear();
        self.f_str.clear();
        self.f_type.clear();
        self.f_si.clear();
        self.has_formula = false;
        self.in_v = false;
        self.in_t = false;
        self.in_f = false;
        self.phonetic_depth = 0;
        self.skip_cell_non_null = false;

        self.skip_cell = opts.keep_cols.is_some_and(|keep| !keep.contains(&col));

        if !self_closing {
            self.in_cell = true;
        } else if !self.skip_cell && col < self.row_cells.len() {
            self.row_cells[col] = CellVal::Null;
            self.recompute_row_max_col();
        }
        Ok(())
    }

    fn open_formula(
        &mut self,
        attr_start: usize,
        attr_end: usize,
        self_closing: bool,
    ) -> Result<(), XlsxError> {
        self.has_formula = true;
        for (k, v) in parse_attrs_map(&self.carry[attr_start..attr_end])? {
            if k == "t" {
                self.f_type = v;
            } else if k == "si" {
                self.f_si = v;
            }
        }
        if !self_closing {
            self.in_f = true;
        } else if self.f_type == "shared"
            && !self.f_si.is_empty()
            && let Some(def) = self.shared_formulas.get(&self.f_si)
        {
            self.f_str = shift_shared_formula(
                &def.formula,
                (self.current_row_idx as isize) - (def.master_row as isize),
                self.cell_col - (def.master_col as isize),
            );
        }
        Ok(())
    }

    fn finalize_cell(&mut self, opts: &SheetScanOptions<'_>) -> Result<(), XlsxError> {
        if self.skip_cell {
            if self.skip_cell_non_null {
                self.row_has_non_null = true;
            }
            return Ok(());
        }
        let mut val = if self.cell_type == CellType::InlineStr {
            CellVal::Str(decode_excel_escapes(&self.t_str).into_owned())
        } else if self.cell_type == CellType::Str && self.v_use_str {
            CellVal::Str(decode_excel_escapes(&self.v_str).into_owned())
        } else {
            let v_bytes: &[u8] = if self.v_use_str {
                self.v_str.as_bytes()
            } else {
                &self.v_buf
            };
            parse_typed_v_bytes(
                self.cell_type,
                self.cell_style,
                v_bytes,
                opts.xf_is_date,
                opts.sst_len,
            )?
        };

        if opts.include_formulas && self.has_formula {
            if self.f_type == "shared" && !self.f_si.is_empty() {
                if !self.f_str.is_empty() {
                    self.shared_formulas.insert(
                        self.f_si.clone(),
                        SharedFormulaDef {
                            formula: self.f_str.clone(),
                            master_row: self.current_row_idx,
                            master_col: self.cell_col as usize,
                        },
                    );
                } else if let Some(def) = self.shared_formulas.get(&self.f_si) {
                    self.f_str = shift_shared_formula(
                        &def.formula,
                        (self.current_row_idx as isize) - (def.master_row as isize),
                        self.cell_col - (def.master_col as isize),
                    );
                }
            }
            if !self.f_str.is_empty() {
                val = CellVal::Formula {
                    formula: std::mem::take(&mut self.f_str),
                    val: Box::new(val),
                };
            }
        }

        self.record_cell_val(val);
        Ok(())
    }

    #[inline]
    fn record_cell_val(&mut self, val: CellVal) {
        if self.cell_col < 0 || self.cell_col >= 16_384 {
            return;
        }
        let col = self.cell_col as usize;
        if matches!(val, CellVal::Null) {
            if col < self.row_cells.len() {
                self.row_cells[col] = CellVal::Null;
                self.recompute_row_max_col();
            }
        } else {
            self.row_has_non_null = true;
            if self.row_cells.len() <= col {
                self.row_cells.resize(col + 1, CellVal::Null);
            }
            self.row_cells[col] = val;
            if self.cell_col > self.row_max_col {
                self.row_max_col = self.cell_col;
            }
        }
    }

    fn flush_row(&mut self, out_rows: &mut Vec<Vec<CellVal>>) {
        let len = (self.row_max_col + 1) as usize;
        if len == 0 {
            if self.row_has_non_null {
                out_rows.push(Vec::new());
                self.last_row_indices.push(self.current_row_idx);
            }
            return;
        }
        let mut row = Vec::with_capacity(len);
        row.extend(self.row_cells.drain(..len));
        out_rows.push(row);
        self.last_row_indices.push(self.current_row_idx);
    }
}

pub enum ColumnVector {
    Ints(Vec<i64>),
    Floats(Vec<f64>),
    Mixed(Vec<CellVal>),
}

impl ColumnVector {
    pub fn with_capacity(cap: usize) -> Self {
        Self::Ints(Vec::with_capacity(cap))
    }

    pub fn push(&mut self, val: CellVal, row_idx: usize) {
        match self {
            Self::Ints(v) => {
                if v.len() < row_idx {
                    let mut mixed: Vec<CellVal> = v.iter().map(|&x| CellVal::Int(x)).collect();
                    mixed.resize(row_idx, CellVal::Null);
                    mixed.push(val);
                    *self = Self::Mixed(mixed);
                    return;
                }
                match val {
                    CellVal::Int(n) => v.push(n),
                    CellVal::Float(f) => {
                        let mut floats: Vec<f64> = v.iter().map(|&x| x as f64).collect();
                        floats.push(f);
                        *self = Self::Floats(floats);
                    }
                    other => {
                        let mut mixed: Vec<CellVal> = v.iter().map(|&x| CellVal::Int(x)).collect();
                        mixed.push(other);
                        *self = Self::Mixed(mixed);
                    }
                }
            }
            Self::Floats(v) => {
                if v.len() < row_idx {
                    let mut mixed: Vec<CellVal> = v.iter().map(|&x| CellVal::Float(x)).collect();
                    mixed.resize(row_idx, CellVal::Null);
                    mixed.push(val);
                    *self = Self::Mixed(mixed);
                    return;
                }
                match val {
                    CellVal::Int(n) => v.push(n as f64),
                    CellVal::Float(f) => v.push(f),
                    other => {
                        let mut mixed: Vec<CellVal> =
                            v.iter().map(|&x| CellVal::Float(x)).collect();
                        mixed.push(other);
                        *self = Self::Mixed(mixed);
                    }
                }
            }
            Self::Mixed(v) => {
                if v.len() < row_idx {
                    v.resize(row_idx, CellVal::Null);
                }
                v.push(val);
            }
        }
    }

    pub fn pad_to(&mut self, target_len: usize) {
        match self {
            Self::Ints(v) => {
                if v.len() < target_len {
                    let mut mixed: Vec<CellVal> = v.iter().map(|&x| CellVal::Int(x)).collect();
                    mixed.resize(target_len, CellVal::Null);
                    *self = Self::Mixed(mixed);
                }
            }
            Self::Floats(v) => {
                if v.len() < target_len {
                    let mut mixed: Vec<CellVal> = v.iter().map(|&x| CellVal::Float(x)).collect();
                    mixed.resize(target_len, CellVal::Null);
                    *self = Self::Mixed(mixed);
                }
            }
            Self::Mixed(v) => {
                if v.len() < target_len {
                    v.resize(target_len, CellVal::Null);
                }
            }
        }
    }

    pub fn merge_partitions(
        parts: Vec<(Vec<ColumnVector>, usize)>,
        fixed_cols: Option<usize>,
    ) -> Vec<ColumnVector> {
        let num_cols = fixed_cols
            .unwrap_or_else(|| parts.iter().map(|(vecs, _)| vecs.len()).max().unwrap_or(0));
        if num_cols == 0 {
            return Vec::new();
        }
        let total_rows: usize = parts.iter().map(|(_, n)| *n).sum();
        if total_rows == 0 {
            return (0..num_cols)
                .map(|_| ColumnVector::Ints(Vec::new()))
                .collect();
        }

        let mut merged = Vec::with_capacity(num_cols);
        for c in 0..num_cols {
            let mut all_ints = true;
            let mut all_numeric = true;
            for (vecs, row_count) in &parts {
                if *row_count == 0 {
                    continue;
                }
                if c >= vecs.len() {
                    all_ints = false;
                    all_numeric = false;
                    break;
                }
                match &vecs[c] {
                    ColumnVector::Ints(_) => {}
                    ColumnVector::Floats(_) => {
                        all_ints = false;
                    }
                    ColumnVector::Mixed(_) => {
                        all_ints = false;
                        all_numeric = false;
                        break;
                    }
                }
            }
            if all_ints {
                let mut out = Vec::with_capacity(total_rows);
                for (vecs, row_count) in &parts {
                    if *row_count == 0 {
                        continue;
                    }
                    if let ColumnVector::Ints(src) = &vecs[c] {
                        out.extend_from_slice(src);
                    }
                }
                merged.push(ColumnVector::Ints(out));
            } else if all_numeric {
                let mut out = Vec::with_capacity(total_rows);
                for (vecs, row_count) in &parts {
                    if *row_count == 0 {
                        continue;
                    }
                    match &vecs[c] {
                        ColumnVector::Ints(src) => out.extend(src.iter().map(|&x| x as f64)),
                        ColumnVector::Floats(src) => out.extend_from_slice(src),
                        ColumnVector::Mixed(_) => {}
                    }
                }
                merged.push(ColumnVector::Floats(out));
            } else {
                let mut out = Vec::with_capacity(total_rows);
                for (vecs, row_count) in &parts {
                    if *row_count == 0 {
                        continue;
                    }
                    if c >= vecs.len() {
                        out.resize(out.len() + *row_count, CellVal::Null);
                    } else {
                        match &vecs[c] {
                            ColumnVector::Ints(src) => {
                                out.extend(src.iter().map(|&x| CellVal::Int(x)));
                            }
                            ColumnVector::Floats(src) => {
                                out.extend(src.iter().map(|&x| CellVal::Float(x)));
                            }
                            ColumnVector::Mixed(src) => {
                                out.extend(src.iter().cloned());
                            }
                        }
                    }
                }
                merged.push(ColumnVector::Mixed(out));
            }
        }
        merged
    }
}

#[inline]
fn parse_typed_v_bytes(
    cell_type: CellType,
    cell_style: usize,
    v_bytes: &[u8],
    xf_is_date: &[bool],
    sst_len: usize,
) -> Result<CellVal, XlsxError> {
    match cell_type {
        CellType::Num => match parse_number_bytes(v_bytes) {
            Some(CellVal::Int(iv)) => {
                if cell_style < xf_is_date.len() && xf_is_date[cell_style] {
                    Ok(CellVal::DateSerial(iv as f64))
                } else {
                    Ok(CellVal::Int(iv))
                }
            }
            Some(CellVal::Float(fv)) => {
                if cell_style < xf_is_date.len() && xf_is_date[cell_style] {
                    Ok(CellVal::DateSerial(fv))
                } else {
                    Ok(CellVal::Float(fv))
                }
            }
            _ => Ok(CellVal::Null),
        },
        CellType::Sst => {
            let s = v_bytes.trim_ascii();
            if s.is_empty() || !s.iter().all(|b| b.is_ascii_digit()) {
                Ok(CellVal::Null)
            } else {
                let idx = parse_fast_uint(s);
                if idx < sst_len {
                    Ok(CellVal::SstIdx(idx))
                } else {
                    Ok(CellVal::Null)
                }
            }
        }
        CellType::Str => Ok(CellVal::Str(decode_xml_text(v_bytes, true)?)),
        CellType::Bool => {
            let s = v_bytes.trim_ascii();
            Ok(CellVal::Bool(s == b"1" || s.eq_ignore_ascii_case(b"true")))
        }
        CellType::Err => {
            let raw_err = std::str::from_utf8(v_bytes.trim_ascii()).unwrap_or("#VALUE!");
            let s = if raw_err.is_empty() {
                "#VALUE!".to_owned()
            } else {
                raw_err.to_owned()
            };
            Ok(CellVal::Error(s))
        }
        CellType::IsoDate => {
            let s = std::str::from_utf8(v_bytes.trim_ascii())
                .unwrap_or("")
                .to_owned();
            if s.is_empty() {
                Ok(CellVal::Null)
            } else {
                Ok(CellVal::IsoDate(s))
            }
        }
        CellType::InlineStr => Ok(CellVal::Null),
    }
}

/// Locate the byte span `(body_start, body_end)` strictly inside `<sheetData>...</sheetData>`.
/// Returns `None` for `<sheetData/>`, namespaced `<x:sheetData>`, or missing `<sheetData>`.
pub fn find_sheet_data_bounds(xml: &[u8]) -> Option<(usize, usize)> {
    let len = xml.len();
    let mut pos = 0usize;
    let mut body_start = None;
    while let Some(rel_lt) = memchr(b'<', &xml[pos..]) {
        let lt = pos + rel_lt;
        if lt + 1 >= len {
            return None;
        }
        let next = xml[lt + 1];
        if next == b'?' {
            let end = xml[lt + 2..].windows(2).position(|w| w == b"?>")?;
            pos = lt + 2 + end + 2;
            continue;
        }
        let gt = find_tag_end(xml, lt + 1)?;
        if next != b'/' {
            let self_closing = xml[gt - 1] == b'/';
            let content_end = if self_closing { gt - 1 } else { gt };
            let mut n_end = lt + 1;
            while n_end < content_end && xml[n_end] > 32 {
                n_end += 1;
            }
            if &xml[lt + 1..n_end] == b"sheetData" {
                if self_closing {
                    return None;
                }
                body_start = Some(gt + 1);
                break;
            }
        }
        pos = gt + 1;
    }

    let bs = body_start?;
    let mut end = len;
    while end > bs {
        let rel_lt = memrchr(b'<', &xml[bs..end])?;
        let lt = bs + rel_lt;
        if lt + 2 < len && xml[lt + 1] == b'/' {
            let Some(gt) = find_tag_end(xml, lt + 1) else {
                end = lt;
                continue;
            };
            let mut n_start = lt + 2;
            while n_start < gt && xml[n_start] <= 32 {
                n_start += 1;
            }
            let mut n_end = gt;
            while n_end > n_start && xml[n_end - 1] <= 32 {
                n_end -= 1;
            }
            if &xml[n_start..n_end] == b"sheetData" {
                return Some((bs, lt));
            }
        }
        end = lt;
    }
    None
}

/// Find the byte index of the first `<row>` / `<row ...>` / `<row/>` start tag at or after `approx_pos`.
pub fn find_row_split_offset(slice: &[u8], approx_pos: usize) -> Option<usize> {
    let mut pos = approx_pos;
    let len = slice.len();
    while pos + 4 < len {
        let rel = memchr(b'<', &slice[pos..])?;
        let lt = pos + rel;
        if lt + 5 <= len && &slice[lt + 1..lt + 4] == b"row" {
            let after = slice[lt + 4];
            if after == b'>' || after <= 32 || after == b'/' {
                return Some(lt);
            }
        }
        pos = lt + 1;
    }
    None
}

#[inline]
fn validate_row_tag_slice(b: &[u8], attr_start: usize, attr_end: usize) -> Result<(), XlsxError> {
    let mut i = attr_start;
    while i < attr_end {
        while i < attr_end && b[i] <= 32 {
            i += 1;
        }
        if i >= attr_end {
            break;
        }
        let k_start = i;
        while i < attr_end && b[i] != b'=' && b[i] > 32 {
            i += 1;
        }
        let k_end = i;
        while i < attr_end && b[i] <= 32 {
            i += 1;
        }
        if i >= attr_end || b[i] != b'=' {
            continue;
        }
        i += 1;
        while i < attr_end && b[i] <= 32 {
            i += 1;
        }
        if i >= attr_end {
            break;
        }
        let q = b[i];
        i += 1;
        let v_start = i;
        let Some(rel_end) = memchr(q, &b[v_start..attr_end]) else {
            break;
        };
        let v_end = v_start + rel_end;
        if k_end - k_start == 1 && b[k_start] == b'r' {
            let _ = parse_strict_row_uint(&b[v_start..v_end])?;
        }
        i = v_end + 1;
    }
    Ok(())
}

#[inline]
fn parse_cell_attrs_slice(
    b: &[u8],
    attr_start: usize,
    attr_end: usize,
    prev_col: isize,
) -> Result<(usize, CellType, usize), XlsxError> {
    let mut cell_type = CellType::Num;
    let mut style_idx = 0usize;
    let mut col_idx: Option<usize> = None;
    let mut i = attr_start;
    while i < attr_end {
        while i < attr_end && b[i] <= 32 {
            i += 1;
        }
        if i >= attr_end {
            break;
        }
        let k_start = i;
        while i < attr_end && b[i] != b'=' && b[i] > 32 {
            i += 1;
        }
        let k_end = i;
        while i < attr_end && b[i] <= 32 {
            i += 1;
        }
        if i >= attr_end || b[i] != b'=' {
            continue;
        }
        i += 1;
        while i < attr_end && b[i] <= 32 {
            i += 1;
        }
        if i >= attr_end {
            break;
        }
        let q = b[i];
        i += 1;
        let v_start = i;
        let Some(rel_end) = memchr(q, &b[v_start..attr_end]) else {
            break;
        };
        let v_end = v_start + rel_end;
        if k_end - k_start == 1 {
            match b[k_start] {
                b'r' => {
                    col_idx = Some(parse_cell_ref_strict(&b[v_start..v_end])?.1);
                }
                b's' => {
                    style_idx = parse_fast_uint(&b[v_start..v_end]);
                }
                b't' => {
                    let vt = &b[v_start..v_end];
                    cell_type = match vt {
                        b"s" => CellType::Sst,
                        b"b" => CellType::Bool,
                        b"e" => CellType::Err,
                        b"d" => CellType::IsoDate,
                        b"str" => CellType::Str,
                        b"inlineStr" => CellType::InlineStr,
                        _ => CellType::Num,
                    };
                }
                _ => {}
            }
        }
        i = v_end + 1;
    }

    let col = match col_idx {
        Some(c) => c,
        None => {
            let next_c = prev_col + 1;
            if !(0..16_384).contains(&next_c) {
                return Err(XlsxError::Format(
                    "Cell column index exceeds Excel limit".to_owned(),
                ));
            }
            next_c as usize
        }
    };
    Ok((col, cell_type, style_idx))
}

struct SliceRowState {
    row_cells: Vec<CellVal>,
    row_max_col: isize,
    row_has_non_null: bool,
    cell_col: isize,
    cell_type: CellType,
    cell_style: usize,
    skip_cell: bool,
    skip_cell_non_null: bool,
    in_row: bool,
    in_cell: bool,
    in_v: bool,
    in_t: bool,
    phonetic_depth: usize,
    v_buf: Vec<u8>,
    t_str: String,
    row_count_seen: usize,
}

impl SliceRowState {
    fn new() -> Self {
        Self {
            row_cells: Vec::with_capacity(32),
            row_max_col: -1,
            row_has_non_null: false,
            cell_col: -1,
            cell_type: CellType::Num,
            cell_style: 0,
            skip_cell: false,
            skip_cell_non_null: false,
            in_row: false,
            in_cell: false,
            in_v: false,
            in_t: false,
            phonetic_depth: 0,
            v_buf: Vec::with_capacity(64),
            t_str: String::new(),
            row_count_seen: 0,
        }
    }

    #[inline]
    fn recompute_row_max_col(&mut self) {
        let mut mc = self.row_max_col;
        while mc >= 0 {
            let idx = mc as usize;
            if idx < self.row_cells.len() && !matches!(self.row_cells[idx], CellVal::Null) {
                break;
            }
            mc -= 1;
        }
        self.row_max_col = mc;
    }

    #[inline]
    fn record_cell(&mut self, col: usize, val: CellVal) {
        if col >= 16_384 {
            return;
        }
        if matches!(val, CellVal::Null) {
            if col < self.row_cells.len() {
                self.row_cells[col] = CellVal::Null;
                self.recompute_row_max_col();
            }
        } else {
            self.row_has_non_null = true;
            if self.row_cells.len() <= col {
                self.row_cells.resize(col + 1, CellVal::Null);
            }
            self.row_cells[col] = val;
            if (col as isize) > self.row_max_col {
                self.row_max_col = col as isize;
            }
        }
    }
}

fn scan_rows_in_slice<F>(
    slice: &[u8],
    xf_is_date: &[bool],
    sst_len: usize,
    keep_cols: Option<&HashSet<usize>>,
    stop_after_first_non_empty: bool,
    mut on_row: F,
) -> Result<Option<usize>, XlsxError>
where
    F: FnMut(&mut SliceRowState),
{
    let mut st = SliceRowState::new();
    let len = slice.len();
    let mut pos = 0usize;

    while pos < len {
        let Some(rel_lt) = memchr(b'<', &slice[pos..]) else {
            break;
        };
        let lt = pos + rel_lt;
        if lt > pos {
            let text = &slice[pos..lt];
            if !st.skip_cell {
                if st.in_v {
                    st.v_buf.extend_from_slice(text);
                } else if st.in_t && st.phonetic_depth == 0 {
                    let s = std::str::from_utf8(text).map_err(|_| {
                        XlsxError::Security(
                            "Invalid UTF-8 byte sequence in worksheet XML".to_owned(),
                        )
                    })?;
                    let dec = decode_xml_entities(s)?;
                    st.t_str.push_str(&dec);
                }
            } else if st.in_v {
                if matches!(st.cell_type, CellType::Str | CellType::Err)
                    || text.iter().any(|&b| b > 32)
                {
                    st.skip_cell_non_null = true;
                }
            } else if st.in_t && st.phonetic_depth == 0 && !text.is_empty() {
                st.skip_cell_non_null = true;
            }
        }

        if lt + 1 >= len {
            return Err(XlsxError::Format(
                "Truncated XML at end of worksheet".to_owned(),
            ));
        }
        let next = slice[lt + 1];
        if next == b'!' || next == b'?' {
            return Err(XlsxError::Security(
                "Unexpected XML declaration in fast slice".to_owned(),
            ));
        }
        let Some(gt) = find_tag_end(slice, lt + 1) else {
            return Err(XlsxError::Format(
                "Truncated XML tag in worksheet".to_owned(),
            ));
        };

        if next == b'/' {
            let mut n_start = lt + 2;
            while n_start < gt && slice[n_start] <= 32 {
                n_start += 1;
            }
            let mut n_end = gt;
            while n_end > n_start && slice[n_end - 1] <= 32 {
                n_end -= 1;
            }
            let tag = strip_ns_prefix(&slice[n_start..n_end]);
            if tag == b"v" {
                st.in_v = false;
            } else if tag == b"t" {
                st.in_t = false;
            } else if tag == b"c" {
                if st.in_cell {
                    if st.skip_cell {
                        if st.skip_cell_non_null {
                            st.row_has_non_null = true;
                        }
                    } else {
                        let col = st.cell_col as usize;
                        let val = if st.cell_type == CellType::InlineStr {
                            CellVal::Str(decode_excel_escapes(&st.t_str).into_owned())
                        } else {
                            parse_typed_v_bytes(
                                st.cell_type,
                                st.cell_style,
                                &st.v_buf,
                                xf_is_date,
                                sst_len,
                            )?
                        };
                        st.record_cell(col, val);
                    }
                    st.in_cell = false;
                }
            } else if tag == b"row" {
                if st.in_row {
                    st.in_row = false;
                    let emitted = st.row_max_col >= 0 || st.row_has_non_null;
                    if emitted {
                        on_row(&mut st);
                        if stop_after_first_non_empty {
                            return Ok(Some(gt + 1));
                        }
                    }
                    st.row_cells.clear();
                }
            } else if tag == b"rPh" {
                st.phonetic_depth = st.phonetic_depth.saturating_sub(1);
            }
        } else {
            let self_closing = slice[gt - 1] == b'/';
            let content_end = if self_closing { gt - 1 } else { gt };
            let n_start = lt + 1;
            let mut n_end = n_start;
            while n_end < content_end && slice[n_end] > 32 {
                n_end += 1;
            }
            let tag = strip_ns_prefix(&slice[n_start..n_end]);
            if tag == b"c" {
                let (col, ctype, cstyle) =
                    parse_cell_attrs_slice(slice, n_end, content_end, st.cell_col)?;
                st.cell_col = col as isize;
                st.cell_type = ctype;
                st.cell_style = cstyle;
                st.v_buf.clear();
                st.t_str.clear();
                st.in_v = false;
                st.in_t = false;
                st.phonetic_depth = 0;
                st.skip_cell_non_null = false;
                st.skip_cell = keep_cols.is_some_and(|keep| !keep.contains(&col));

                if self_closing {
                    if !st.skip_cell && col < st.row_cells.len() {
                        st.row_cells[col] = CellVal::Null;
                        st.recompute_row_max_col();
                    }
                } else if !st.skip_cell
                    && ctype != CellType::InlineStr
                    && gt + 4 <= len
                    && &slice[gt + 1..gt + 4] == b"<v>"
                    && let Some(rel_close_lt) = memchr(b'<', &slice[gt + 4..])
                {
                    let close_lt = gt + 4 + rel_close_lt;
                    if close_lt + 8 <= len && &slice[close_lt..close_lt + 8] == b"</v></c>" {
                        let val = parse_typed_v_bytes(
                            ctype,
                            cstyle,
                            &slice[gt + 4..close_lt],
                            xf_is_date,
                            sst_len,
                        )?;
                        st.record_cell(col, val);
                        pos = close_lt + 8;
                        continue;
                    }
                    st.in_cell = true;
                } else {
                    st.in_cell = true;
                }
            } else if tag == b"v" {
                if st.in_cell {
                    if st.skip_cell {
                        if !self_closing {
                            st.in_v = true;
                        }
                        if matches!(st.cell_type, CellType::Str | CellType::Err) {
                            st.skip_cell_non_null = true;
                        }
                    } else if !self_closing {
                        if let Some(rel_close_lt) = memchr(b'<', &slice[gt + 1..]) {
                            let close_lt = gt + 1 + rel_close_lt;
                            if close_lt + 4 <= len && &slice[close_lt..close_lt + 4] == b"</v>" {
                                st.v_buf.clear();
                                st.v_buf.extend_from_slice(&slice[gt + 1..close_lt]);
                                st.in_v = false;
                                pos = close_lt + 4;
                                continue;
                            }
                        }
                        st.in_v = true;
                    }
                }
            } else if tag == b"t" {
                if st.in_cell {
                    if st.skip_cell {
                        if !self_closing {
                            st.in_t = true;
                        }
                        if st.cell_type == CellType::InlineStr && st.phonetic_depth == 0 {
                            st.skip_cell_non_null = true;
                        }
                    } else if !self_closing {
                        st.in_t = true;
                    }
                }
            } else if tag == b"row" {
                validate_row_tag_slice(slice, n_end, content_end)?;
                if st.row_count_seen >= 1_048_576 {
                    return Err(XlsxError::Format("Row index out of bounds".to_owned()));
                }
                st.row_count_seen += 1;
                st.row_max_col = -1;
                st.row_has_non_null = false;
                st.cell_col = -1;
                st.row_cells.clear();
                if !self_closing {
                    st.in_row = true;
                }
            } else if tag == b"rPh" && !self_closing {
                st.phonetic_depth += 1;
            }
        }
        pos = gt + 1;
    }
    Ok(None)
}

/// Read the first non-empty row from `&xml[start..]` for header extraction, returning `(row_cells, consumed_bytes)`.
pub fn read_first_row_from_slice(
    slice: &[u8],
    xf_is_date: &[bool],
    sst_len: usize,
) -> Result<Option<(Vec<CellVal>, usize)>, XlsxError> {
    let mut captured: Option<Vec<CellVal>> = None;
    let consumed = scan_rows_in_slice(slice, xf_is_date, sst_len, None, true, |st| {
        let len = (st.row_max_col + 1).max(0) as usize;
        let mut row = Vec::with_capacity(len);
        row.extend(st.row_cells.drain(..len));
        captured = Some(row);
    })?;
    Ok(consumed.map(|end_pos| (captured.unwrap_or_default(), end_pos)))
}

/// Parse a `&[u8]` slice of `<row>...</row>` XML directly into `ColumnVector`s without per-row Vec allocation.
pub fn parse_sheet_slice_columnar(
    slice: &[u8],
    xf_is_date: &[bool],
    sst_len: usize,
    keep_cols: Option<&HashSet<usize>>,
    proj_indices: Option<&[Option<usize>]>,
    fixed_cols: Option<usize>,
) -> Result<(Vec<ColumnVector>, usize), XlsxError> {
    let est_rows = (slice.len() / 256).max(64);
    let init_cols = fixed_cols.unwrap_or(0);
    let mut col_vectors: Vec<ColumnVector> = (0..init_cols)
        .map(|_| ColumnVector::with_capacity(est_rows))
        .collect();
    let mut col_row_count = 0usize;

    scan_rows_in_slice(slice, xf_is_date, sst_len, keep_cols, false, |st| {
        let row_len = (st.row_max_col + 1).max(0) as usize;
        let target_cols = fixed_cols.unwrap_or(row_len);
        while col_vectors.len() < target_cols {
            col_vectors.push(ColumnVector::with_capacity(est_rows));
        }
        if let Some(proj) = proj_indices {
            for (c_out, vec) in col_vectors.iter_mut().enumerate() {
                let src_idx = proj.get(c_out).copied().flatten();
                let val = src_idx
                    .and_then(|idx| {
                        if idx < row_len {
                            st.row_cells.get(idx).cloned()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(CellVal::Null);
                vec.push(val, col_row_count);
            }
        } else {
            for (c_out, vec) in col_vectors.iter_mut().enumerate() {
                let val = if c_out < row_len {
                    std::mem::replace(&mut st.row_cells[c_out], CellVal::Null)
                } else {
                    CellVal::Null
                };
                vec.push(val, col_row_count);
            }
        }
        col_row_count += 1;
    })?;

    for v in &mut col_vectors {
        v.pad_to(col_row_count);
    }
    Ok((col_vectors, col_row_count))
}

/// Parse a `&[u8]` slice of `<row>...</row>` XML into owned rows.
pub fn parse_sheet_slice_rows(
    slice: &[u8],
    xf_is_date: &[bool],
    sst_len: usize,
    keep_cols: Option<&HashSet<usize>>,
) -> Result<Vec<Vec<CellVal>>, XlsxError> {
    let mut out_rows = Vec::with_capacity(slice.len() / 256);
    scan_rows_in_slice(slice, xf_is_date, sst_len, keep_cols, false, |st| {
        let len = (st.row_max_col + 1).max(0) as usize;
        let mut row = Vec::with_capacity(len);
        row.extend(st.row_cells.drain(..len));
        out_rows.push(row);
    })?;
    Ok(out_rows)
}

#[repr(u8)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CompactTag {
    Null = 0,
    Int = 1,
    Float = 2,
    Bool = 3,
    SstIdx = 4,
    DateSerial = 5,
    Str = 6,
    IsoDate = 7,
    Error = 8,
    Formula = 9,
}

#[derive(Clone, Copy, Debug)]
pub struct CompactCell {
    pub tag: CompactTag,
    pub payload: u64,
}

impl CompactCell {
    pub const NULL: Self = Self {
        tag: CompactTag::Null,
        payload: 0,
    };
}

/// Flat contiguous cell slab avoiding per-row `Vec<CellVal>` heap allocations and `MALLOC_SMALL` fragmentation.
pub struct CellSlab {
    pub cells: Vec<CompactCell>,
    pub row_ends: Vec<u32>,
    pub str_buf: Vec<u8>,
    pub formulas: Vec<(String, CellVal)>,
}

impl CellSlab {
    pub fn with_capacity(est_rows: usize, est_cells: usize) -> Self {
        Self {
            cells: Vec::with_capacity(est_cells),
            row_ends: Vec::with_capacity(est_rows),
            str_buf: Vec::with_capacity(4096),
            formulas: Vec::new(),
        }
    }

    pub fn clear(&mut self) {
        self.cells.clear();
        self.row_ends.clear();
        self.str_buf.clear();
        self.formulas.clear();
    }

    #[inline]
    pub fn row_count(&self) -> usize {
        self.row_ends.len()
    }

    #[inline]
    pub fn row_slice(&self, row_idx: usize) -> &[CompactCell] {
        let start = if row_idx == 0 {
            0
        } else {
            self.row_ends[row_idx - 1] as usize
        };
        let end = self.row_ends[row_idx] as usize;
        &self.cells[start..end]
    }

    #[inline]
    pub fn get_str(&self, payload: u64) -> &str {
        let off = (payload >> 32) as usize;
        let len = (payload & 0xffff_ffff) as usize;
        // Safety: we only push valid &str bytes into str_buf.
        unsafe { std::str::from_utf8_unchecked(&self.str_buf[off..off + len]) }
    }

    #[inline]
    fn push_str(&mut self, s: &str) -> u64 {
        let off = self.str_buf.len() as u64;
        let len = s.len() as u64;
        self.str_buf.extend_from_slice(s.as_bytes());
        (off << 32) | len
    }

    #[inline]
    pub fn push_cell_val(&mut self, val: CellVal) {
        let cc = match val {
            CellVal::Null => CompactCell::NULL,
            CellVal::Int(n) => CompactCell {
                tag: CompactTag::Int,
                payload: n as u64,
            },
            CellVal::Float(f) => CompactCell {
                tag: CompactTag::Float,
                payload: f.to_bits(),
            },
            CellVal::Bool(b) => CompactCell {
                tag: CompactTag::Bool,
                payload: u64::from(b),
            },
            CellVal::SstIdx(i) => CompactCell {
                tag: CompactTag::SstIdx,
                payload: i as u64,
            },
            CellVal::DateSerial(d) => CompactCell {
                tag: CompactTag::DateSerial,
                payload: d.to_bits(),
            },
            CellVal::Str(s) => {
                let p = self.push_str(&s);
                CompactCell {
                    tag: CompactTag::Str,
                    payload: p,
                }
            }
            CellVal::IsoDate(s) => {
                let p = self.push_str(&s);
                CompactCell {
                    tag: CompactTag::IsoDate,
                    payload: p,
                }
            }
            CellVal::Error(s) => {
                let p = self.push_str(&s);
                CompactCell {
                    tag: CompactTag::Error,
                    payload: p,
                }
            }
            CellVal::Formula { formula, val } => {
                let idx = self.formulas.len() as u64;
                self.formulas.push((formula, *val));
                CompactCell {
                    tag: CompactTag::Formula,
                    payload: idx,
                }
            }
        };
        self.cells.push(cc);
    }

    pub fn push_row_drain(&mut self, row_cells: &mut Vec<CellVal>, len: usize) {
        for val in row_cells.drain(..len) {
            self.push_cell_val(val);
        }
        self.row_ends.push(self.cells.len() as u32);
    }
}

/// Parse a `&[u8]` slice of `<row>...</row>` XML directly into a flat `CellSlab` with zero per-row Vec allocations.
pub fn parse_sheet_slice_into_slab(
    slice: &[u8],
    xf_is_date: &[bool],
    sst_len: usize,
    keep_cols: Option<&HashSet<usize>>,
    slab: &mut CellSlab,
) -> Result<(), XlsxError> {
    slab.clear();
    scan_rows_in_slice(slice, xf_is_date, sst_len, keep_cols, false, |st| {
        let len = (st.row_max_col + 1).max(0) as usize;
        slab.push_row_drain(&mut st.row_cells, len);
    })?;
    Ok(())
}

/// Outcome of initializing or advancing `SheetChunkStream`.
pub enum ChunkStreamStatus {
    /// Produced a row-aligned XML chunk inside `out_buf`.
    Chunk,
    /// Reached `</sheetData>` and verified ZIP CRC32/size.
    Done,
    /// Encountered DTD/comment/CDATA (`<!`) or namespaced/unexpected XML; caller should fall back to `SheetScanner`.
    Fallback,
}

/// Streams a worksheet ZIP entry in ~512 KiB `<row>`-aligned XML chunks without inflating the full sheet into RAM.
pub struct SheetChunkStream {
    reader: OwnedEntryReader,
    read_buf: Vec<u8>,
    carry: Vec<u8>,
    eof: bool,
    in_sheet_data: bool,
    done: bool,
    target_chunk_bytes: usize,
}

impl SheetChunkStream {
    pub fn open(
        zip: &OwnedZipArchive,
        target: &str,
        target_chunk_bytes: usize,
    ) -> Result<Self, XlsxError> {
        let reader = zip
            .open_entry_reader(target)?
            .ok_or_else(|| XlsxError::Format(format!("Missing worksheet entry: {target}")))?;
        Ok(Self {
            reader,
            read_buf: vec![0u8; 256 * 1024],
            carry: Vec::with_capacity(target_chunk_bytes + 64 * 1024),
            eof: false,
            in_sheet_data: false,
            done: false,
            target_chunk_bytes: target_chunk_bytes.max(64 * 1024),
        })
    }

    fn fill_more(&mut self) -> Result<usize, XlsxError> {
        if self.eof {
            return Ok(0);
        }
        let n = self.reader.read_chunk(&mut self.read_buf)?;
        if n == 0 {
            self.eof = true;
            return Ok(0);
        }
        self.carry.extend_from_slice(&self.read_buf[..n]);
        Ok(n)
    }

    fn drain_eof(&mut self) -> Result<(), XlsxError> {
        while !self.eof {
            let n = self.reader.read_chunk(&mut self.read_buf)?;
            if n == 0 {
                self.eof = true;
            }
        }
        Ok(())
    }

    /// Advance past `<sheetData>` and optionally extract the first non-empty row (for `HeaderConfig::FirstRow`).
    /// Returns `Ok(Some(first_row_opt))` on success, or `Ok(None)` if caller should fall back to `SheetScanner`.
    pub fn init_and_read_header(
        &mut self,
        need_header_row: bool,
        xf_is_date: &[bool],
        sst_len: usize,
    ) -> Result<Option<Option<Vec<CellVal>>>, XlsxError> {
        // Locate `<sheetData>` tag while checking for `<!`
        loop {
            if !self.carry.is_empty() && crate::core::simd_xml::has_lt_bang_simd(&self.carry) {
                return Ok(None);
            }
            let mut pos = 0usize;
            let len = self.carry.len();
            let mut found_start: Option<usize> = None;
            let mut found_empty = false;
            while let Some(rel_lt) = memchr(b'<', &self.carry[pos..]) {
                let lt = pos + rel_lt;
                if lt + 1 >= len {
                    break;
                }
                let next = self.carry[lt + 1];
                if next == b'?' {
                    if let Some(end) = self.carry[lt + 2..].windows(2).position(|w| w == b"?>") {
                        pos = lt + 2 + end + 2;
                        continue;
                    }
                    break;
                }
                let Some(gt) = find_tag_end(&self.carry, lt + 1) else {
                    break;
                };
                if next != b'/' {
                    let self_closing = self.carry[gt - 1] == b'/';
                    let content_end = if self_closing { gt - 1 } else { gt };
                    let mut n_end = lt + 1;
                    while n_end < content_end && self.carry[n_end] > 32 {
                        n_end += 1;
                    }
                    let raw_tag = &self.carry[lt + 1..n_end];
                    if raw_tag == b"sheetData" {
                        if self_closing {
                            found_empty = true;
                        } else {
                            found_start = Some(gt + 1);
                        }
                        break;
                    }
                    // Namespaced `<x:sheetData>` falls back to SheetScanner
                    if strip_ns_prefix(raw_tag) == b"sheetData" {
                        return Ok(None);
                    }
                }
                pos = gt + 1;
            }

            if found_empty {
                self.done = true;
                self.carry.clear();
                self.drain_eof()?;
                return Ok(Some(None));
            }
            if let Some(start) = found_start {
                self.in_sheet_data = true;
                let rem = self.carry.len() - start;
                self.carry.copy_within(start.., 0);
                self.carry.truncate(rem);
                break;
            }
            if pos > 0 {
                let rem = self.carry.len() - pos;
                self.carry.copy_within(pos.., 0);
                self.carry.truncate(rem);
            }
            if self.fill_more()? == 0 {
                self.done = true;
                return Ok(None);
            }
        }

        if !need_header_row {
            return Ok(Some(None));
        }

        // Read enough bytes to capture the first complete `</row>` or `</sheetData>`
        loop {
            if crate::core::simd_xml::has_lt_bang_simd(&self.carry) {
                return Ok(None);
            }
            if let Some(sd_end) = find_close_sheet_data(&self.carry) {
                let slice = &self.carry[..sd_end];
                let first = read_first_row_from_slice(slice, xf_is_date, sst_len)?;
                if let Some((row, consumed)) = first {
                    let rem = self.carry.len() - consumed;
                    self.carry.copy_within(consumed.., 0);
                    self.carry.truncate(rem);
                    return Ok(Some(Some(row)));
                }
                self.done = true;
                self.carry.clear();
                self.drain_eof()?;
                return Ok(Some(None));
            }
            if let Some(row_end) = find_last_complete_row_end(&self.carry) {
                let slice = &self.carry[..row_end];
                if let Some((row, consumed)) =
                    read_first_row_from_slice(slice, xf_is_date, sst_len)?
                {
                    let rem = self.carry.len() - consumed;
                    self.carry.copy_within(consumed.., 0);
                    self.carry.truncate(rem);
                    return Ok(Some(Some(row)));
                }
                // All rows so far were empty; discard and keep reading
                let rem = self.carry.len() - row_end;
                self.carry.copy_within(row_end.., 0);
                self.carry.truncate(rem);
            }
            if self.fill_more()? == 0 {
                return Ok(None);
            }
        }
    }

    /// Fill `out_buf` with the next `~target_chunk_bytes` slice of complete `<row>...</row>` XML.
    pub fn next_chunk(&mut self, out_buf: &mut Vec<u8>) -> Result<ChunkStreamStatus, XlsxError> {
        out_buf.clear();
        if self.done {
            return Ok(ChunkStreamStatus::Done);
        }

        loop {
            if !self.carry.is_empty() && crate::core::simd_xml::has_lt_bang_simd(&self.carry) {
                return Ok(ChunkStreamStatus::Fallback);
            }
            if let Some(sd_end) = find_close_sheet_data(&self.carry) {
                out_buf.extend_from_slice(&self.carry[..sd_end]);
                self.carry.clear();
                self.done = true;
                self.drain_eof()?;
                if out_buf.is_empty() {
                    return Ok(ChunkStreamStatus::Done);
                }
                return Ok(ChunkStreamStatus::Chunk);
            }

            if self.carry.len() >= self.target_chunk_bytes
                && let Some(split) = find_last_complete_row_end(&self.carry)
                && split > 0
            {
                out_buf.extend_from_slice(&self.carry[..split]);
                let rem = self.carry.len() - split;
                self.carry.copy_within(split.., 0);
                self.carry.truncate(rem);
                return Ok(ChunkStreamStatus::Chunk);
            }

            if self.fill_more()? == 0 {
                if self.carry.is_empty() {
                    self.done = true;
                    return Ok(ChunkStreamStatus::Done);
                }
                return Ok(ChunkStreamStatus::Fallback);
            }
        }
    }
}

#[inline]
fn find_close_sheet_data(buf: &[u8]) -> Option<usize> {
    const NEEDLE: &[u8] = b"</sheetData>";
    if buf.len() < NEEDLE.len() {
        return None;
    }
    let mut pos = 0usize;
    while let Some(rel) = memchr(b'<', &buf[pos..]) {
        let lt = pos + rel;
        if lt + NEEDLE.len() <= buf.len() && &buf[lt..lt + NEEDLE.len()] == NEEDLE {
            return Some(lt);
        }
        pos = lt + 1;
    }
    None
}

#[inline]
fn find_last_complete_row_end(buf: &[u8]) -> Option<usize> {
    let mut end = buf.len();
    while end >= 6 {
        let rel = memrchr(b'>', &buf[..end])?;
        let gt = rel;
        if gt >= 5 && &buf[gt - 5..=gt] == b"</row>" {
            // Confirm it isn't embedded inside inline text by checking the byte before `</row>` is `>` or whitespace.
            if gt == 5 || buf[gt - 6] == b'>' || buf[gt - 6] <= 32 {
                return Some(gt + 1);
            }
        }
        end = gt;
    }
    None
}
