use std::collections::HashMap;

use memchr::memchr;

use super::XlsxError;
use super::dates::{is_builtin_date_num_fmt_id, is_date_format_code};
use super::xml::{
    decode_excel_escapes, decode_xml_entities, decode_xml_text, find_tag_end, strip_ns_prefix,
    validate_no_dtd,
};
use super::zip::OwnedZipArchive;

#[derive(Clone, Debug)]
pub struct SheetMeta {
    pub name: String,
    pub sheet_id: u64,
    pub r_id: String,
    pub target: String,
    pub state: String,
}

#[derive(Clone, Debug)]
pub struct DefinedName {
    pub name: String,
    pub formula: String,
    pub local_sheet_id: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct TableDef {
    pub name: String,
    pub sheet_idx: usize,
    pub r0: usize,
    pub c0: usize,
    pub r1: usize,
    pub c1: usize,
    pub header_row_count: usize,
    pub totals_row_count: usize,
    pub columns: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct WorkbookInfo {
    pub date1904: bool,
    pub sheets: Vec<SheetMeta>,
    pub defined_names: Vec<DefinedName>,
    pub styles_path: Option<String>,
    pub shared_strings_path: Option<String>,
}

#[derive(Clone, Debug)]
pub struct MergeRange {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
    pub ref_str: String,
}

#[derive(Clone, Debug)]
pub struct HyperlinkInfo {
    pub ref_str: String,
    pub row: usize,
    pub col: usize,
    pub target: String,
    pub display: Option<String>,
    pub tooltip: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ColWidthInfo {
    pub min: u32,
    pub max: u32,
    pub width: f64,
    pub custom_width: bool,
}

#[derive(Clone, Debug, Default)]
pub struct SheetMetadata {
    pub merges: Vec<MergeRange>,
    pub hyperlinks: Vec<HyperlinkInfo>,
    pub col_widths: Vec<ColWidthInfo>,
    pub freeze_pane: Option<(usize, usize)>,
    pub auto_filter: Option<String>,
}

#[inline]
pub fn parse_cell_ref_bytes(b: &[u8]) -> (usize, usize) {
    let mut i = 0usize;
    let mut col = 0usize;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_uppercase() {
            col = col
                .saturating_mul(26)
                .saturating_add((c - b'A' + 1) as usize);
            i += 1;
        } else if c.is_ascii_lowercase() {
            col = col
                .saturating_mul(26)
                .saturating_add((c - b'a' + 1) as usize);
            i += 1;
        } else {
            break;
        }
    }
    let mut row = 0usize;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_digit() {
            row = row.saturating_mul(10).saturating_add((c - b'0') as usize);
            i += 1;
        } else {
            break;
        }
    }
    (row.saturating_sub(1), col.saturating_sub(1))
}

pub fn parse_cell_ref_strict(b: &[u8]) -> Result<(usize, usize), XlsxError> {
    let mut i = 0usize;
    let mut col = 0usize;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_uppercase() {
            col = col
                .saturating_mul(26)
                .saturating_add((c - b'A' + 1) as usize);
            i += 1;
        } else if c.is_ascii_lowercase() {
            col = col
                .saturating_mul(26)
                .saturating_add((c - b'a' + 1) as usize);
            i += 1;
        } else {
            break;
        }
    }
    if i == 0 || i >= b.len() || col == 0 || col > 16_384 {
        return Err(XlsxError::Format(format!(
            "Invalid or out-of-bounds cell reference: {}",
            String::from_utf8_lossy(b)
        )));
    }
    let mut row = 0usize;
    let r_start = i;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_digit() {
            row = row.saturating_mul(10).saturating_add((c - b'0') as usize);
            i += 1;
        } else {
            return Err(XlsxError::Format(format!(
                "Invalid cell reference: {}",
                String::from_utf8_lossy(b)
            )));
        }
    }
    if i == r_start || row == 0 || row > 1_048_576 {
        return Err(XlsxError::Format(format!(
            "Invalid or out-of-bounds cell reference: {}",
            String::from_utf8_lossy(b)
        )));
    }
    Ok((row - 1, col - 1))
}

pub fn parse_range_ref(ref_str: &str) -> MergeRange {
    let clean = ref_str.replace('$', "");
    if let Some(colon) = clean.find(':') {
        let (r1, c1) = parse_cell_ref_bytes(&clean.as_bytes()[..colon]);
        let (r2, c2) = parse_cell_ref_bytes(&clean.as_bytes()[colon + 1..]);
        MergeRange {
            start_row: r1.min(r2),
            start_col: c1.min(c2),
            end_row: r1.max(r2),
            end_col: c1.max(c2),
            ref_str: clean,
        }
    } else {
        let (r, c) = parse_cell_ref_bytes(clean.as_bytes());
        MergeRange {
            start_row: r,
            start_col: c,
            end_row: r,
            end_col: c,
            ref_str: clean,
        }
    }
}

#[inline]
pub fn write_col_letters(out: &mut Vec<u8>, col: usize) {
    let mut buf = [0u8; 4];
    let mut n = col + 1;
    let mut idx = 4usize;
    while n > 0 {
        idx -= 1;
        let rem = (n - 1) % 26;
        buf[idx] = b'A' + (rem as u8);
        n = (n - 1) / 26;
    }
    out.extend_from_slice(&buf[idx..]);
}

#[inline]
pub fn write_cell_ref(out: &mut Vec<u8>, row: usize, col: usize) {
    write_col_letters(out, col);
    let mut itoa_buf = itoa::Buffer::new();
    out.extend_from_slice(itoa_buf.format(row + 1).as_bytes());
}

#[inline]
fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_target(raw: &str) -> Result<String, XlsxError> {
    if !raw.contains('%') {
        return Ok(raw.to_owned());
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(XlsxError::Format(format!(
                    "Malformed percent-encoding in relationship target: {raw}"
                )));
            }
            let h1 = hex_nibble(bytes[i + 1]).ok_or_else(|| {
                XlsxError::Format(format!(
                    "Malformed percent-encoding in relationship target: {raw}"
                ))
            })?;
            let h2 = hex_nibble(bytes[i + 2]).ok_or_else(|| {
                XlsxError::Format(format!(
                    "Malformed percent-encoding in relationship target: {raw}"
                ))
            })?;
            out.push((h1 << 4) | h2);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| {
        XlsxError::Format(format!(
            "Invalid UTF-8 in percent-encoded relationship target: {raw}"
        ))
    })
}

pub fn normalize_target_path(base_dir: &str, target: &str) -> Result<String, XlsxError> {
    let decoded = percent_decode_target(target)?;
    if decoded.contains('\0') {
        return Err(XlsxError::Security(format!(
            "Invalid NUL byte in relationship target: {target}"
        )));
    }
    let clean = decoded.replace('\\', "/");
    let mut stack: Vec<&str> = Vec::new();
    let rest = if let Some(stripped) = clean.strip_prefix('/') {
        stripped
    } else {
        if !base_dir.is_empty() {
            for p in base_dir.split('/') {
                if !p.is_empty() && p != "." {
                    stack.push(p);
                }
            }
        }
        clean.as_str()
    };
    for p in rest.split('/') {
        if p.is_empty() || p == "." {
            continue;
        }
        if p == ".." {
            if stack.pop().is_none() {
                return Err(XlsxError::Security(format!(
                    "Relationship target traverses past package root: {target}"
                )));
            }
        } else {
            stack.push(p);
        }
    }
    Ok(stack.join("/"))
}

pub fn parse_attrs_map(buf: &[u8]) -> Result<Vec<(String, String)>, XlsxError> {
    let mut out = Vec::new();
    let mut i = 0usize;
    let len = buf.len();
    while i < len {
        while i < len && buf[i] <= 32 {
            i += 1;
        }
        if i >= len {
            break;
        }
        let k_start = i;
        while i < len && buf[i] != b'=' && buf[i] > 32 {
            i += 1;
        }
        let k_end = i;
        while i < len && buf[i] <= 32 {
            i += 1;
        }
        if i >= len || buf[i] != b'=' {
            continue;
        }
        i += 1;
        while i < len && buf[i] <= 32 {
            i += 1;
        }
        if i >= len {
            break;
        }
        let q = buf[i];
        if q != b'"' && q != b'\'' {
            return Err(XlsxError::Format(
                "Malformed XML attribute quote".to_owned(),
            ));
        }
        i += 1;
        let v_start = i;
        let Some(rel_end) = memchr(q, &buf[v_start..]) else {
            return Err(XlsxError::Format(
                "Unterminated XML attribute value".to_owned(),
            ));
        };
        let v_end = v_start + rel_end;
        let key_bytes = strip_ns_prefix(&buf[k_start..k_end]);
        let key = std::str::from_utf8(key_bytes)
            .map_err(|_| XlsxError::Security("Invalid UTF-8 in XML attr name".to_owned()))?
            .to_owned();
        let val = decode_xml_text(&buf[v_start..v_end], false)?;
        out.push((key, val));
        i = v_end + 1;
    }
    Ok(out)
}

pub fn scan_simple_xml<F>(bytes: &[u8], mut on_open: F) -> Result<(), XlsxError>
where
    F: FnMut(&str, &[(String, String)], bool) -> Result<(), XlsxError>,
{
    let mut pos = 0usize;
    let len = bytes.len();
    while pos < len {
        let Some(rel_lt) = memchr(b'<', &bytes[pos..]) else {
            break;
        };
        let lt = pos + rel_lt;
        if lt + 1 >= len {
            break;
        }
        let next = bytes[lt + 1];
        if next == b'!' {
            validate_no_dtd(bytes, lt + 2)?;
            if lt + 4 <= len && &bytes[lt + 2..lt + 4] == b"--" {
                if let Some(end) = bytes[lt + 4..].windows(3).position(|w| w == b"-->") {
                    pos = lt + 4 + end + 3;
                    continue;
                }
                break;
            }
            if lt + 9 <= len && &bytes[lt + 2..lt + 9] == b"[CDATA[" {
                if let Some(end) = bytes[lt + 9..].windows(3).position(|w| w == b"]]>") {
                    pos = lt + 9 + end + 3;
                    continue;
                }
                break;
            }
            return Err(XlsxError::Security(
                "Unsupported XML declaration starting with <!".to_owned(),
            ));
        }
        if next == b'?' {
            if let Some(end) = bytes[lt + 2..].windows(2).position(|w| w == b"?>") {
                pos = lt + 2 + end + 2;
                continue;
            }
            break;
        }
        let Some(gt) = find_tag_end(bytes, lt + 1) else {
            return Err(XlsxError::Format("Unterminated XML tag".to_owned()));
        };
        if next == b'/' {
            pos = gt + 1;
            continue;
        }
        let self_closing = bytes[gt - 1] == b'/';
        let content_end = if self_closing { gt - 1 } else { gt };
        let n_start = lt + 1;
        let mut n_end = n_start;
        while n_end < content_end && bytes[n_end] > 32 {
            n_end += 1;
        }
        let name_bytes = strip_ns_prefix(&bytes[n_start..n_end]);
        let name = std::str::from_utf8(name_bytes)
            .map_err(|_| XlsxError::Security("Invalid UTF-8 in XML tag name".to_owned()))?;
        let attrs = if n_end < content_end {
            parse_attrs_map(&bytes[n_end..content_end])?
        } else {
            Vec::new()
        };
        on_open(name, &attrs, self_closing)?;
        pos = gt + 1;
    }
    Ok(())
}

pub fn inspect_archive(zip: &OwnedZipArchive) -> Result<WorkbookInfo, XlsxError> {
    let mut wb_path = "xl/workbook.xml".to_owned();
    if let Some(root_rels) = zip.read_entry("_rels/.rels")? {
        scan_simple_xml(&root_rels, |name, attrs, _| {
            if name == "Relationship" {
                let mut typ = "";
                let mut target = "";
                let mut target_mode = "";
                for (k, v) in attrs {
                    if k == "Type" {
                        typ = v;
                    } else if k == "Target" {
                        target = v;
                    } else if k == "TargetMode" {
                        target_mode = v;
                    }
                }
                if target_mode.eq_ignore_ascii_case("External") {
                    return Ok(());
                }
                if typ.ends_with("/officeDocument") && !target.is_empty() {
                    wb_path = normalize_target_path("", target)?;
                }
            }
            Ok(())
        })?;
    }

    let wb_bytes = zip
        .read_entry(&wb_path)?
        .ok_or_else(|| XlsxError::Format(format!("Missing workbook XML entry: {wb_path}")))?;

    let (wb_dir, wb_base) = match wb_path.rfind('/') {
        Some(idx) => (&wb_path[..idx], &wb_path[idx + 1..]),
        None => ("", wb_path.as_str()),
    };
    let wb_rels_path = if wb_dir.is_empty() {
        format!("_rels/{wb_base}.rels")
    } else {
        format!("{wb_dir}/_rels/{wb_base}.rels")
    };

    let mut rels: HashMap<String, String> = HashMap::new();
    let mut styles_path: Option<String> = None;
    let mut shared_strings_path: Option<String> = None;

    if let Some(rels_bytes) = zip.read_entry(&wb_rels_path)? {
        scan_simple_xml(&rels_bytes, |name, attrs, _| {
            if name == "Relationship" {
                let mut id = "";
                let mut target = "";
                let mut typ = "";
                let mut target_mode = "";
                for (k, v) in attrs {
                    if k == "Id" {
                        id = v;
                    } else if k == "Target" {
                        target = v;
                    } else if k == "Type" {
                        typ = v;
                    } else if k == "TargetMode" {
                        target_mode = v;
                    }
                }
                if target_mode.eq_ignore_ascii_case("External") {
                    return Ok(());
                }
                if !id.is_empty() && !target.is_empty() {
                    let norm = normalize_target_path(wb_dir, target)?;
                    if typ.ends_with("/styles") {
                        styles_path = Some(norm.clone());
                    } else if typ.ends_with("/sharedStrings") {
                        shared_strings_path = Some(norm.clone());
                    }
                    rels.insert(id.to_owned(), norm);
                }
            }
            Ok(())
        })?;
    }

    if styles_path.is_none() && zip.get_entry("xl/styles.xml")?.is_some() {
        styles_path = Some("xl/styles.xml".to_owned());
    }
    if shared_strings_path.is_none() && zip.get_entry("xl/sharedStrings.xml")?.is_some() {
        shared_strings_path = Some("xl/sharedStrings.xml".to_owned());
    }

    let mut date1904 = false;
    let mut sheets: Vec<SheetMeta> = Vec::new();
    let mut defined_names: Vec<DefinedName> = Vec::new();
    scan_simple_xml(&wb_bytes, |name, attrs, _| {
        if name == "workbookPr" {
            for (k, v) in attrs {
                if k == "date1904" && (v == "1" || v == "true") {
                    date1904 = true;
                }
            }
        } else if name == "sheet" {
            let idx = sheets.len() + 1;
            let mut s_name = format!("Sheet{idx}");
            let mut sheet_id = idx as u64;
            let mut r_id = String::new();
            let mut state = "visible".to_owned();
            for (k, v) in attrs {
                if k == "name" {
                    s_name = v.clone();
                } else if k == "sheetId" {
                    if let Ok(parsed) = v.parse::<u64>() {
                        sheet_id = parsed;
                    }
                } else if k == "id" {
                    r_id = v.clone();
                } else if k == "state" && (v == "hidden" || v == "veryHidden") {
                    state = v.clone();
                }
            }
            let target = rels
                .get(&r_id)
                .cloned()
                .unwrap_or_else(|| format!("xl/worksheets/sheet{idx}.xml"));
            sheets.push(SheetMeta {
                name: s_name,
                sheet_id,
                r_id,
                target,
                state,
            });
        }
        Ok(())
    })?;

    extract_defined_names(&wb_bytes, &mut defined_names)?;

    Ok(WorkbookInfo {
        date1904,
        sheets,
        defined_names,
        styles_path,
        shared_strings_path,
    })
}

fn extract_defined_names(bytes: &[u8], out: &mut Vec<DefinedName>) -> Result<(), XlsxError> {
    let mut pos = 0usize;
    let len = bytes.len();
    let mut active: Option<(String, Option<usize>, String)> = None;
    while pos < len {
        let Some(rel_lt) = memchr(b'<', &bytes[pos..]) else {
            break;
        };
        let lt = pos + rel_lt;
        if lt > pos
            && let Some((_, _, ref mut txt)) = active
        {
            txt.push_str(&decode_xml_text(&bytes[pos..lt], false)?);
        }
        if lt + 1 >= len {
            break;
        }
        let next = bytes[lt + 1];
        if next == b'!' {
            validate_no_dtd(bytes, lt + 2)?;
            if lt + 4 <= len && &bytes[lt + 2..lt + 4] == b"--" {
                if let Some(end) = bytes[lt + 4..].windows(3).position(|w| w == b"-->") {
                    pos = lt + 4 + end + 3;
                    continue;
                }
                break;
            }
            if lt + 9 <= len && &bytes[lt + 2..lt + 9] == b"[CDATA[" {
                if let Some(end) = bytes[lt + 9..].windows(3).position(|w| w == b"]]>") {
                    if let Some((_, _, ref mut txt)) = active {
                        let s =
                            std::str::from_utf8(&bytes[lt + 9..lt + 9 + end]).map_err(|_| {
                                XlsxError::Security("Invalid UTF-8 in CDATA".to_owned())
                            })?;
                        txt.push_str(s);
                    }
                    pos = lt + 9 + end + 3;
                    continue;
                }
                break;
            }
            return Err(XlsxError::Security(
                "Unsupported XML declaration starting with <!".to_owned(),
            ));
        }
        if next == b'?' {
            if let Some(end) = bytes[lt + 2..].windows(2).position(|w| w == b"?>") {
                pos = lt + 2 + end + 2;
                continue;
            }
            break;
        }
        let Some(gt) = find_tag_end(bytes, lt + 1) else {
            break;
        };
        if next == b'/' {
            let name_bytes = strip_ns_prefix(bytes[lt + 2..gt].trim_ascii());
            if name_bytes == b"definedName"
                && let Some((dn_name, local_id, txt)) = active.take()
            {
                out.push(DefinedName {
                    name: dn_name,
                    formula: txt.trim().to_owned(),
                    local_sheet_id: local_id,
                });
            }
            pos = gt + 1;
            continue;
        }
        let self_closing = bytes[gt - 1] == b'/';
        let content_end = if self_closing { gt - 1 } else { gt };
        let n_start = lt + 1;
        let mut n_end = n_start;
        while n_end < content_end && bytes[n_end] > 32 {
            n_end += 1;
        }
        let tag_name = strip_ns_prefix(&bytes[n_start..n_end]);
        if tag_name == b"definedName" {
            let attrs = if n_end < content_end {
                parse_attrs_map(&bytes[n_end..content_end])?
            } else {
                Vec::new()
            };
            let mut dn_name: Option<String> = None;
            let mut local_id: Option<usize> = None;
            for (k, v) in attrs {
                if k == "name" {
                    dn_name = Some(v);
                } else if k == "localSheetId" {
                    local_id = v.parse::<usize>().ok();
                }
            }
            if let Some(nm) = dn_name {
                if self_closing {
                    out.push(DefinedName {
                        name: nm,
                        formula: String::new(),
                        local_sheet_id: local_id,
                    });
                } else {
                    active = Some((nm, local_id, String::new()));
                }
            }
        }
        pos = gt + 1;
    }
    Ok(())
}

pub fn parse_styles(
    zip: &OwnedZipArchive,
    styles_path: Option<&str>,
) -> Result<Vec<bool>, XlsxError> {
    let Some(path) = styles_path else {
        return Ok(Vec::new());
    };
    let Some(bytes) = zip.read_entry(path)? else {
        return Ok(Vec::new());
    };

    let mut custom_is_date: HashMap<u16, bool> = HashMap::new();
    let mut xf_num_fmts: Vec<u16> = Vec::new();
    let mut in_cell_xfs = false;

    // Simple tag walk tracking </cellXfs> boundary
    let mut pos = 0usize;
    let len = bytes.len();
    while pos < len {
        let Some(rel_lt) = memchr(b'<', &bytes[pos..]) else {
            break;
        };
        let lt = pos + rel_lt;
        if lt + 1 >= len {
            break;
        }
        let next = bytes[lt + 1];
        if next == b'!' {
            validate_no_dtd(&bytes, lt + 2)?;
            if lt + 4 <= len && &bytes[lt + 2..lt + 4] == b"--" {
                if let Some(end) = bytes[lt + 4..].windows(3).position(|w| w == b"-->") {
                    pos = lt + 4 + end + 3;
                    continue;
                }
                break;
            }
            if lt + 9 <= len && &bytes[lt + 2..lt + 9] == b"[CDATA[" {
                if let Some(end) = bytes[lt + 9..].windows(3).position(|w| w == b"]]>") {
                    pos = lt + 9 + end + 3;
                    continue;
                }
                break;
            }
            return Err(XlsxError::Security(
                "Unsupported XML declaration in styles.xml".to_owned(),
            ));
        }
        if next == b'?' {
            if let Some(end) = bytes[lt + 2..].windows(2).position(|w| w == b"?>") {
                pos = lt + 2 + end + 2;
                continue;
            }
            break;
        }
        let Some(gt) = find_tag_end(&bytes, lt + 1) else {
            return Err(XlsxError::Format(
                "Unterminated XML tag in styles.xml".to_owned(),
            ));
        };
        if next == b'/' {
            let name =
                std::str::from_utf8(strip_ns_prefix(bytes[lt + 2..gt].trim_ascii())).unwrap_or("");
            if name == "cellXfs" {
                in_cell_xfs = false;
            }
            pos = gt + 1;
            continue;
        }
        let self_closing = bytes[gt - 1] == b'/';
        let content_end = if self_closing { gt - 1 } else { gt };
        let n_start = lt + 1;
        let mut n_end = n_start;
        while n_end < content_end && bytes[n_end] > 32 {
            n_end += 1;
        }
        let name = strip_ns_prefix(&bytes[n_start..n_end]);
        if name == b"cellXfs" {
            if !self_closing {
                in_cell_xfs = true;
            }
        } else if name == b"numFmt" {
            let attrs = parse_attrs_map(&bytes[n_end..content_end])?;
            let mut id: Option<u16> = None;
            let mut code = String::new();
            for (k, v) in attrs {
                if k == "numFmtId" {
                    id = v.parse::<u16>().ok();
                } else if k == "formatCode" {
                    code = v;
                }
            }
            if let Some(fid) = id {
                custom_is_date.insert(fid, is_date_format_code(&code));
            }
        } else if in_cell_xfs && name == b"xf" {
            let attrs = parse_attrs_map(&bytes[n_end..content_end])?;
            let mut fid = 0u16;
            let mut apply_num = true;
            for (k, v) in attrs {
                if k == "numFmtId" {
                    fid = v.parse::<u16>().unwrap_or(0);
                } else if k == "applyNumberFormat" && (v == "0" || v == "false") {
                    apply_num = false;
                }
            }
            xf_num_fmts.push(if apply_num { fid } else { 0 });
        }
        pos = gt + 1;
    }

    Ok(xf_num_fmts
        .into_iter()
        .map(|fid| {
            if let Some(&is_d) = custom_is_date.get(&fid) {
                is_d
            } else {
                is_builtin_date_num_fmt_id(fid)
            }
        })
        .collect())
}

pub fn parse_shared_strings(
    zip: &OwnedZipArchive,
    sst_path: Option<&str>,
    max_strings: usize,
) -> Result<Vec<String>, XlsxError> {
    let Some(path) = sst_path else {
        return Ok(Vec::new());
    };
    let Some(mut reader) = zip.open_entry_reader(path)? else {
        return Ok(Vec::new());
    };

    let mut strings: Vec<String> = Vec::new();
    let mut carry: Vec<u8> = Vec::with_capacity(256 * 1024);
    let mut read_buf = vec![0u8; 256 * 1024];

    let mut in_si = false;
    let mut in_t = false;
    let mut phonetic_depth = 0usize;
    let mut cur = String::new();

    loop {
        let n = reader.read_chunk(&mut read_buf)?;
        if n == 0 {
            break;
        }
        carry.extend_from_slice(&read_buf[..n]);
        let len = carry.len();
        let mut pos = 0usize;

        while pos < len {
            let Some(rel_lt) = memchr(b'<', &carry[pos..]) else {
                break;
            };
            let lt = pos + rel_lt;
            if lt > pos && in_t && phonetic_depth == 0 {
                let s = std::str::from_utf8(&carry[pos..lt]).map_err(|_| {
                    XlsxError::Security("Invalid UTF-8 in sharedStrings.xml".to_owned())
                })?;
                let dec = decode_xml_entities(s)?;
                cur.push_str(&dec);
            }
            if lt + 1 >= len {
                pos = lt;
                break;
            }
            let next = carry[lt + 1];
            if next == b'!' {
                validate_no_dtd(&carry, lt + 2)?;
                if lt + 4 <= len && &carry[lt + 2..lt + 4] == b"--" {
                    if let Some(end) = carry[lt + 4..].windows(3).position(|w| w == b"-->") {
                        pos = lt + 4 + end + 3;
                        continue;
                    }
                    pos = lt;
                    break;
                }
                if lt + 9 <= len && &carry[lt + 2..lt + 9] == b"[CDATA[" {
                    if let Some(end) = carry[lt + 9..].windows(3).position(|w| w == b"]]>") {
                        if in_t && phonetic_depth == 0 {
                            let s = std::str::from_utf8(&carry[lt + 9..lt + 9 + end]).map_err(
                                |_| XlsxError::Security("Invalid UTF-8 in CDATA".to_owned()),
                            )?;
                            cur.push_str(s);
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
                    "Unsupported XML declaration in sharedStrings.xml".to_owned(),
                ));
            }
            if next == b'?' {
                if let Some(end) = carry[lt + 2..].windows(2).position(|w| w == b"?>") {
                    pos = lt + 2 + end + 2;
                    continue;
                }
                pos = lt;
                break;
            }
            let Some(gt) = find_tag_end(&carry, lt + 1) else {
                pos = lt;
                break;
            };
            if next == b'/' {
                let tag = strip_ns_prefix(carry[lt + 2..gt].trim_ascii());
                if tag == b"t" {
                    in_t = false;
                } else if tag == b"rPh" {
                    phonetic_depth = phonetic_depth.saturating_sub(1);
                } else if tag == b"si" && in_si {
                    if strings.len() >= max_strings {
                        return Err(XlsxError::Limit(format!(
                            "Shared strings count exceeds max_shared_strings ({max_strings})"
                        )));
                    }
                    let final_str = decode_excel_escapes(&cur).into_owned();
                    strings.push(final_str);
                    cur.clear();
                    in_si = false;
                }
            } else {
                let self_closing = carry[gt - 1] == b'/';
                let content_end = if self_closing { gt - 1 } else { gt };
                let n_start = lt + 1;
                let mut n_end = n_start;
                while n_end < content_end && carry[n_end] > 32 {
                    n_end += 1;
                }
                let tag = strip_ns_prefix(&carry[n_start..n_end]);
                if tag == b"si" {
                    if self_closing {
                        if strings.len() >= max_strings {
                            return Err(XlsxError::Limit(format!(
                                "Shared strings count exceeds max_shared_strings ({max_strings})"
                            )));
                        }
                        strings.push(String::new());
                    } else {
                        in_si = true;
                        in_t = false;
                        phonetic_depth = 0;
                        cur.clear();
                    }
                } else if tag == b"rPh" && !self_closing {
                    phonetic_depth += 1;
                } else if tag == b"t" && !self_closing && in_si {
                    in_t = true;
                }
            }
            pos = gt + 1;
        }
        if pos > 0 {
            carry.drain(..pos);
        }
    }

    for &b in &carry {
        if b > 32 {
            return Err(XlsxError::Format(
                "Truncated XML at end of sharedStrings.xml".to_owned(),
            ));
        }
    }

    Ok(strings)
}

pub fn parse_workbook_tables(
    zip: &OwnedZipArchive,
    info: &WorkbookInfo,
) -> Result<Vec<TableDef>, XlsxError> {
    let mut tables = Vec::new();
    for (s_idx, meta) in info.sheets.iter().enumerate() {
        let (sh_dir, sh_base) = match meta.target.rfind('/') {
            Some(idx) => (&meta.target[..idx], &meta.target[idx + 1..]),
            None => ("", meta.target.as_str()),
        };
        let rels_path = if sh_dir.is_empty() {
            format!("_rels/{sh_base}.rels")
        } else {
            format!("{sh_dir}/_rels/{sh_base}.rels")
        };
        let Some(rels_bytes) = zip.read_entry(&rels_path)? else {
            continue;
        };
        let mut table_targets: Vec<String> = Vec::new();
        scan_simple_xml(&rels_bytes, |name, attrs, _| {
            if name == "Relationship" {
                let mut typ = "";
                let mut target = "";
                let mut target_mode = "";
                for (k, v) in attrs {
                    if k == "Type" {
                        typ = v;
                    } else if k == "Target" {
                        target = v;
                    } else if k == "TargetMode" {
                        target_mode = v;
                    }
                }
                if !target_mode.eq_ignore_ascii_case("External")
                    && typ.ends_with("/table")
                    && !target.is_empty()
                {
                    table_targets.push(normalize_target_path(sh_dir, target)?);
                }
            }
            Ok(())
        })?;
        for t_path in table_targets {
            let Some(t_bytes) = zip.read_entry(&t_path)? else {
                continue;
            };
            let mut t_name = String::new();
            let mut t_display = String::new();
            let mut t_ref = String::new();
            let mut header_row_count = 1usize;
            let mut totals_row_count = 0usize;
            let mut columns: Vec<String> = Vec::new();
            scan_simple_xml(&t_bytes, |name, attrs, _| {
                if name == "table" {
                    for (k, v) in attrs {
                        if k == "name" {
                            t_name = v.clone();
                        } else if k == "displayName" {
                            t_display = v.clone();
                        } else if k == "ref" {
                            t_ref = v.clone();
                        } else if k == "headerRowCount" {
                            if let Ok(n) = v.parse::<usize>() {
                                header_row_count = n;
                            }
                        } else if k == "totalsRowCount"
                            && let Ok(n) = v.parse::<usize>()
                        {
                            totals_row_count = n;
                        }
                    }
                } else if name == "tableColumn" {
                    let mut col_name = String::new();
                    for (k, v) in attrs {
                        if k == "name" {
                            col_name = v.clone();
                        }
                    }
                    columns.push(col_name);
                }
                Ok(())
            })?;
            let final_name = if !t_name.is_empty() {
                t_name
            } else {
                t_display
            };
            if final_name.is_empty() || t_ref.is_empty() {
                continue;
            }
            let mr = parse_range_ref(&t_ref);
            tables.push(TableDef {
                name: final_name,
                sheet_idx: s_idx,
                r0: mr.start_row,
                c0: mr.start_col,
                r1: mr.end_row,
                c1: mr.end_col,
                header_row_count,
                totals_row_count,
                columns,
            });
        }
    }
    Ok(tables)
}
