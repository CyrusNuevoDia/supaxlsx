use std::borrow::Cow;

use memchr::memchr;

use super::XlsxError;

#[inline]
pub fn strip_ns_prefix(name: &[u8]) -> &[u8] {
    if let Some(colon) = memchr(b':', name) {
        &name[colon + 1..]
    } else {
        name
    }
}

pub fn decode_xml_entities(raw: &str) -> Result<Cow<'_, str>, XlsxError> {
    if !raw.contains('&') {
        return Ok(Cow::Borrowed(raw));
    }
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut last = 0usize;
    let mut i = 0usize;
    while let Some(rel) = memchr(b'&', &bytes[i..]) {
        let pos = i + rel;
        out.push_str(&raw[last..pos]);
        let rest = &bytes[pos + 1..];
        let semi_opt = if rest.first() == Some(&b'#') {
            memchr(b';', rest)
        } else {
            memchr(b';', &rest[..rest.len().min(8)])
        };
        if let Some(semi) = semi_opt {
            let ent = &raw[pos + 1..pos + 1 + semi];
            let decoded: Option<char> = if let Some(hex) = ent.strip_prefix("#x") {
                if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    let trimmed = hex.trim_start_matches('0');
                    let parsed = if trimmed.is_empty() {
                        Some(0)
                    } else if trimmed.len() <= 8 {
                        u32::from_str_radix(trimmed, 16).ok()
                    } else {
                        None
                    };
                    parsed.and_then(|cp| {
                        if cp == 0 || (0xD800..=0xDFFF).contains(&cp) {
                            None
                        } else {
                            char::from_u32(cp)
                        }
                    })
                } else {
                    None
                }
            } else if ent.starts_with("#X") {
                None
            } else if let Some(dec) = ent.strip_prefix('#') {
                if !dec.is_empty() && dec.bytes().all(|b| b.is_ascii_digit()) {
                    let trimmed = dec.trim_start_matches('0');
                    let parsed = if trimmed.is_empty() {
                        Some(0)
                    } else if trimmed.len() <= 10 {
                        trimmed.parse::<u32>().ok()
                    } else {
                        None
                    };
                    parsed.and_then(|cp| {
                        if cp == 0 || (0xD800..=0xDFFF).contains(&cp) {
                            None
                        } else {
                            char::from_u32(cp)
                        }
                    })
                } else {
                    None
                }
            } else {
                match ent {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ => None,
                }
            };
            if let Some(ch) = decoded {
                out.push(ch);
                last = pos + 1 + semi + 1;
                i = last;
                continue;
            } else if ent.starts_with('#') {
                return Err(XlsxError::Format(format!(
                    "Invalid XML character reference: &{ent};"
                )));
            }
        }
        out.push('&');
        last = pos + 1;
        i = last;
    }
    out.push_str(&raw[last..]);
    Ok(Cow::Owned(out))
}

#[inline]
pub fn hex_val(b: u8) -> Option<u32> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as u32),
        b'a'..=b'f' => Some((b - b'a' + 10) as u32),
        b'A'..=b'F' => Some((b - b'A' + 10) as u32),
        _ => None,
    }
}

pub fn decode_excel_escapes(raw: &str) -> Cow<'_, str> {
    if !raw.contains("_x") {
        return Cow::Borrowed(raw);
    }
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut last = 0usize;
    let mut i = 0usize;
    while i + 6 < len {
        if bytes[i] == b'_'
            && bytes[i + 1] == b'x'
            && bytes[i + 6] == b'_'
            && let (Some(h0), Some(h1), Some(h2), Some(h3)) = (
                hex_val(bytes[i + 2]),
                hex_val(bytes[i + 3]),
                hex_val(bytes[i + 4]),
                hex_val(bytes[i + 5]),
            )
        {
            let cp = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
            let ch = if cp == 0x005F {
                Some('_')
            } else {
                char::from_u32(cp)
            };
            if let Some(c) = ch {
                out.push_str(&raw[last..i]);
                out.push(c);
                i += 7;
                last = i;
                continue;
            }
        }
        i += 1;
    }
    if last == 0 {
        return Cow::Borrowed(raw);
    }
    out.push_str(&raw[last..]);
    Cow::Owned(out)
}

pub fn decode_xml_text(bytes: &[u8], decode_excel_x: bool) -> Result<String, XlsxError> {
    let s = std::str::from_utf8(bytes)
        .map_err(|_| XlsxError::Security("Invalid UTF-8 byte sequence in XML".to_owned()))?;
    let ent = decode_xml_entities(s)?;
    if decode_excel_x {
        Ok(decode_excel_escapes(&ent).into_owned())
    } else {
        Ok(ent.into_owned())
    }
}

#[inline]
pub fn write_escaped_xml(out: &mut Vec<u8>, s: &str, escape_excel_x: bool) {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut last = 0usize;
    let mut i = 0usize;
    while i < len {
        let b = bytes[i];
        match b {
            b'&' => {
                out.extend_from_slice(&bytes[last..i]);
                out.extend_from_slice(b"&amp;");
                last = i + 1;
            }
            b'<' => {
                out.extend_from_slice(&bytes[last..i]);
                out.extend_from_slice(b"&lt;");
                last = i + 1;
            }
            b'>' => {
                out.extend_from_slice(&bytes[last..i]);
                out.extend_from_slice(b"&gt;");
                last = i + 1;
            }
            b'"' => {
                out.extend_from_slice(&bytes[last..i]);
                out.extend_from_slice(b"&quot;");
                last = i + 1;
            }
            0x00..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F => {
                out.extend_from_slice(&bytes[last..i]);
                let hex = format!("_x{:04X}_", b);
                out.extend_from_slice(hex.as_bytes());
                last = i + 1;
            }
            b'_' if escape_excel_x
                && i + 6 < len
                && bytes[i + 1] == b'x'
                && bytes[i + 6] == b'_'
                && hex_val(bytes[i + 2]).is_some()
                && hex_val(bytes[i + 3]).is_some()
                && hex_val(bytes[i + 4]).is_some()
                && hex_val(bytes[i + 5]).is_some() =>
            {
                out.extend_from_slice(&bytes[last..i]);
                out.extend_from_slice(b"_x005F_");
                last = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    if last < len {
        out.extend_from_slice(&bytes[last..]);
    }
}

#[inline]
pub fn find_tag_end(buf: &[u8], start: usize) -> Option<usize> {
    let mut quote = 0u8;
    let mut i = start;
    while i < buf.len() {
        let b = buf[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[inline]
pub fn validate_no_dtd(buf: &[u8], after_bang: usize) -> Result<(), XlsxError> {
    if after_bang + 7 <= buf.len() {
        let head = &buf[after_bang..after_bang + 7];
        if head.eq_ignore_ascii_case(b"DOCTYPE") || head[..6].eq_ignore_ascii_case(b"ENTITY") {
            return Err(XlsxError::Security(
                "XML DTD/DOCTYPE/ENTITY declarations are forbidden".to_owned(),
            ));
        }
    }
    Ok(())
}
