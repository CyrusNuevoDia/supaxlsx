//! SIMD / SWAR XML and numeric primitives for `supaxlsx` Rust core.
//!
//! Uses hardware SIMD (`aarch64` NEON, `x86_64` SSE2) and SWAR tricks ported from
//! `supacsv` while preserving exact OOXML / `xml.rs` / `reader.rs` semantics.

use super::reader::CellVal;
use super::xml::hex_val;
use memchr::memchr;

/// Fast SIMD scan checking whether `<!` (DOCTYPE / ENTITY / comment) appears anywhere in `bytes`.
/// Searches for `'!'` (rare) rather than `'<'` (frequent) so clean XML scans in a single SIMD pass.
#[inline]
pub fn has_lt_bang_simd(bytes: &[u8]) -> bool {
    let mut pos = 0usize;
    while let Some(rel) = memchr(b'!', &bytes[pos..]) {
        let bang = pos + rel;
        if bang > 0 && bytes[bang - 1] == b'<' {
            return true;
        }
        pos = bang + 1;
    }
    false
}

/// Fast byte scan returning the next index in `bytes` that *may* need XML escaping.
/// Guaranteed never to skip any `&`, `<`, `>`, `"`, `< 0x20`, or (when `escape_excel_x`) `_`.
#[inline]
fn find_next_escape_candidate(bytes: &[u8], escape_excel_x: bool) -> usize {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { find_next_escape_candidate_neon(bytes, escape_excel_x) }
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        unsafe { find_next_escape_candidate_wasm(bytes, escape_excel_x) }
    }
    #[cfg(not(any(
        target_arch = "aarch64",
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    {
        find_next_escape_candidate_scalar(bytes, escape_excel_x)
    }
}

#[cfg(not(any(
    target_arch = "aarch64",
    all(target_arch = "wasm32", target_feature = "simd128")
)))]
#[inline]
fn find_next_escape_candidate_scalar(bytes: &[u8], escape_excel_x: bool) -> usize {
    for (i, &b) in bytes.iter().enumerate() {
        if b < 0x20
            || b == b'&'
            || b == b'<'
            || b == b'>'
            || b == b'"'
            || (escape_excel_x && b == b'_')
        {
            return i;
        }
    }
    bytes.len()
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[target_feature(enable = "simd128")]
unsafe fn find_next_escape_candidate_wasm(bytes: &[u8], escape_excel_x: bool) -> usize {
    use core::arch::wasm32::*;
    let len = bytes.len();
    let mut i = 0usize;
    if len >= 16 {
        let v_ctrl = u8x16_splat(0x20);
        let v_amp = u8x16_splat(b'&');
        let v_lt = u8x16_splat(b'<');
        let v_gt = u8x16_splat(b'>');
        let v_quot = u8x16_splat(b'"');
        let v_us = u8x16_splat(b'_');
        while i + 16 <= len {
            let chunk = unsafe { v128_load(bytes.as_ptr().add(i) as *const v128) };
            let m_ctrl = u8x16_lt(chunk, v_ctrl);
            let m_amp = u8x16_eq(chunk, v_amp);
            let m_lt = u8x16_eq(chunk, v_lt);
            let m_gt = u8x16_eq(chunk, v_gt);
            let m_quot = u8x16_eq(chunk, v_quot);
            let mut m = v128_or(v128_or(m_ctrl, m_amp), v128_or(v128_or(m_lt, m_gt), m_quot));
            if escape_excel_x {
                m = v128_or(m, u8x16_eq(chunk, v_us));
            }
            if v128_any_true(m) {
                for j in 0..16 {
                    let b = unsafe { *bytes.get_unchecked(i + j) };
                    if b < 0x20
                        || b == b'&'
                        || b == b'<'
                        || b == b'>'
                        || b == b'"'
                        || (escape_excel_x && b == b'_')
                    {
                        return i + j;
                    }
                }
            }
            i += 16;
        }
    }
    while i < len {
        let b = bytes[i];
        if b < 0x20
            || b == b'&'
            || b == b'<'
            || b == b'>'
            || b == b'"'
            || (escape_excel_x && b == b'_')
        {
            return i;
        }
        i += 1;
    }
    len
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn find_next_escape_candidate_neon(bytes: &[u8], escape_excel_x: bool) -> usize {
    use std::arch::aarch64::*;
    let len = bytes.len();
    let mut i = 0usize;
    if len >= 16 {
        unsafe {
            let v_ctrl = vdupq_n_u8(0x20);
            let v_amp = vdupq_n_u8(b'&');
            let v_lt = vdupq_n_u8(b'<');
            let v_gt = vdupq_n_u8(b'>');
            let v_quot = vdupq_n_u8(b'"');
            let v_us = vdupq_n_u8(b'_');
            let us_mask = if escape_excel_x { 0xFF } else { 0x00 };
            let v_us_enable = vdupq_n_u8(us_mask);
            while i + 16 <= len {
                let chunk = vld1q_u8(bytes.as_ptr().add(i));
                let m_ctrl = vcltq_u8(chunk, v_ctrl);
                let m_amp = vceqq_u8(chunk, v_amp);
                let m_lt = vceqq_u8(chunk, v_lt);
                let m_gt = vceqq_u8(chunk, v_gt);
                let m_quot = vceqq_u8(chunk, v_quot);
                let mut m = vorrq_u8(
                    vorrq_u8(m_ctrl, m_amp),
                    vorrq_u8(vorrq_u8(m_lt, m_gt), m_quot),
                );
                if escape_excel_x {
                    let m_us = vandq_u8(vceqq_u8(chunk, v_us), v_us_enable);
                    m = vorrq_u8(m, m_us);
                }
                if vmaxvq_u8(m) != 0 {
                    for j in 0..16 {
                        let b = *bytes.get_unchecked(i + j);
                        if b < 0x20
                            || b == b'&'
                            || b == b'<'
                            || b == b'>'
                            || b == b'"'
                            || (escape_excel_x && b == b'_')
                        {
                            return i + j;
                        }
                    }
                }
                i += 16;
            }
        }
    }
    while i < len {
        let b = bytes[i];
        if b < 0x20
            || b == b'&'
            || b == b'<'
            || b == b'>'
            || b == b'"'
            || (escape_excel_x && b == b'_')
        {
            return i;
        }
        i += 1;
    }
    len
}

/// Write `s` into `out` with OOXML character and `_xHHHH_` escaping, identical to
/// `xml::write_escaped_xml` while skipping clean runs with SIMD.
#[inline]
pub fn write_escaped_xml_fast(out: &mut Vec<u8>, s: &str, escape_excel_x: bool) {
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let rel = find_next_escape_candidate(&bytes[i..], escape_excel_x);
        if rel > 0 {
            out.extend_from_slice(&bytes[i..i + rel]);
            i += rel;
        }
        if i >= len {
            break;
        }
        let b = bytes[i];
        match b {
            b'&' => {
                out.extend_from_slice(b"&amp;");
                i += 1;
            }
            b'<' => {
                out.extend_from_slice(b"&lt;");
                i += 1;
            }
            b'>' => {
                out.extend_from_slice(b"&gt;");
                i += 1;
            }
            b'"' => {
                out.extend_from_slice(b"&quot;");
                i += 1;
            }
            0x00..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                let escaped = [
                    b'_',
                    b'x',
                    b'0',
                    b'0',
                    HEX[(b >> 4) as usize],
                    HEX[(b & 0x0F) as usize],
                    b'_',
                ];
                out.extend_from_slice(&escaped);
                i += 1;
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
                out.extend_from_slice(b"_x005F_");
                i += 1;
            }
            _ => {
                // Allowed control whitespace (\t, \n, \r) or plain `_`: advance past clean tail.
                let start = i;
                i += 1;
                out.extend_from_slice(&bytes[start..i]);
            }
        }
    }
}

/// Exact integer powers of 10 representable with full 53-bit precision in `f64` (up to `10^15`).
const POW10_F64: [f64; 16] = [
    1.0,
    10.0,
    100.0,
    1_000.0,
    10_000.0,
    100_000.0,
    1_000_000.0,
    10_000_000.0,
    100_000_000.0,
    1_000_000_000.0,
    10_000_000_000.0,
    100_000_000_000.0,
    1_000_000_000_000.0,
    10_000_000_000_000.0,
    100_000_000_000_000.0,
    1_000_000_000_000_000.0,
];

/// SWAR 8-ASCII-digit parser ported from `supacsv/py/rust/core/cast.rs`.
#[inline]
fn try_parse_8_digits(b: &[u8]) -> Option<u64> {
    if b.len() < 8 {
        return None;
    }
    let val = u64::from_le_bytes(b[..8].try_into().ok()?);
    let tmp = val.wrapping_sub(0x3030_3030_3030_3030);
    let cmp = (val.wrapping_add(0x4646_4646_4646_4646) | tmp) & 0x8080_8080_8080_8080;
    if cmp != 0 {
        return None;
    }
    let mult1 = (tmp & 0x00FF_00FF_00FF_00FF)
        .wrapping_mul(10)
        .wrapping_add((tmp >> 8) & 0x00FF_00FF_00FF_00FF);
    let mult2 = (mult1 & 0x0000_FFFF_0000_FFFF)
        .wrapping_mul(100)
        .wrapping_add((mult1 >> 16) & 0x0000_FFFF_0000_FFFF);
    let final_val = (mult2 & 0x0000_0000_FFFF_FFFF)
        .wrapping_mul(10_000)
        .wrapping_add(mult2 >> 32);
    Some(final_val)
}

/// SWAR 4-ASCII-digit parser ported from `supacsv/py/rust/core/cast.rs`.
#[inline]
fn try_parse_4_digits(b: &[u8]) -> Option<u64> {
    if b.len() < 4 {
        return None;
    }
    let val = u32::from_le_bytes(b[..4].try_into().ok()?);
    let tmp = val.wrapping_sub(0x3030_3030);
    let cmp = (val.wrapping_add(0x4646_4646) | tmp) & 0x8080_8080;
    if cmp != 0 {
        return None;
    }
    let mult1 = (tmp & 0x00FF_00FF)
        .wrapping_mul(10)
        .wrapping_add((tmp >> 8) & 0x00FF_00FF);
    let final_val = (mult1 & 0x0000_FFFF)
        .wrapping_mul(100)
        .wrapping_add(mult1 >> 16);
    Some(final_val as u64)
}

#[inline]
fn parse_uint_swar(bytes: &[u8]) -> Option<u64> {
    let mut acc = 0u64;
    let mut i = 0usize;
    let len = bytes.len();
    if len >= 8
        && let Some(v) = try_parse_8_digits(&bytes[i..])
    {
        acc = v;
        i += 8;
        if i + 8 <= len
            && let Some(v2) = try_parse_8_digits(&bytes[i..])
        {
            acc = acc * 100_000_000 + v2;
            i += 8;
        }
    }
    if i + 4 <= len
        && let Some(v4) = try_parse_4_digits(&bytes[i..])
    {
        acc = acc * 10_000 + v4;
        i += 4;
    }
    while i < len {
        let d = bytes[i].wrapping_sub(b'0');
        if d > 9 {
            return None;
        }
        acc = acc * 10 + (d as u64);
        i += 1;
    }
    Some(acc)
}

/// Parse an ASCII `<v>` numeric payload into `CellVal::Int` or `CellVal::Float`.
/// Uses SWAR 4/8-digit parsing for ints (`<= 18` digits) and IEEE-754 exact `POW10_F64` division
/// for decimals (`<= 15` total digits, no exponent), falling back to `fast_float2` otherwise.
#[inline]
pub fn parse_number_fast(b: &[u8]) -> Option<CellVal> {
    let s = if !b.is_empty() && (b[0] <= 32 || b[b.len() - 1] <= 32) {
        b.trim_ascii()
    } else {
        b
    };
    if s.is_empty() {
        return None;
    }
    let mut neg = false;
    let mut i = 0usize;
    if s[0] == b'-' {
        neg = true;
        i = 1;
    } else if s[0] == b'+' {
        i = 1;
    }
    let digits = &s[i..];
    if digits.is_empty() {
        return None;
    }

    if digits.len() <= 18
        && let Some(v) = parse_uint_swar(digits)
    {
        let iv = v as i64;
        return Some(CellVal::Int(if neg { -iv } else { iv }));
    }

    // Fast decimal path: exact integer significand <= 15 digits divided by exact 10^frac_len
    // guarantees 0.5-ULP IEEE-754 rounding matching `fast_float2`.
    if digits.len() <= 16
        && let Some(dot_pos) = memchr(b'.', digits)
    {
        let int_part = &digits[..dot_pos];
        let frac_part = &digits[dot_pos + 1..];
        let total_digits = int_part.len() + frac_part.len();
        if total_digits > 0
            && total_digits <= 15
            && frac_part.len() < POW10_F64.len()
            && let (Some(iv), Some(fv)) = (parse_uint_swar(int_part), parse_uint_swar(frac_part))
        {
            let sig = iv as f64 * POW10_F64[frac_part.len()] + fv as f64;
            let mut val = sig / POW10_F64[frac_part.len()];
            if neg {
                val = -val;
            }
            return Some(CellVal::Float(val));
        }
    }

    fast_float2::parse::<f64, _>(s)
        .ok()
        .filter(|v| !v.is_nan())
        .map(CellVal::Float)
}

/// Precomputed 1-based Excel column labels for `0..702` (`A`..`ZZ`).
struct ColTable702 {
    bytes: [[u8; 2]; 702],
    lens: [u8; 702],
}

const fn build_col_table_702() -> ColTable702 {
    let mut bytes = [[0u8; 2]; 702];
    let mut lens = [0u8; 702];
    let mut c = 0usize;
    while c < 702 {
        if c < 26 {
            bytes[c][0] = b'A' + (c as u8);
            lens[c] = 1;
        } else {
            let rem = c - 26;
            bytes[c][0] = b'A' + ((rem / 26) as u8);
            bytes[c][1] = b'A' + ((rem % 26) as u8);
            lens[c] = 2;
        }
        c += 1;
    }
    ColTable702 { bytes, lens }
}

static COL_TABLE_702: ColTable702 = build_col_table_702();

/// Write 0-based Excel column letters into `out` (`A`..`ZZ` in one lookup).
#[inline]
pub fn write_col_letters_fast(out: &mut Vec<u8>, col: usize) {
    if col < 702 {
        let len = COL_TABLE_702.lens[col] as usize;
        out.extend_from_slice(&COL_TABLE_702.bytes[col][..len]);
        return;
    }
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

#[derive(Clone, Copy)]
struct FloatCacheSlot {
    bits: u64,
    len: u8,
    buf: [u8; 24],
}

impl Default for FloatCacheSlot {
    fn default() -> Self {
        Self {
            bits: u64::MAX, // NaN sentinel (exponent all 1s, payload non-zero) — never cached
            len: 0,
            buf: [0u8; 24],
        }
    }
}

/// Fast `f64` XML serializer combining exact decimal hundredths with a 512-slot bit cache
/// and `ryu::Buffer` fallback, adapted from `supacsv/py/rust/core/encode.rs`.
pub struct FloatEncoder {
    cache: Box<[FloatCacheSlot; 512]>,
    ryu_buf: ryu::Buffer,
}

impl Default for FloatEncoder {
    fn default() -> Self {
        Self::new()
    }
}

impl FloatEncoder {
    pub fn new() -> Self {
        Self {
            cache: Box::new([FloatCacheSlot::default(); 512]),
            ryu_buf: ryu::Buffer::new(),
        }
    }

    /// Encode a finite `f64` into `out` identically to `ryu::Buffer::format`.
    #[inline]
    pub fn write(&mut self, out: &mut Vec<u8>, v: f64) {
        let bits = v.to_bits();
        let slot_idx =
            ((bits ^ (bits >> 32)).wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 55) as usize & 511;
        let slot = &mut self.cache[slot_idx];
        if slot.bits == bits {
            let len = slot.len as usize;
            out.extend_from_slice(&slot.buf[..len]);
            return;
        }

        // Fast non-integer hundredths (`[-999_999.99, 999_999.99]`) preserving `.0` via ryu for ints.
        if v.abs() <= 999_999.99 {
            let scaled = (v * 100.0).round();
            if scaled / 100.0 == v {
                let cents_total = scaled as i64;
                let frac = cents_total.abs() % 100;
                if frac != 0 {
                    let mut tmp = [0u8; 16];
                    let mut n = 0usize;
                    if cents_total < 0 {
                        tmp[0] = b'-';
                        n = 1;
                    }
                    let whole = (cents_total.abs() / 100) as u64;
                    let mut ib = itoa::Buffer::new();
                    let ws = ib.format(whole).as_bytes();
                    tmp[n..n + ws.len()].copy_from_slice(ws);
                    n += ws.len();
                    tmp[n] = b'.';
                    n += 1;
                    let d1 = (frac / 10) as u8;
                    let d2 = (frac % 10) as u8;
                    tmp[n] = b'0' + d1;
                    n += 1;
                    if d2 != 0 {
                        tmp[n] = b'0' + d2;
                        n += 1;
                    }
                    out.extend_from_slice(&tmp[..n]);
                    if n <= slot.buf.len() {
                        slot.bits = bits;
                        slot.len = n as u8;
                        slot.buf[..n].copy_from_slice(&tmp[..n]);
                    }
                    return;
                }
            }
        }

        let s = self.ryu_buf.format(v).as_bytes();
        out.extend_from_slice(s);
        if s.len() <= slot.buf.len() {
            slot.bits = bits;
            slot.len = s.len() as u8;
            slot.buf[..s.len()].copy_from_slice(s);
        }
    }
}
