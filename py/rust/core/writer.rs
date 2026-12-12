use std::collections::{HashMap, HashSet};
use std::io::Write;

use crc32fast::Hasher as CrcHasher;
use flate2::{Compress, Compression, FlushCompress, Status};

use super::XlsxError;
use super::dates::{DateParts, date_parts_to_serial};
use super::default_threads;
use super::simd_xml::{FloatEncoder, write_col_letters_fast, write_escaped_xml_fast};
use super::zip::ZipStreamWriter;

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq)]
pub struct FontSpec {
    pub name: Option<String>,
    pub size: Option<u32>,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub color: Option<String>,
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq)]
pub struct BorderEdgeSpec {
    pub style: Option<String>,
    pub color: Option<String>,
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq)]
pub struct BorderSpec {
    pub top: Option<BorderEdgeSpec>,
    pub right: Option<BorderEdgeSpec>,
    pub bottom: Option<BorderEdgeSpec>,
    pub left: Option<BorderEdgeSpec>,
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq)]
pub struct AlignSpec {
    pub horizontal: Option<String>,
    pub vertical: Option<String>,
    pub wrap_text: bool,
}

#[derive(Clone, Debug, Default, Hash, PartialEq, Eq)]
pub struct StyleSpec {
    pub num_fmt: Option<String>,
    pub font: Option<FontSpec>,
    pub fill_color: Option<String>,
    pub border: Option<BorderSpec>,
    pub alignment: Option<AlignSpec>,
}

#[derive(Clone, Debug)]
pub enum CellInput {
    Null,
    Int(i64),
    Float(f64),
    Bool(bool),
    Str(String),
    Date(DateParts),
    Error(String),
    Formula {
        formula: String,
        val: Box<CellInput>,
    },
    Styled {
        val: Box<CellInput>,
        style: Option<Box<StyleSpec>>,
        hyperlink: Option<String>,
    },
}

#[derive(Clone, Debug)]
pub struct ColWidthSpec {
    pub min: u32,
    pub max: u32,
    pub width: f64,
}

#[derive(Clone, Debug)]
pub struct SheetInput {
    pub name: String,
    pub headers: Option<Vec<String>>,
    pub rows: Vec<Vec<CellInput>>,
    pub col_widths: Vec<ColWidthSpec>,
    pub freeze_pane: Option<(usize, usize)>,
    pub auto_filter: Option<String>,
    pub auto_filter_all: bool,
    pub merges: Vec<String>,
}

fn normalize_argb(c: &str) -> String {
    let clean = c.strip_prefix('#').unwrap_or(c);
    if clean.len() == 6 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        format!("FF{}", clean.to_ascii_uppercase())
    } else if clean.len() == 8 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        clean.to_ascii_uppercase()
    } else {
        "FF000000".to_owned()
    }
}

fn escape_xml_attr(s: &str) -> String {
    let mut buf = Vec::with_capacity(s.len());
    write_escaped_xml_fast(&mut buf, s, false);
    String::from_utf8(buf).unwrap_or_default()
}

pub fn validate_sheet_name(name: &str, seen_lower: &mut HashSet<String>) -> Result<(), XlsxError> {
    if name.is_empty() {
        return Err(XlsxError::Format("Sheet name cannot be empty".to_owned()));
    }
    if name.encode_utf16().count() > 31 {
        return Err(XlsxError::Format(format!(
            "Sheet name exceeds 31 characters: {name}"
        )));
    }
    if name
        .chars()
        .any(|c| matches!(c, '\\' | '/' | '?' | '*' | '[' | ']' | ':'))
    {
        return Err(XlsxError::Format(format!(
            "Sheet name contains forbidden characters: {name}"
        )));
    }
    let lower = name.to_lowercase();
    if !seen_lower.insert(lower) {
        return Err(XlsxError::Format(format!(
            "Duplicate sheet name (case-insensitive): {name}"
        )));
    }
    Ok(())
}

pub fn validate_sheet_names(names: &[String]) -> Result<(), XlsxError> {
    let mut seen = HashSet::with_capacity(names.len());
    for name in names {
        validate_sheet_name(name, &mut seen)?;
    }
    Ok(())
}

pub struct StylesBuilder {
    num_fmts: Vec<(u16, String)>,
    num_fmt_map: HashMap<String, u16>,
    next_num_fmt_id: u16,

    fonts: Vec<String>,
    font_map: HashMap<String, usize>,

    fills: Vec<String>,
    fill_map: HashMap<String, usize>,

    borders: Vec<String>,
    border_map: HashMap<String, usize>,

    xfs: Vec<String>,
    xf_map: HashMap<String, usize>,
    pub date_xf_index: usize,
}

impl Default for StylesBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl StylesBuilder {
    pub fn new() -> Self {
        let mut sb = Self {
            num_fmts: Vec::new(),
            num_fmt_map: HashMap::new(),
            next_num_fmt_id: 164,
            fonts: vec!["<font><sz val=\"11\"/><name val=\"Calibri\"/></font>".to_owned()],
            font_map: HashMap::new(),
            fills: vec![
                "<fill><patternFill patternType=\"none\"/></fill>".to_owned(),
                "<fill><patternFill patternType=\"gray125\"/></fill>".to_owned(),
            ],
            fill_map: HashMap::new(),
            borders: vec!["<border><left/><right/><top/><bottom/><diagonal/></border>".to_owned()],
            border_map: HashMap::new(),
            xfs: vec![
                "<xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\"/>"
                    .to_owned(),
            ],
            xf_map: HashMap::new(),
            date_xf_index: 1,
        };
        let date_style = StyleSpec {
            num_fmt: Some("yyyy-mm-dd".to_owned()),
            ..Default::default()
        };
        sb.date_xf_index = sb.intern_style(&date_style);
        sb
    }

    fn intern_num_fmt(&mut self, code: &str) -> u16 {
        if code == "General" {
            return 0;
        }
        if let Some(&id) = self.num_fmt_map.get(code) {
            return id;
        }
        let id = self.next_num_fmt_id;
        self.next_num_fmt_id += 1;
        self.num_fmt_map.insert(code.to_owned(), id);
        self.num_fmts.push((id, code.to_owned()));
        id
    }

    fn intern_font(&mut self, font: Option<&FontSpec>) -> usize {
        let Some(f) = font else {
            return 0;
        };
        let mut xml = String::from("<font>");
        if f.bold {
            xml.push_str("<b/>");
        }
        if f.italic {
            xml.push_str("<i/>");
        }
        if f.underline {
            xml.push_str("<u/>");
        }
        xml.push_str(&format!("<sz val=\"{}\"/>", f.size.unwrap_or(11)));
        if let Some(ref c) = f.color {
            xml.push_str(&format!("<color rgb=\"{}\"/>", normalize_argb(c)));
        }
        let name = f.name.as_deref().unwrap_or("Calibri");
        let mut esc = Vec::with_capacity(name.len());
        write_escaped_xml_fast(&mut esc, name, false);
        xml.push_str("<name val=\"");
        xml.push_str(std::str::from_utf8(&esc).unwrap_or("Calibri"));
        xml.push_str("\"/></font>");
        if let Some(&idx) = self.font_map.get(&xml) {
            return idx;
        }
        let idx = self.fonts.len();
        self.font_map.insert(xml.clone(), idx);
        self.fonts.push(xml);
        idx
    }

    fn intern_fill(&mut self, fill_color: Option<&str>) -> usize {
        let Some(c) = fill_color else {
            return 0;
        };
        let xml = format!(
            "<fill><patternFill patternType=\"solid\"><fgColor rgb=\"{}\"/></patternFill></fill>",
            normalize_argb(c)
        );
        if let Some(&idx) = self.fill_map.get(&xml) {
            return idx;
        }
        let idx = self.fills.len();
        self.fill_map.insert(xml.clone(), idx);
        self.fills.push(xml);
        idx
    }

    fn intern_border(&mut self, border: Option<&BorderSpec>) -> usize {
        let Some(b) = border else {
            return 0;
        };
        let fmt_edge = |tag: &str, edge: Option<&BorderEdgeSpec>| -> String {
            let Some(e) = edge else {
                return format!("<{tag}/>");
            };
            let st = escape_xml_attr(e.style.as_deref().unwrap_or("thin"));
            if let Some(ref c) = e.color {
                format!(
                    "<{tag} style=\"{st}\"><color rgb=\"{}\"/></{tag}>",
                    normalize_argb(c)
                )
            } else {
                format!("<{tag} style=\"{st}\"/>")
            }
        };
        let xml = format!(
            "<border>{}{}{}{}<diagonal/></border>",
            fmt_edge("left", b.left.as_ref()),
            fmt_edge("right", b.right.as_ref()),
            fmt_edge("top", b.top.as_ref()),
            fmt_edge("bottom", b.bottom.as_ref()),
        );
        if let Some(&idx) = self.border_map.get(&xml) {
            return idx;
        }
        let idx = self.borders.len();
        self.border_map.insert(xml.clone(), idx);
        self.borders.push(xml);
        idx
    }

    pub fn intern_style(&mut self, style: &StyleSpec) -> usize {
        let num_fmt_id = style
            .num_fmt
            .as_deref()
            .map(|c| self.intern_num_fmt(c))
            .unwrap_or(0);
        let font_id = self.intern_font(style.font.as_ref());
        let fill_id = self.intern_fill(style.fill_color.as_deref());
        let border_id = self.intern_border(style.border.as_ref());

        let mut align_xml = String::new();
        if let Some(ref a) = style.alignment {
            let mut attrs = Vec::new();
            if let Some(ref h) = a.horizontal {
                attrs.push(format!("horizontal=\"{}\"", escape_xml_attr(h)));
            }
            if let Some(ref v) = a.vertical {
                attrs.push(format!("vertical=\"{}\"", escape_xml_attr(v)));
            }
            if a.wrap_text {
                attrs.push("wrapText=\"1\"".to_owned());
            }
            if !attrs.is_empty() {
                align_xml = format!("<alignment {}/>", attrs.join(" "));
            }
        }

        let mut xf = format!(
            "<xf numFmtId=\"{num_fmt_id}\" fontId=\"{font_id}\" fillId=\"{fill_id}\" borderId=\"{border_id}\" xfId=\"0\""
        );
        if num_fmt_id > 0 {
            xf.push_str(" applyNumberFormat=\"1\"");
        }
        if font_id > 0 {
            xf.push_str(" applyFont=\"1\"");
        }
        if fill_id > 0 {
            xf.push_str(" applyFill=\"1\"");
        }
        if border_id > 0 {
            xf.push_str(" applyBorder=\"1\"");
        }
        if !align_xml.is_empty() {
            xf.push_str(" applyAlignment=\"1\">");
            xf.push_str(&align_xml);
            xf.push_str("</xf>");
        } else {
            xf.push_str("/>");
        }

        if let Some(&idx) = self.xf_map.get(&xf) {
            return idx;
        }
        let idx = self.xfs.len();
        self.xf_map.insert(xf.clone(), idx);
        self.xfs.push(xf);
        idx
    }

    pub fn build_xml(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(2048);
        out.extend_from_slice(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n");
        out.extend_from_slice(
            b"<styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">",
        );
        if !self.num_fmts.is_empty() {
            out.extend_from_slice(
                format!("<numFmts count=\"{}\">", self.num_fmts.len()).as_bytes(),
            );
            for (id, code) in &self.num_fmts {
                out.extend_from_slice(
                    format!("<numFmt numFmtId=\"{id}\" formatCode=\"").as_bytes(),
                );
                write_escaped_xml_fast(&mut out, code, false);
                out.extend_from_slice(b"\"/>");
            }
            out.extend_from_slice(b"</numFmts>");
        }
        out.extend_from_slice(format!("<fonts count=\"{}\">", self.fonts.len()).as_bytes());
        for f in &self.fonts {
            out.extend_from_slice(f.as_bytes());
        }
        out.extend_from_slice(format!("</fonts><fills count=\"{}\">", self.fills.len()).as_bytes());
        for f in &self.fills {
            out.extend_from_slice(f.as_bytes());
        }
        out.extend_from_slice(
            format!("</fills><borders count=\"{}\">", self.borders.len()).as_bytes(),
        );
        for b in &self.borders {
            out.extend_from_slice(b.as_bytes());
        }
        out.extend_from_slice(
            b"</borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs>",
        );
        out.extend_from_slice(format!("<cellXfs count=\"{}\">", self.xfs.len()).as_bytes());
        for x in &self.xfs {
            out.extend_from_slice(x.as_bytes());
        }
        out.extend_from_slice(
            b"</cellXfs><cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles></styleSheet>",
        );
        out
    }
}

pub struct SharedStringsBuilder {
    list: Vec<String>,
    map: HashMap<String, usize>,
    total_count: usize,
}

impl Default for SharedStringsBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedStringsBuilder {
    pub fn new() -> Self {
        Self {
            list: Vec::new(),
            map: HashMap::new(),
            total_count: 0,
        }
    }

    pub fn intern(&mut self, s: &str) -> usize {
        self.total_count += 1;
        if let Some(&idx) = self.map.get(s) {
            return idx;
        }
        let idx = self.list.len();
        self.list.push(s.to_owned());
        self.map.insert(s.to_owned(), idx);
        idx
    }

    pub fn unique_count(&self) -> usize {
        self.list.len()
    }

    pub fn map_ref(&self) -> &HashMap<String, usize> {
        &self.map
    }

    pub fn build_xml(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.list.len() * 24 + 256);
        out.extend_from_slice(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n");
        out.extend_from_slice(
            format!(
                "<sst xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" count=\"{}\" uniqueCount=\"{}\">",
                self.total_count,
                self.list.len()
            )
            .as_bytes(),
        );
        for s in &self.list {
            let needs_preserve = !s.is_empty()
                && (s.as_bytes()[0] <= 32 || s.as_bytes()[s.len() - 1] <= 32 || s.contains('\n'));
            if needs_preserve {
                out.extend_from_slice(b"<si><t xml:space=\"preserve\">");
            } else {
                out.extend_from_slice(b"<si><t>");
            }
            write_escaped_xml_fast(&mut out, s, true);
            out.extend_from_slice(b"</t></si>");
        }
        out.extend_from_slice(b"</sst>");
        out
    }
}

#[inline]
pub(crate) fn write_cell_ref_fast(out: &mut Vec<u8>, row: usize, col: usize) {
    write_col_letters_fast(out, col);
    let mut ib = itoa::Buffer::new();
    out.extend_from_slice(ib.format(row + 1).as_bytes());
}

#[inline]
pub(crate) fn compress_raw_deflate_block(
    xml: &[u8],
    level: u32,
    is_final: bool,
) -> Result<Vec<u8>, XlsxError> {
    let mut comp = Compress::new(Compression::new(level.min(9)), false);
    let mut out = Vec::with_capacity(xml.len() / 2 + 256);
    while (comp.total_in() as usize) < xml.len() {
        let in_off = comp.total_in() as usize;
        if out.len() == out.capacity() {
            out.reserve((xml.len() - in_off).max(16_384));
        }
        let status = comp
            .compress_vec(&xml[in_off..], &mut out, FlushCompress::None)
            .map_err(|e| XlsxError::Format(format!("DEFLATE compress error: {e}")))?;
        if matches!(status, Status::BufError) && out.len() == out.capacity() {
            out.reserve(65_536);
        }
    }
    let flush = if is_final {
        FlushCompress::Finish
    } else {
        FlushCompress::Sync
    };
    loop {
        if out.capacity() - out.len() < 4096 {
            out.reserve(16_384);
        }
        let status = comp
            .compress_vec(&[], &mut out, flush)
            .map_err(|e| XlsxError::Format(format!("DEFLATE flush error: {e}")))?;
        if is_final {
            if matches!(status, Status::StreamEnd) {
                break;
            }
        } else if !matches!(status, Status::BufError) && out.len() < out.capacity() {
            break;
        }
        out.reserve(16_384);
    }
    Ok(out)
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn encode_cell_xml_worker(
    out: &mut Vec<u8>,
    row_idx: usize,
    col_idx: usize,
    cell: &CellInput,
    date1904: bool,
    date_xf_index: usize,
    sst_map: Option<&HashMap<String, usize>>,
    fenc: &mut FloatEncoder,
) {
    let mut inner = cell;
    let mut formula_str: Option<&str> = None;

    if let CellInput::Formula { formula, val } = inner {
        formula_str = Some(formula.as_str());
        inner = val.as_ref();
    }

    if matches!(inner, CellInput::Null) {
        if let Some(f) = formula_str {
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            out.extend_from_slice(b"\"><f>");
            write_escaped_xml_fast(out, f, false);
            out.extend_from_slice(b"</f></c>");
        }
        return;
    }

    out.extend_from_slice(b"<c r=\"");
    write_cell_ref_fast(out, row_idx, col_idx);
    out.push(b'"');

    if let CellInput::Date(_) = inner {
        let mut ib = itoa::Buffer::new();
        out.extend_from_slice(b" s=\"");
        out.extend_from_slice(ib.format(date_xf_index).as_bytes());
        out.push(b'"');
    }

    let write_formula = |out: &mut Vec<u8>| {
        if let Some(f) = formula_str {
            out.extend_from_slice(b"<f>");
            write_escaped_xml_fast(out, f, false);
            out.extend_from_slice(b"</f>");
        }
    };

    match inner {
        CellInput::Null => {}
        CellInput::Int(iv) => {
            out.push(b'>');
            write_formula(out);
            let mut ib = itoa::Buffer::new();
            out.extend_from_slice(b"<v>");
            out.extend_from_slice(ib.format(*iv).as_bytes());
            out.extend_from_slice(b"</v></c>");
        }
        CellInput::Float(fv) => {
            if !fv.is_finite() {
                out.extend_from_slice(b" t=\"e\">");
                write_formula(out);
                out.extend_from_slice(if fv.is_nan() {
                    b"<v>#NUM!</v></c>"
                } else {
                    b"<v>#DIV/0!</v></c>"
                });
            } else {
                out.push(b'>');
                write_formula(out);
                out.extend_from_slice(b"<v>");
                fenc.write(out, *fv);
                out.extend_from_slice(b"</v></c>");
            }
        }
        CellInput::Bool(bv) => {
            out.extend_from_slice(b" t=\"b\">");
            write_formula(out);
            out.extend_from_slice(if *bv {
                b"<v>1</v></c>"
            } else {
                b"<v>0</v></c>"
            });
        }
        CellInput::Date(dp) => {
            out.push(b'>');
            write_formula(out);
            let serial = date_parts_to_serial(*dp, date1904);
            out.extend_from_slice(b"<v>");
            fenc.write(out, serial);
            out.extend_from_slice(b"</v></c>");
        }
        CellInput::Error(code) => {
            out.extend_from_slice(b" t=\"e\">");
            write_formula(out);
            out.extend_from_slice(b"<v>");
            write_escaped_xml_fast(out, code, false);
            out.extend_from_slice(b"</v></c>");
        }
        CellInput::Str(s) => {
            if formula_str.is_some() {
                out.extend_from_slice(b" t=\"str\">");
                write_formula(out);
                out.extend_from_slice(b"<v>");
                write_escaped_xml_fast(out, s, true);
                out.extend_from_slice(b"</v></c>");
            } else if let Some(smap) = sst_map
                && let Some(&idx) = smap.get(s.as_str())
            {
                let mut ib = itoa::Buffer::new();
                out.extend_from_slice(b" t=\"s\"><v>");
                out.extend_from_slice(ib.format(idx).as_bytes());
                out.extend_from_slice(b"</v></c>");
            } else {
                let needs_preserve = !s.is_empty()
                    && (s.as_bytes()[0] <= 32
                        || s.as_bytes()[s.len() - 1] <= 32
                        || s.contains('\n'));
                if needs_preserve {
                    out.extend_from_slice(b" t=\"inlineStr\"><is><t xml:space=\"preserve\">");
                } else {
                    out.extend_from_slice(b" t=\"inlineStr\"><is><t>");
                }
                write_escaped_xml_fast(out, s, true);
                out.extend_from_slice(b"</t></is></c>");
            }
        }
        CellInput::Formula { .. } | CellInput::Styled { .. } => {}
    }
}

#[inline]
#[allow(clippy::too_many_arguments)]
pub fn encode_cell_xml(
    out: &mut Vec<u8>,
    row_idx: usize,
    col_idx: usize,
    cell: &CellInput,
    date1904: bool,
    styles: &mut StylesBuilder,
    mut sst: Option<&mut SharedStringsBuilder>,
    hyperlinks: &mut Vec<(String, String)>,
) {
    let mut inner = cell;
    let mut style_idx = 0usize;
    let mut formula_str: Option<&str> = None;

    if let CellInput::Styled {
        val,
        style,
        hyperlink,
    } = cell
    {
        if let Some(st) = style {
            style_idx = styles.intern_style(st);
        }
        if let Some(url) = hyperlink {
            let mut r_ref = Vec::with_capacity(8);
            write_cell_ref_fast(&mut r_ref, row_idx, col_idx);
            hyperlinks.push((String::from_utf8_lossy(&r_ref).into_owned(), url.clone()));
        }
        inner = val.as_ref();
    }
    if let CellInput::Formula { formula, val } = inner {
        formula_str = Some(formula.as_str());
        inner = val.as_ref();
    }

    if matches!(inner, CellInput::Null) {
        if let Some(f) = formula_str {
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            out.push(b'"');
            if style_idx > 0 {
                let mut ib = itoa::Buffer::new();
                out.extend_from_slice(b" s=\"");
                out.extend_from_slice(ib.format(style_idx).as_bytes());
                out.push(b'"');
            }
            out.extend_from_slice(b"><f>");
            write_escaped_xml_fast(out, f, false);
            out.extend_from_slice(b"</f></c>");
        } else if style_idx > 0 {
            out.extend_from_slice(b"<c r=\"");
            write_cell_ref_fast(out, row_idx, col_idx);
            let mut ib = itoa::Buffer::new();
            out.extend_from_slice(b"\" s=\"");
            out.extend_from_slice(ib.format(style_idx).as_bytes());
            out.extend_from_slice(b"\"/>");
        }
        return;
    }

    out.extend_from_slice(b"<c r=\"");
    write_cell_ref_fast(out, row_idx, col_idx);
    out.push(b'"');

    if let CellInput::Date(_) = inner {
        let s_idx = if style_idx > 0 {
            style_idx
        } else {
            styles.date_xf_index
        };
        let mut ib = itoa::Buffer::new();
        out.extend_from_slice(b" s=\"");
        out.extend_from_slice(ib.format(s_idx).as_bytes());
        out.push(b'"');
    } else if style_idx > 0 {
        let mut ib = itoa::Buffer::new();
        out.extend_from_slice(b" s=\"");
        out.extend_from_slice(ib.format(style_idx).as_bytes());
        out.push(b'"');
    }

    let write_formula = |out: &mut Vec<u8>| {
        if let Some(f) = formula_str {
            out.extend_from_slice(b"<f>");
            write_escaped_xml_fast(out, f, false);
            out.extend_from_slice(b"</f>");
        }
    };

    match inner {
        CellInput::Null => {
            if formula_str.is_some() {
                out.push(b'>');
                write_formula(out);
                out.extend_from_slice(b"</c>");
            } else if style_idx > 0 {
                out.extend_from_slice(b"/>");
            } else {
                // strip trailing `<c r="..."` not emitted; rewind nothing? Wait: <c r="A1" was pushed at 484!
                out.extend_from_slice(b"/>");
            }
        }
        CellInput::Int(iv) => {
            out.push(b'>');
            write_formula(out);
            let mut ib = itoa::Buffer::new();
            out.extend_from_slice(b"<v>");
            out.extend_from_slice(ib.format(*iv).as_bytes());
            out.extend_from_slice(b"</v></c>");
        }
        CellInput::Float(fv) => {
            if !fv.is_finite() {
                out.extend_from_slice(b" t=\"e\">");
                write_formula(out);
                out.extend_from_slice(if fv.is_nan() {
                    b"<v>#NUM!</v></c>"
                } else {
                    b"<v>#DIV/0!</v></c>"
                });
            } else {
                out.push(b'>');
                write_formula(out);
                let mut rb = ryu::Buffer::new();
                out.extend_from_slice(b"<v>");
                out.extend_from_slice(rb.format(*fv).as_bytes());
                out.extend_from_slice(b"</v></c>");
            }
        }
        CellInput::Bool(bv) => {
            out.extend_from_slice(b" t=\"b\">");
            write_formula(out);
            out.extend_from_slice(if *bv {
                b"<v>1</v></c>"
            } else {
                b"<v>0</v></c>"
            });
        }
        CellInput::Date(dp) => {
            out.push(b'>');
            write_formula(out);
            let serial = date_parts_to_serial(*dp, date1904);
            let mut rb = ryu::Buffer::new();
            out.extend_from_slice(b"<v>");
            out.extend_from_slice(rb.format(serial).as_bytes());
            out.extend_from_slice(b"</v></c>");
        }
        CellInput::Error(code) => {
            out.extend_from_slice(b" t=\"e\">");
            write_formula(out);
            out.extend_from_slice(b"<v>");
            write_escaped_xml_fast(out, code, false);
            out.extend_from_slice(b"</v></c>");
        }
        CellInput::Str(s) => {
            if formula_str.is_some() {
                out.extend_from_slice(b" t=\"str\">");
                write_formula(out);
                out.extend_from_slice(b"<v>");
                write_escaped_xml_fast(out, s, true);
                out.extend_from_slice(b"</v></c>");
            } else if let Some(ref mut sb) = sst {
                let idx = sb.intern(s);
                let mut ib = itoa::Buffer::new();
                out.extend_from_slice(b" t=\"s\"><v>");
                out.extend_from_slice(ib.format(idx).as_bytes());
                out.extend_from_slice(b"</v></c>");
            } else {
                let needs_preserve = !s.is_empty()
                    && (s.as_bytes()[0] <= 32
                        || s.as_bytes()[s.len() - 1] <= 32
                        || s.contains('\n'));
                if needs_preserve {
                    out.extend_from_slice(b" t=\"inlineStr\"><is><t xml:space=\"preserve\">");
                } else {
                    out.extend_from_slice(b" t=\"inlineStr\"><is><t>");
                }
                write_escaped_xml_fast(out, s, true);
                out.extend_from_slice(b"</t></is></c>");
            }
        }
        CellInput::Formula { .. } | CellInput::Styled { .. } => {}
    }
}

pub fn build_package_meta_files(
    sheet_names: &[String],
    has_shared_strings: bool,
    date1904: bool,
    sheet_hyperlinks: &[Vec<(String, String)>],
) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    let sheet_count = sheet_names.len();

    let mut ct = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
         <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
         <Default Extension=\"xml\" ContentType=\"application/xml\"/>\
         <Override PartName=\"/xl/workbook.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml\"/>\
         <Override PartName=\"/xl/styles.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml\"/>",
    );
    if has_shared_strings {
        ct.push_str(
            "<Override PartName=\"/xl/sharedStrings.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml\"/>",
        );
    }
    for i in 1..=sheet_count {
        ct.push_str(&format!(
            "<Override PartName=\"/xl/worksheets/sheet{i}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml\"/>"
        ));
    }
    ct.push_str("</Types>");
    files.push(("[Content_Types].xml".to_owned(), ct.into_bytes()));

    let root_rels = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
         <Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/>\
         </Relationships>";
    files.push(("_rels/.rels".to_owned(), root_rels.as_bytes().to_vec()));

    let mut wb = Vec::with_capacity(512);
    wb.extend_from_slice(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<workbook xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><workbookPr");
    if date1904 {
        wb.extend_from_slice(b" date1904=\"1\"");
    }
    wb.extend_from_slice(b"/><sheets>");
    for (i, name) in sheet_names.iter().enumerate() {
        wb.extend_from_slice(b"<sheet name=\"");
        write_escaped_xml_fast(&mut wb, name, false);
        wb.extend_from_slice(
            format!("\" sheetId=\"{}\" r:id=\"rId{}\"/>", i + 1, i + 1).as_bytes(),
        );
    }
    wb.extend_from_slice(b"</sheets></workbook>");
    files.push(("xl/workbook.xml".to_owned(), wb));

    let mut wb_rels = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n\
         <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">",
    );
    let mut r_id = 1usize;
    for i in 1..=sheet_count {
        wb_rels.push_str(&format!(
            "<Relationship Id=\"rId{r_id}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet{i}.xml\"/>"
        ));
        r_id += 1;
    }
    wb_rels.push_str(&format!(
        "<Relationship Id=\"rId{r_id}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/>"
    ));
    r_id += 1;
    if has_shared_strings {
        wb_rels.push_str(&format!(
            "<Relationship Id=\"rId{r_id}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings\" Target=\"sharedStrings.xml\"/>"
        ));
    }
    wb_rels.push_str("</Relationships>");
    files.push((
        "xl/_rels/workbook.xml.rels".to_owned(),
        wb_rels.into_bytes(),
    ));

    for (idx, hls) in sheet_hyperlinks.iter().enumerate() {
        if hls.is_empty() {
            continue;
        }
        let mut sr = Vec::with_capacity(512);
        sr.extend_from_slice(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">");
        for (hl_idx, (_cell_ref, target)) in hls.iter().enumerate() {
            sr.extend_from_slice(format!("<Relationship Id=\"rId{}\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink\" Target=\"", hl_idx + 1).as_bytes());
            write_escaped_xml_fast(&mut sr, target, false);
            sr.extend_from_slice(b"\" TargetMode=\"External\"/>");
        }
        sr.extend_from_slice(b"</Relationships>");
        files.push((format!("xl/worksheets/_rels/sheet{}.xml.rels", idx + 1), sr));
    }

    files
}

pub fn write_workbook<W: Write>(
    writer: W,
    sheets: &[SheetInput],
    use_shared_strings: bool,
    compression_level: u32,
    date1904: bool,
    force_zip64: bool,
) -> Result<W, XlsxError> {
    let sheet_names: Vec<String> = sheets.iter().map(|s| s.name.clone()).collect();
    validate_sheet_names(&sheet_names)?;

    let mut styles = StylesBuilder::new();
    let mut sst = if use_shared_strings {
        Some(SharedStringsBuilder::new())
    } else {
        None
    };

    let mut zip = ZipStreamWriter::new(writer, compression_level, force_zip64);
    let mut all_hyperlinks = Vec::with_capacity(sheets.len());

    // Stream each worksheet directly into the ZIP writer via a 256KB XML buffer
    let mut xml_buf = Vec::with_capacity(256 * 1024);
    for (idx, s) in sheets.iter().enumerate() {
        let mut head_buf = Vec::with_capacity(4096);
        head_buf.extend_from_slice(b"<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n<worksheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\">");

        if let Some((fy, fx)) = s.freeze_pane
            && (fy > 0 || fx > 0)
        {
            head_buf.extend_from_slice(b"<sheetViews><sheetView workbookViewId=\"0\"><pane");
            if fx > 0 {
                head_buf.extend_from_slice(format!(" xSplit=\"{fx}\"").as_bytes());
            }
            if fy > 0 {
                head_buf.extend_from_slice(format!(" ySplit=\"{fy}\"").as_bytes());
            }
            head_buf.extend_from_slice(b" topLeftCell=\"");
            write_cell_ref_fast(&mut head_buf, fy, fx);
            let active = if fy > 0 && fx > 0 {
                "bottomRight"
            } else if fy > 0 {
                "bottomLeft"
            } else {
                "topRight"
            };
            head_buf.extend_from_slice(
                format!("\" activePane=\"{active}\" state=\"frozen\"/></sheetView></sheetViews>")
                    .as_bytes(),
            );
        }

        if !s.col_widths.is_empty() {
            head_buf.extend_from_slice(b"<cols>");
            for cw in &s.col_widths {
                head_buf.extend_from_slice(
                    format!(
                        "<col min=\"{}\" max=\"{}\" width=\"{}\" customWidth=\"1\"/>",
                        cw.min, cw.max, cw.width
                    )
                    .as_bytes(),
                );
            }
            head_buf.extend_from_slice(b"</cols>");
        }

        head_buf.extend_from_slice(b"<sheetData>");
        let mut xml_row = 0usize;
        let mut max_cols = 0usize;
        let mut sheet_hls = Vec::new();
        let mut ib = itoa::Buffer::new();

        if let Some(ref headers) = s.headers
            && !headers.is_empty()
        {
            max_cols = headers.len();
            head_buf.extend_from_slice(b"<row r=\"");
            head_buf.extend_from_slice(ib.format(xml_row + 1).as_bytes());
            head_buf.extend_from_slice(b"\">");
            for (c, h) in headers.iter().enumerate() {
                let cell = CellInput::Str(h.clone());
                encode_cell_xml(
                    &mut head_buf,
                    xml_row,
                    c,
                    &cell,
                    date1904,
                    &mut styles,
                    sst.as_mut(),
                    &mut sheet_hls,
                );
            }
            head_buf.extend_from_slice(b"</row>");
            xml_row += 1;
        }

        let threads = default_threads().min(8);
        let approx_cols = s.rows.first().map_or(0, Vec::len).max(max_cols);
        let approx_cells = s.rows.len().saturating_mul(approx_cols);
        let mut can_parallel = threads > 1 && approx_cells >= 25_000 && !s.rows.is_empty();
        if can_parallel {
            'check_styled: for row in &s.rows {
                for cell in row {
                    if matches!(cell, CellInput::Styled { .. }) {
                        can_parallel = false;
                        break 'check_styled;
                    }
                }
            }
        }

        if can_parallel {
            for row in &s.rows {
                if row.len() > max_cols {
                    max_cols = row.len();
                }
                if let Some(ref mut sb) = sst {
                    for cell in row {
                        if let CellInput::Str(st) = cell {
                            sb.intern(st);
                        }
                    }
                }
            }

            let mut tail_buf = Vec::with_capacity(256);
            tail_buf.extend_from_slice(b"</sheetData>");
            let total_xml_rows = xml_row + s.rows.len();
            if let Some(ref af) = s.auto_filter {
                tail_buf.extend_from_slice(b"<autoFilter ref=\"");
                write_escaped_xml_fast(&mut tail_buf, af, false);
                tail_buf.extend_from_slice(b"\"/>");
            } else if s.auto_filter_all {
                tail_buf.extend_from_slice(b"<autoFilter ref=\"A1:");
                write_col_letters_fast(&mut tail_buf, max_cols.saturating_sub(1));
                tail_buf.extend_from_slice(ib.format(total_xml_rows.max(1)).as_bytes());
                tail_buf.extend_from_slice(b"\"/>");
            }
            if !s.merges.is_empty() {
                tail_buf.extend_from_slice(
                    format!("<mergeCells count=\"{}\">", s.merges.len()).as_bytes(),
                );
                for m in &s.merges {
                    tail_buf.extend_from_slice(b"<mergeCell ref=\"");
                    write_escaped_xml_fast(&mut tail_buf, m, false);
                    tail_buf.extend_from_slice(b"\"/>");
                }
                tail_buf.extend_from_slice(b"</mergeCells>");
            }
            tail_buf.extend_from_slice(b"</worksheet>");

            let n_workers = threads.min(s.rows.len());
            let chunk_rows = s.rows.len().div_ceil(n_workers);
            let mut ranges = Vec::with_capacity(n_workers);
            let mut start_r = 0usize;
            while start_r < s.rows.len() {
                let end_r = (start_r + chunk_rows).min(s.rows.len());
                ranges.push((start_r, end_r));
                start_r = end_r;
            }
            let num_chunks = ranges.len();
            type PigzChunkResult = Option<Result<(Vec<u8>, CrcHasher, usize), XlsxError>>;
            let mut results: Vec<PigzChunkResult> = (0..num_chunks).map(|_| None).collect();
            let sst_map_ref = sst.as_ref().map(|sb| sb.map_ref());
            let date_xf_index = styles.date_xf_index;
            let head_ref = &head_buf;
            let tail_ref = &tail_buf;
            let rows_ref = &s.rows;

            std::thread::scope(|scope| {
                for (c_idx, (slot, &(r_start, r_end))) in
                    results.iter_mut().zip(ranges.iter()).enumerate()
                {
                    let is_first = c_idx == 0;
                    let is_last = c_idx + 1 == num_chunks;
                    scope.spawn(move || {
                        let est = (r_end - r_start) * approx_cols.max(1) * 28 + 1024;
                        let mut xbuf = Vec::with_capacity(est);
                        if is_first {
                            xbuf.extend_from_slice(head_ref);
                        }
                        let mut ib_w = itoa::Buffer::new();
                        let mut fenc = FloatEncoder::new();
                        for (rel_r, row) in rows_ref[r_start..r_end].iter().enumerate() {
                            let cur_row = xml_row + r_start + rel_r;
                            xbuf.extend_from_slice(b"<row r=\"");
                            xbuf.extend_from_slice(ib_w.format(cur_row + 1).as_bytes());
                            xbuf.extend_from_slice(b"\">");
                            for (c, cell) in row.iter().enumerate() {
                                encode_cell_xml_worker(
                                    &mut xbuf,
                                    cur_row,
                                    c,
                                    cell,
                                    date1904,
                                    date_xf_index,
                                    sst_map_ref,
                                    &mut fenc,
                                );
                            }
                            xbuf.extend_from_slice(b"</row>");
                        }
                        if is_last {
                            xbuf.extend_from_slice(tail_ref);
                        }
                        let mut ch = CrcHasher::new();
                        ch.update(&xbuf);
                        let part_len = xbuf.len();
                        if compression_level == 0 {
                            *slot = Some(Ok((xbuf, ch, part_len)));
                        } else {
                            *slot = Some(
                                compress_raw_deflate_block(&xbuf, compression_level, is_last)
                                    .map(|comp| (comp, ch, part_len)),
                            );
                        }
                    });
                }
            });

            let mut parts = Vec::with_capacity(num_chunks);
            let mut total_bytes_comp = 0usize;
            let mut uncomp_total = 0u64;
            let mut crc_total = CrcHasher::new();
            for res in results {
                let (part_bytes, part_hasher, part_len) = res.unwrap()?;
                total_bytes_comp += part_bytes.len();
                uncomp_total += part_len as u64;
                crc_total.combine(&part_hasher);
                parts.push(part_bytes);
            }
            let mut combined = Vec::with_capacity(total_bytes_comp);
            for p in parts {
                combined.extend_from_slice(&p);
            }
            let method = if compression_level == 0 { 0u16 } else { 8u16 };
            zip.write_precompressed_entry(
                &format!("xl/worksheets/sheet{}.xml", idx + 1),
                &combined,
                uncomp_total,
                crc_total.finalize(),
                method,
            )?;
            all_hyperlinks.push(sheet_hls);
            continue;
        }

        zip.begin_stream_entry(&format!("xl/worksheets/sheet{}.xml", idx + 1))?;
        xml_buf.clear();
        xml_buf.extend_from_slice(&head_buf);

        for row in &s.rows {
            if row.len() > max_cols {
                max_cols = row.len();
            }
            xml_buf.extend_from_slice(b"<row r=\"");
            xml_buf.extend_from_slice(ib.format(xml_row + 1).as_bytes());
            xml_buf.extend_from_slice(b"\">");
            for (c, cell) in row.iter().enumerate() {
                encode_cell_xml(
                    &mut xml_buf,
                    xml_row,
                    c,
                    cell,
                    date1904,
                    &mut styles,
                    sst.as_mut(),
                    &mut sheet_hls,
                );
            }
            xml_buf.extend_from_slice(b"</row>");
            xml_row += 1;

            if xml_buf.len() >= 256 * 1024 {
                zip.write_stream_chunk(&xml_buf)?;
                xml_buf.clear();
            }
        }

        xml_buf.extend_from_slice(b"</sheetData>");
        if let Some(ref af) = s.auto_filter {
            xml_buf.extend_from_slice(b"<autoFilter ref=\"");
            write_escaped_xml_fast(&mut xml_buf, af, false);
            xml_buf.extend_from_slice(b"\"/>");
        } else if s.auto_filter_all {
            xml_buf.extend_from_slice(b"<autoFilter ref=\"A1:");
            write_col_letters_fast(&mut xml_buf, max_cols.saturating_sub(1));
            xml_buf.extend_from_slice(ib.format(xml_row.max(1)).as_bytes());
            xml_buf.extend_from_slice(b"\"/>");
        }

        if !s.merges.is_empty() {
            xml_buf
                .extend_from_slice(format!("<mergeCells count=\"{}\">", s.merges.len()).as_bytes());
            for m in &s.merges {
                xml_buf.extend_from_slice(b"<mergeCell ref=\"");
                write_escaped_xml_fast(&mut xml_buf, m, false);
                xml_buf.extend_from_slice(b"\"/>");
            }
            xml_buf.extend_from_slice(b"</mergeCells>");
        }

        if !sheet_hls.is_empty() {
            xml_buf.extend_from_slice(b"<hyperlinks>");
            for (hl_idx, (cell_ref, _)) in sheet_hls.iter().enumerate() {
                xml_buf.extend_from_slice(
                    format!("<hyperlink ref=\"{cell_ref}\" r:id=\"rId{}\"/>", hl_idx + 1)
                        .as_bytes(),
                );
            }
            xml_buf.extend_from_slice(b"</hyperlinks>");
        }

        xml_buf.extend_from_slice(b"</worksheet>");
        zip.write_stream_chunk(&xml_buf)?;
        zip.end_stream_entry()?;
        all_hyperlinks.push(sheet_hls);
    }

    let has_sst = sst.as_ref().is_some_and(|s| s.unique_count() > 0);
    let meta = build_package_meta_files(&sheet_names, has_sst, date1904, &all_hyperlinks);
    for (p, data) in meta {
        zip.write_entry(&p, &data)?;
    }
    zip.write_entry("xl/styles.xml", &styles.build_xml())?;
    if has_sst && let Some(ref sb) = sst {
        zip.write_entry("xl/sharedStrings.xml", &sb.build_xml())?;
    }

    zip.finish()
}
