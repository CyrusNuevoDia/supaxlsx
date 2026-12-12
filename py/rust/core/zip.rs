use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Cursor, Read, Seek, SeekFrom, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use crc32fast::Hasher as CrcHasher;
use flate2::Compression;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;

use super::{SecurityLimits, XlsxError};

const SIG_LOCAL: u32 = 0x0403_4B50;
const SIG_DATA_DESC: u32 = 0x0807_4B50;
const SIG_CD: u32 = 0x0201_4B50;
const SIG_EOCD: u32 = 0x0605_4B50;
const SIG_ZIP64_EOCD: u32 = 0x0606_4B50;
const SIG_ZIP64_LOCATOR: u32 = 0x0706_4B50;
const U32_MAX: u64 = 0xFFFF_FFFF;
const U16_MAX: u64 = 0xFFFF;

#[derive(Clone, Debug)]
pub struct ZipEntryInfo {
    pub name: String,
    pub method: u16,
    pub crc32: u32,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
    pub local_header_offset: u64,
    pub flags: u16,
}

#[inline]
fn read_u16(b: &[u8]) -> u16 {
    u16::from_le_bytes([b[0], b[1]])
}

#[inline]
fn read_u32(b: &[u8]) -> u32 {
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

#[inline]
fn read_u64(b: &[u8]) -> u64 {
    u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]])
}

pub fn validate_zip_path(raw: &str) -> Result<String, XlsxError> {
    if raw.contains('\0') {
        return Err(XlsxError::Security(
            "Invalid NUL byte in ZIP entry path".to_owned(),
        ));
    }
    let normalized = raw.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(XlsxError::Security(format!(
            "Absolute path forbidden in ZIP entry: {raw}"
        )));
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(XlsxError::Security(format!(
            "Drive path forbidden in ZIP entry: {raw}"
        )));
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(XlsxError::Security(format!(
                "Path traversal forbidden in ZIP entry: {raw}"
            )));
        }
        parts.push(part);
    }
    Ok(parts.join("/"))
}

pub enum ZipSource<'a> {
    Bytes(&'a [u8]),
    File(File),
}

impl<'a> ZipSource<'a> {
    fn len(&mut self) -> Result<u64, XlsxError> {
        match self {
            Self::Bytes(b) => Ok(b.len() as u64),
            Self::File(f) => Ok(f.metadata()?.len()),
        }
    }

    fn read_exact_at(&mut self, offset: u64, len: usize) -> Result<Vec<u8>, XlsxError> {
        match self {
            Self::Bytes(b) => {
                let start = usize::try_from(offset)
                    .map_err(|_| XlsxError::Format("ZIP offset overflow".to_owned()))?;
                let end = start
                    .checked_add(len)
                    .ok_or_else(|| XlsxError::Format("ZIP offset overflow".to_owned()))?;
                if end > b.len() {
                    return Err(XlsxError::Format("Truncated ZIP archive".to_owned()));
                }
                Ok(b[start..end].to_vec())
            }
            Self::File(f) => {
                f.seek(SeekFrom::Start(offset))?;
                let mut out = vec![0u8; len];
                f.read_exact(&mut out).map_err(|e| {
                    if e.kind() == io::ErrorKind::UnexpectedEof {
                        XlsxError::Format("Truncated ZIP archive".to_owned())
                    } else {
                        XlsxError::Io(e)
                    }
                })?;
                Ok(out)
            }
        }
    }
}

pub struct ZipArchive<'a> {
    source: ZipSource<'a>,
    file_len: u64,
    entries: HashMap<String, ZipEntryInfo>,
    lower_entries: HashMap<String, String>,
    pub limits: SecurityLimits,
    total_decompressed: Arc<AtomicU64>,
}

impl<'a> ZipArchive<'a> {
    pub fn from_bytes(bytes: &'a [u8], limits: SecurityLimits) -> Result<Self, XlsxError> {
        let mut archive = Self {
            source: ZipSource::Bytes(bytes),
            file_len: bytes.len() as u64,
            entries: HashMap::new(),
            lower_entries: HashMap::new(),
            limits,
            total_decompressed: Arc::new(AtomicU64::new(0)),
        };
        archive.parse_central_directory()?;
        Ok(archive)
    }

    pub fn open_file(file: File, limits: SecurityLimits) -> Result<Self, XlsxError> {
        let mut src = ZipSource::File(file);
        let file_len = src.len()?;
        let mut archive = Self {
            source: src,
            file_len,
            entries: HashMap::new(),
            lower_entries: HashMap::new(),
            limits,
            total_decompressed: Arc::new(AtomicU64::new(0)),
        };
        archive.parse_central_directory()?;
        Ok(archive)
    }

    fn read_u32_at_or_tail(
        &mut self,
        offset: u64,
        tail_start: u64,
        tail: &[u8],
    ) -> Result<u32, XlsxError> {
        if offset >= tail_start {
            let rel = usize::try_from(offset - tail_start)
                .map_err(|_| XlsxError::Format("ZIP offset overflow".to_owned()))?;
            if rel + 4 <= tail.len() {
                return Ok(read_u32(&tail[rel..]));
            }
        }
        let buf = self.source.read_exact_at(offset, 4)?;
        Ok(read_u32(&buf))
    }

    fn validate_eocd_candidate(
        &mut self,
        tail: &[u8],
        tail_start: u64,
        eocd_rel: usize,
    ) -> Result<Option<(u64, u64, u64)>, XlsxError> {
        let eocd_abs = tail_start + (eocd_rel as u64);
        let mut total_entries = read_u16(&tail[eocd_rel + 10..]) as u64;
        let mut cd_size = read_u32(&tail[eocd_rel + 12..]) as u64;
        let mut cd_offset = read_u32(&tail[eocd_rel + 16..]) as u64;
        let mut upper_bound = eocd_abs;

        let needs_z64_fields =
            total_entries == U16_MAX || cd_size == U32_MAX || cd_offset == U32_MAX;
        let mut used_z64 = false;

        if eocd_abs >= 20 {
            let loc_buf = if eocd_rel >= 20 {
                tail[eocd_rel - 20..eocd_rel].to_vec()
            } else {
                self.source.read_exact_at(eocd_abs - 20, 20)?
            };
            if read_u32(&loc_buf) == SIG_ZIP64_LOCATOR {
                let z64_off = read_u64(&loc_buf[8..]);
                let Some(z64_end) = z64_off.checked_add(56) else {
                    return Ok(None);
                };
                if z64_end > eocd_abs - 20 {
                    return Ok(None);
                }
                let z64 = self.source.read_exact_at(z64_off, 56)?;
                if read_u32(&z64) != SIG_ZIP64_EOCD {
                    return Ok(None);
                }
                total_entries = read_u64(&z64[32..]);
                cd_size = read_u64(&z64[40..]);
                cd_offset = read_u64(&z64[48..]);
                upper_bound = z64_off;
                used_z64 = true;
            }
        }

        if needs_z64_fields && !used_z64 {
            return Ok(None);
        }

        let Some(cd_end) = cd_offset.checked_add(cd_size) else {
            return Ok(None);
        };
        if cd_end > upper_bound {
            return Ok(None);
        }

        if total_entries > 0 {
            if cd_size < 46 {
                return Ok(None);
            }
            let Some(sig_end) = cd_offset.checked_add(4) else {
                return Ok(None);
            };
            if sig_end > upper_bound {
                return Ok(None);
            }
            if self.read_u32_at_or_tail(cd_offset, tail_start, tail)? != SIG_CD {
                return Ok(None);
            }
        }

        Ok(Some((total_entries, cd_size, cd_offset)))
    }

    fn parse_central_directory(&mut self) -> Result<(), XlsxError> {
        if self.file_len < 22 {
            return Err(XlsxError::Format(
                "File too small to be a valid ZIP archive".to_owned(),
            ));
        }

        let tail_len = self.file_len.min(65_557) as usize;
        let tail_start = self.file_len - (tail_len as u64);
        let tail = self.source.read_exact_at(tail_start, tail_len)?;

        let mut exact_eocd: Option<(u64, u64, u64)> = None;
        let mut fallback_eocd: Option<(u64, u64, u64)> = None;
        for i in (0..=tail_len - 22).rev() {
            if read_u32(&tail[i..]) == SIG_EOCD {
                let comment_len = read_u16(&tail[i + 20..]) as usize;
                let end_rel = i + 22 + comment_len;
                if end_rel > tail_len {
                    continue;
                }
                if let Some(parsed) = self.validate_eocd_candidate(&tail, tail_start, i)? {
                    if end_rel == tail_len {
                        exact_eocd = Some(parsed);
                        break;
                    }
                    if fallback_eocd.is_none() {
                        fallback_eocd = Some(parsed);
                    }
                }
            }
        }
        let (total_entries, cd_size, cd_offset) =
            exact_eocd.or(fallback_eocd).ok_or_else(|| {
                XlsxError::Format("Missing ZIP End of Central Directory record".to_owned())
            })?;

        if total_entries > self.limits.max_entries as u64 {
            return Err(XlsxError::Limit(format!(
                "ZIP entry count {total_entries} exceeds max_entries ({})",
                self.limits.max_entries
            )));
        }
        let cd_end = cd_offset
            .checked_add(cd_size)
            .ok_or_else(|| XlsxError::Format("ZIP Central Directory offset overflow".to_owned()))?;
        if cd_end > self.file_len {
            return Err(XlsxError::Format(
                "ZIP Central Directory extends past end of file".to_owned(),
            ));
        }

        let cd_len = usize::try_from(cd_size)
            .map_err(|_| XlsxError::Limit("Central directory too large".to_owned()))?;
        let cd = self.source.read_exact_at(cd_offset, cd_len)?;

        let mut spans: Vec<(u64, u64)> = Vec::with_capacity(total_entries.min(4096) as usize);
        let mut pos = 0usize;
        for _ in 0..total_entries {
            if pos + 46 > cd.len() || read_u32(&cd[pos..]) != SIG_CD {
                return Err(XlsxError::Format(
                    "Corrupt ZIP Central Directory header".to_owned(),
                ));
            }
            let flags = read_u16(&cd[pos + 8..]);
            let method = read_u16(&cd[pos + 10..]);
            let crc32 = read_u32(&cd[pos + 16..]);
            let mut comp_size = read_u32(&cd[pos + 20..]) as u64;
            let mut uncomp_size = read_u32(&cd[pos + 24..]) as u64;
            let name_len = read_u16(&cd[pos + 28..]) as usize;
            let extra_len = read_u16(&cd[pos + 30..]) as usize;
            let comment_len = read_u16(&cd[pos + 32..]) as usize;
            let mut local_off = read_u32(&cd[pos + 42..]) as u64;

            let next_pos = pos + 46 + name_len + extra_len + comment_len;
            if next_pos > cd.len() {
                return Err(XlsxError::Format(
                    "ZIP Central Directory entry extends past CD end".to_owned(),
                ));
            }

            let name_bytes = &cd[pos + 46..pos + 46 + name_len];
            let raw_name = if (flags & 0x0800) != 0 {
                std::str::from_utf8(name_bytes)
                    .map_err(|_| XlsxError::Security("Invalid UTF-8 in ZIP entry name".to_owned()))?
                    .to_owned()
            } else {
                String::from_utf8_lossy(name_bytes).into_owned()
            };
            let clean_name = validate_zip_path(&raw_name)?;

            let mut need_u = uncomp_size == U32_MAX;
            let mut need_c = comp_size == U32_MAX;
            let mut need_o = local_off == U32_MAX;
            if extra_len > 0 {
                let mut e_pos = pos + 46 + name_len;
                let e_end = e_pos + extra_len;
                while e_pos + 4 <= e_end {
                    let tag = read_u16(&cd[e_pos..]);
                    let sz = read_u16(&cd[e_pos + 2..]) as usize;
                    e_pos += 4;
                    if e_pos + sz > e_end {
                        return Err(XlsxError::Format(format!(
                            "Truncated ZIP extra field for {clean_name}"
                        )));
                    }
                    if tag == 0x0001 {
                        let mut f_pos = e_pos;
                        let f_end = e_pos + sz;
                        if need_u {
                            if f_pos + 8 > f_end {
                                return Err(XlsxError::Format(format!(
                                    "Truncated ZIP64 uncompressed_size for {clean_name}"
                                )));
                            }
                            uncomp_size = read_u64(&cd[f_pos..]);
                            f_pos += 8;
                            need_u = false;
                        }
                        if need_c {
                            if f_pos + 8 > f_end {
                                return Err(XlsxError::Format(format!(
                                    "Truncated ZIP64 compressed_size for {clean_name}"
                                )));
                            }
                            comp_size = read_u64(&cd[f_pos..]);
                            f_pos += 8;
                            need_c = false;
                        }
                        if need_o {
                            if f_pos + 8 > f_end {
                                return Err(XlsxError::Format(format!(
                                    "Truncated ZIP64 local_header_offset for {clean_name}"
                                )));
                            }
                            local_off = read_u64(&cd[f_pos..]);
                            need_o = false;
                        }
                    }
                    e_pos += sz;
                }
            }
            if need_u || need_c || need_o {
                return Err(XlsxError::Format(format!(
                    "Missing ZIP64 extra field for {clean_name}"
                )));
            }

            if !raw_name.ends_with('/') {
                let lower = clean_name.to_ascii_lowercase();
                if self.entries.contains_key(&clean_name) || self.lower_entries.contains_key(&lower)
                {
                    return Err(XlsxError::Security(format!(
                        "Duplicate ZIP entry forbidden: {clean_name}"
                    )));
                }
                let lfh_end = local_off.checked_add(30).ok_or_else(|| {
                    XlsxError::Format(format!("ZIP LFH offset overflow for {clean_name}"))
                })?;
                if lfh_end > self.file_len {
                    return Err(XlsxError::Format(format!(
                        "Invalid ZIP local file header for {clean_name}"
                    )));
                }
                let lfh = self.source.read_exact_at(local_off, 30)?;
                if read_u32(&lfh) != SIG_LOCAL {
                    return Err(XlsxError::Format(format!(
                        "Invalid ZIP local file header signature for {clean_name}"
                    )));
                }
                let lfh_method = read_u16(&lfh[8..]);
                if lfh_method != method {
                    return Err(XlsxError::Format(format!(
                        "ZIP LFH/CD compression method mismatch for {clean_name}"
                    )));
                }
                let lfh_name_len = read_u16(&lfh[26..]) as u64;
                let lfh_extra_len = read_u16(&lfh[28..]) as u64;
                let data_start = lfh_end
                    .checked_add(lfh_name_len)
                    .and_then(|v| v.checked_add(lfh_extra_len))
                    .ok_or_else(|| {
                        XlsxError::Format(format!("ZIP offset overflow for {clean_name}"))
                    })?;
                let data_end = data_start.checked_add(comp_size).ok_or_else(|| {
                    XlsxError::Format(format!("ZIP size overflow for {clean_name}"))
                })?;
                if data_end > self.file_len {
                    return Err(XlsxError::Format(format!(
                        "Truncated ZIP entry data for {clean_name}"
                    )));
                }
                if cd_size > 0 && !(data_end <= cd_offset || local_off >= cd_end) {
                    return Err(XlsxError::Format(format!(
                        "ZIP entry overlaps Central Directory for {clean_name}"
                    )));
                }
                spans.push((local_off, data_end));

                self.lower_entries.insert(lower, clean_name.clone());
                self.entries.insert(
                    clean_name.clone(),
                    ZipEntryInfo {
                        name: clean_name,
                        method,
                        crc32,
                        compressed_size: comp_size,
                        uncompressed_size: uncomp_size,
                        local_header_offset: local_off,
                        flags,
                    },
                );
            }
            pos = next_pos;
        }

        if spans.len() > 1 {
            spans.sort_unstable_by_key(|&(s, _)| s);
            for w in spans.windows(2) {
                if w[0].1 > w[1].0 {
                    return Err(XlsxError::Format("Overlapping ZIP entry spans".to_owned()));
                }
            }
        }

        Ok(())
    }

    pub fn get_entry(&self, name: &str) -> Result<Option<ZipEntryInfo>, XlsxError> {
        let clean = validate_zip_path(name)?;
        if let Some(e) = self.entries.get(&clean) {
            return Ok(Some(e.clone()));
        }
        let lower = clean.to_ascii_lowercase();
        if let Some(real) = self.lower_entries.get(&lower) {
            return Ok(self.entries.get(real).cloned());
        }
        Ok(None)
    }

    fn locate_data_span(&mut self, entry: &ZipEntryInfo) -> Result<(u64, u64), XlsxError> {
        if (entry.flags & 0x0001) != 0 {
            return Err(XlsxError::Security(format!(
                "Encrypted ZIP entries are not supported: {}",
                entry.name
            )));
        }
        if entry.uncompressed_size > self.limits.max_entry_uncompressed_bytes {
            return Err(XlsxError::Limit(format!(
                "Entry {} exceeds max_entry_uncompressed_bytes ({})",
                entry.name, self.limits.max_entry_uncompressed_bytes
            )));
        }
        let lfh_end = entry.local_header_offset.checked_add(30).ok_or_else(|| {
            XlsxError::Format(format!("ZIP LFH offset overflow for {}", entry.name))
        })?;
        if lfh_end > self.file_len {
            return Err(XlsxError::Format(format!(
                "Invalid ZIP local file header for {}",
                entry.name
            )));
        }
        let lfh = self.source.read_exact_at(entry.local_header_offset, 30)?;
        if read_u32(&lfh) != SIG_LOCAL {
            return Err(XlsxError::Format(format!(
                "Invalid ZIP local file header signature for {}",
                entry.name
            )));
        }
        if read_u16(&lfh[8..]) != entry.method {
            return Err(XlsxError::Format(format!(
                "ZIP LFH/CD compression method mismatch for {}",
                entry.name
            )));
        }
        let name_len = read_u16(&lfh[26..]) as u64;
        let extra_len = read_u16(&lfh[28..]) as u64;
        let data_start = lfh_end
            .checked_add(name_len)
            .and_then(|v| v.checked_add(extra_len))
            .ok_or_else(|| XlsxError::Format(format!("ZIP offset overflow for {}", entry.name)))?;
        let data_end = data_start
            .checked_add(entry.compressed_size)
            .ok_or_else(|| XlsxError::Format(format!("ZIP size overflow for {}", entry.name)))?;
        if data_end > self.file_len {
            return Err(XlsxError::Format(format!(
                "Truncated ZIP entry data for {}",
                entry.name
            )));
        }
        Ok((data_start, entry.compressed_size))
    }

    pub fn read_entry(&mut self, name: &str) -> Result<Option<Vec<u8>>, XlsxError> {
        let Some(entry) = self.get_entry(name)? else {
            return Ok(None);
        };
        let mut reader = self.open_entry_reader_info(&entry)?;
        let init_cap = (entry.uncompressed_size as usize).min(4 * 1024 * 1024);
        let mut out = Vec::with_capacity(init_cap);
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = reader.read_chunk(&mut buf)?;
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        Ok(Some(out))
    }

    pub fn open_entry_reader(
        &mut self,
        name: &str,
    ) -> Result<Option<EntryStreamReader<'_>>, XlsxError> {
        let Some(entry) = self.get_entry(name)? else {
            return Ok(None);
        };
        Ok(Some(self.open_entry_reader_info(&entry)?))
    }

    fn open_entry_reader_info(
        &mut self,
        entry: &ZipEntryInfo,
    ) -> Result<EntryStreamReader<'_>, XlsxError> {
        let (data_start, comp_len) = self.locate_data_span(entry)?;
        let raw_reader: Box<dyn Read + '_> = match &mut self.source {
            ZipSource::Bytes(b) => {
                let s = usize::try_from(data_start)
                    .map_err(|_| XlsxError::Format("ZIP offset overflow".to_owned()))?;
                let c = usize::try_from(comp_len)
                    .map_err(|_| XlsxError::Format("ZIP size overflow".to_owned()))?;
                let e = s
                    .checked_add(c)
                    .ok_or_else(|| XlsxError::Format("ZIP span overflow".to_owned()))?;
                Box::new(Cursor::new(&b[s..e]))
            }
            ZipSource::File(f) => {
                let mut cloned = f.try_clone()?;
                cloned.seek(SeekFrom::Start(data_start))?;
                Box::new(cloned.take(comp_len))
            }
        };

        let decoder: Box<dyn Read + '_> = match entry.method {
            0 => raw_reader,
            8 => Box::new(DeflateDecoder::new(raw_reader)),
            m => {
                return Err(XlsxError::Format(format!(
                    "Unsupported ZIP compression method {m} for {}",
                    entry.name
                )));
            }
        };

        Ok(EntryStreamReader {
            inner: decoder,
            hasher: CrcHasher::new(),
            expected_crc: entry.crc32,
            expected_size: entry.uncompressed_size,
            compressed_size: comp_len,
            bytes_read: 0,
            max_entry_bytes: self.limits.max_entry_uncompressed_bytes,
            max_total_bytes: self.limits.max_uncompressed_bytes,
            total_decompressed: Arc::clone(&self.total_decompressed),
            max_ratio: self.limits.max_compression_ratio,
            ratio_grace: self.limits.ratio_grace_bytes,
            finished: false,
            entry_name: entry.name.clone(),
        })
    }
}

pub struct EntryStreamReader<'a> {
    inner: Box<dyn Read + 'a>,
    hasher: CrcHasher,
    expected_crc: u32,
    expected_size: u64,
    compressed_size: u64,
    bytes_read: u64,
    max_entry_bytes: u64,
    max_total_bytes: u64,
    total_decompressed: Arc<AtomicU64>,
    max_ratio: f64,
    ratio_grace: u64,
    finished: bool,
    entry_name: String,
}

impl<'a> EntryStreamReader<'a> {
    pub fn read_chunk(&mut self, buf: &mut [u8]) -> Result<usize, XlsxError> {
        let n = self
            .inner
            .read(buf)
            .map_err(|e| XlsxError::Format(format!("DEFLATE error in {}: {e}", self.entry_name)))?;
        if n == 0 {
            if !self.finished {
                self.finished = true;
                let actual_crc = self.hasher.clone().finalize();
                if actual_crc != self.expected_crc {
                    return Err(XlsxError::Format(format!(
                        "CRC32 mismatch for {}",
                        self.entry_name
                    )));
                }
                if self.bytes_read != self.expected_size {
                    return Err(XlsxError::Format(format!(
                        "Uncompressed size mismatch for {}",
                        self.entry_name
                    )));
                }
            }
            return Ok(0);
        }
        let n64 = n as u64;
        self.bytes_read = self
            .bytes_read
            .checked_add(n64)
            .ok_or_else(|| XlsxError::Limit("Entry byte count overflow".to_owned()))?;
        if self.bytes_read > self.expected_size {
            return Err(XlsxError::Format(format!(
                "Decompressed size exceeds ZIP header uncompressed_size for {}",
                self.entry_name
            )));
        }
        if self.bytes_read > self.max_entry_bytes {
            return Err(XlsxError::Limit(format!(
                "Decompressed entry {} exceeds max_entry_uncompressed_bytes",
                self.entry_name
            )));
        }
        let prev_total = self.total_decompressed.fetch_add(n64, Ordering::Relaxed);
        if prev_total
            .checked_add(n64)
            .is_none_or(|tot| tot > self.max_total_bytes)
        {
            return Err(XlsxError::Limit(format!(
                "Total decompressed bytes exceeds max_uncompressed_bytes ({})",
                self.max_total_bytes
            )));
        }
        if self.bytes_read > self.ratio_grace
            && self.compressed_size > 0
            && (self.bytes_read as f64) / (self.compressed_size as f64) > self.max_ratio
        {
            return Err(XlsxError::Limit(format!(
                "Decompression ratio for {} exceeds max_compression_ratio ({})",
                self.entry_name, self.max_ratio
            )));
        }
        self.hasher.update(&buf[..n]);
        Ok(n)
    }
}

/// Owned-source ZIP reader for standalone StreamReader / multi-thread workers.
#[derive(Clone)]
pub struct OwnedZipArchive {
    source_bytes: Option<Arc<Vec<u8>>>,
    source_file: Option<Arc<File>>,
    file_len: u64,
    entries: HashMap<String, ZipEntryInfo>,
    lower_entries: HashMap<String, String>,
    pub limits: SecurityLimits,
    total_decompressed: Arc<AtomicU64>,
}

struct PositionedFileReader {
    file: Arc<File>,
    pos: u64,
    end: u64,
}

impl Read for PositionedFileReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let avail = self.end.saturating_sub(self.pos);
        if avail == 0 {
            return Ok(0);
        }
        let take = (avail.min(buf.len() as u64)) as usize;
        #[cfg(unix)]
        let n =
            std::os::unix::fs::FileExt::read_at(self.file.as_ref(), &mut buf[..take], self.pos)?;
        #[cfg(windows)]
        let n = std::os::windows::fs::FileExt::seek_read(
            self.file.as_ref(),
            &mut buf[..take],
            self.pos,
        )?;
        self.pos += n as u64;
        Ok(n)
    }
}

fn read_exact_at_file(file: &File, mut offset: u64, mut out: &mut [u8]) -> io::Result<()> {
    while !out.is_empty() {
        #[cfg(unix)]
        let n = std::os::unix::fs::FileExt::read_at(file, out, offset)?;
        #[cfg(windows)]
        let n = std::os::windows::fs::FileExt::seek_read(file, out, offset)?;
        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Unexpected EOF reading ZIP entry",
            ));
        }
        offset += n as u64;
        out = &mut out[n..];
    }
    Ok(())
}

struct ArcSliceReader {
    data: Arc<Vec<u8>>,
    pos: usize,
    end: usize,
}

impl Read for ArcSliceReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let avail = self.end.saturating_sub(self.pos);
        if avail == 0 {
            return Ok(0);
        }
        let take = avail.min(buf.len());
        buf[..take].copy_from_slice(&self.data[self.pos..self.pos + take]);
        self.pos += take;
        Ok(take)
    }
}

impl OwnedZipArchive {
    pub fn from_bytes(bytes: Vec<u8>, limits: SecurityLimits) -> Result<Self, XlsxError> {
        let (entries, lower_entries, file_len) = {
            let z = ZipArchive::from_bytes(&bytes, limits.clone())?;
            (z.entries, z.lower_entries, z.file_len)
        };
        Ok(Self {
            source_bytes: Some(Arc::new(bytes)),
            source_file: None,
            file_len,
            entries,
            lower_entries,
            limits,
            total_decompressed: Arc::new(AtomicU64::new(0)),
        })
    }

    pub fn open_path(path: &str, limits: SecurityLimits) -> Result<Self, XlsxError> {
        let f = File::open(path)?;
        let (entries, lower_entries, file_len, source_file) = {
            let z = ZipArchive::open_file(f, limits.clone())?;
            let f_back = match z.source {
                ZipSource::File(file) => Some(Arc::new(file)),
                ZipSource::Bytes(_) => None,
            };
            (z.entries, z.lower_entries, z.file_len, f_back)
        };
        Ok(Self {
            source_bytes: None,
            source_file,
            file_len,
            entries,
            lower_entries,
            limits,
            total_decompressed: Arc::new(AtomicU64::new(0)),
        })
    }

    pub fn get_entry(&self, name: &str) -> Result<Option<ZipEntryInfo>, XlsxError> {
        let clean = validate_zip_path(name)?;
        if let Some(e) = self.entries.get(&clean) {
            return Ok(Some(e.clone()));
        }
        let lower = clean.to_ascii_lowercase();
        if let Some(real) = self.lower_entries.get(&lower) {
            return Ok(self.entries.get(real).cloned());
        }
        Ok(None)
    }

    pub fn read_entry(&self, name: &str) -> Result<Option<Vec<u8>>, XlsxError> {
        let Some(entry) = self.get_entry(name)? else {
            return Ok(None);
        };
        let mut reader = self.open_entry_reader_info(&entry)?;
        let cap = (entry.compressed_size as usize)
            .saturating_mul(12)
            .max(4 * 1024 * 1024)
            .min(entry.uncompressed_size as usize);
        let mut out = Vec::with_capacity(cap);
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = reader.read_chunk(&mut buf)?;
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        Ok(Some(out))
    }

    pub fn open_entry_reader(&self, name: &str) -> Result<Option<OwnedEntryReader>, XlsxError> {
        let Some(entry) = self.get_entry(name)? else {
            return Ok(None);
        };
        Ok(Some(self.open_entry_reader_info(&entry)?))
    }

    fn open_entry_reader_info(&self, entry: &ZipEntryInfo) -> Result<OwnedEntryReader, XlsxError> {
        if (entry.flags & 0x0001) != 0 {
            return Err(XlsxError::Security(format!(
                "Encrypted ZIP entries are not supported: {}",
                entry.name
            )));
        }
        if entry.uncompressed_size > self.limits.max_entry_uncompressed_bytes {
            return Err(XlsxError::Limit(format!(
                "Entry {} exceeds max_entry_uncompressed_bytes",
                entry.name
            )));
        }
        let lfh_end = entry.local_header_offset.checked_add(30).ok_or_else(|| {
            XlsxError::Format(format!("ZIP LFH offset overflow for {}", entry.name))
        })?;
        if lfh_end > self.file_len {
            return Err(XlsxError::Format(format!(
                "Invalid ZIP local file header for {}",
                entry.name
            )));
        }

        let mut lfh = [0u8; 30];
        if let Some(ref b) = self.source_bytes {
            let off = usize::try_from(entry.local_header_offset)
                .map_err(|_| XlsxError::Format("ZIP LFH offset overflow".to_owned()))?;
            lfh.copy_from_slice(&b[off..off + 30]);
        } else if let Some(ref f) = self.source_file {
            read_exact_at_file(f.as_ref(), entry.local_header_offset, &mut lfh)?;
        }

        if read_u32(&lfh) != SIG_LOCAL {
            return Err(XlsxError::Format(format!(
                "Invalid ZIP local file header signature for {}",
                entry.name
            )));
        }
        if read_u16(&lfh[8..]) != entry.method {
            return Err(XlsxError::Format(format!(
                "ZIP LFH/CD compression method mismatch for {}",
                entry.name
            )));
        }
        let name_len = read_u16(&lfh[26..]) as u64;
        let extra_len = read_u16(&lfh[28..]) as u64;
        let data_start = lfh_end
            .checked_add(name_len)
            .and_then(|v| v.checked_add(extra_len))
            .ok_or_else(|| XlsxError::Format(format!("ZIP offset overflow for {}", entry.name)))?;
        let data_end = data_start
            .checked_add(entry.compressed_size)
            .ok_or_else(|| XlsxError::Format(format!("ZIP size overflow for {}", entry.name)))?;
        if data_end > self.file_len {
            return Err(XlsxError::Format(format!(
                "Truncated ZIP entry data for {}",
                entry.name
            )));
        }

        let raw: Box<dyn Read + Send> = if let Some(ref b) = self.source_bytes {
            let s = usize::try_from(data_start)
                .map_err(|_| XlsxError::Format("ZIP offset overflow".to_owned()))?;
            let e = usize::try_from(data_end)
                .map_err(|_| XlsxError::Format("ZIP span overflow".to_owned()))?;
            Box::new(ArcSliceReader {
                data: Arc::clone(b),
                pos: s,
                end: e,
            })
        } else if let Some(ref f) = self.source_file {
            Box::new(PositionedFileReader {
                file: Arc::clone(f),
                pos: data_start,
                end: data_end,
            })
        } else {
            return Err(XlsxError::Format("Missing ZIP source".to_owned()));
        };

        let inner: Box<dyn Read + Send> = match entry.method {
            0 => raw,
            8 => Box::new(DeflateDecoder::new(raw)),
            m => {
                return Err(XlsxError::Format(format!(
                    "Unsupported ZIP compression method {m} for {}",
                    entry.name
                )));
            }
        };

        Ok(OwnedEntryReader {
            inner,
            hasher: CrcHasher::new(),
            expected_crc: entry.crc32,
            expected_size: entry.uncompressed_size,
            compressed_size: entry.compressed_size,
            bytes_read: 0,
            max_entry_bytes: self.limits.max_entry_uncompressed_bytes,
            max_total_bytes: self.limits.max_uncompressed_bytes,
            total_decompressed: Arc::clone(&self.total_decompressed),
            max_ratio: self.limits.max_compression_ratio,
            ratio_grace: self.limits.ratio_grace_bytes,
            finished: false,
            entry_name: entry.name.clone(),
        })
    }
}

pub struct OwnedEntryReader {
    inner: Box<dyn Read + Send>,
    hasher: CrcHasher,
    expected_crc: u32,
    expected_size: u64,
    compressed_size: u64,
    bytes_read: u64,
    max_entry_bytes: u64,
    max_total_bytes: u64,
    total_decompressed: Arc<AtomicU64>,
    max_ratio: f64,
    ratio_grace: u64,
    finished: bool,
    entry_name: String,
}

impl OwnedEntryReader {
    pub fn read_chunk(&mut self, buf: &mut [u8]) -> Result<usize, XlsxError> {
        let n = self
            .inner
            .read(buf)
            .map_err(|e| XlsxError::Format(format!("DEFLATE error in {}: {e}", self.entry_name)))?;
        if n == 0 {
            if !self.finished {
                self.finished = true;
                let actual_crc = self.hasher.clone().finalize();
                if actual_crc != self.expected_crc {
                    return Err(XlsxError::Format(format!(
                        "CRC32 mismatch for {}",
                        self.entry_name
                    )));
                }
                if self.bytes_read != self.expected_size {
                    return Err(XlsxError::Format(format!(
                        "Uncompressed size mismatch for {}",
                        self.entry_name
                    )));
                }
            }
            return Ok(0);
        }
        let n64 = n as u64;
        self.bytes_read = self
            .bytes_read
            .checked_add(n64)
            .ok_or_else(|| XlsxError::Limit("Entry byte count overflow".to_owned()))?;
        if self.bytes_read > self.expected_size {
            return Err(XlsxError::Format(format!(
                "Decompressed size exceeds ZIP header uncompressed_size for {}",
                self.entry_name
            )));
        }
        if self.bytes_read > self.max_entry_bytes {
            return Err(XlsxError::Limit(format!(
                "Decompressed entry {} exceeds max_entry_uncompressed_bytes",
                self.entry_name
            )));
        }
        let prev_total = self.total_decompressed.fetch_add(n64, Ordering::Relaxed);
        if prev_total
            .checked_add(n64)
            .is_none_or(|tot| tot > self.max_total_bytes)
        {
            return Err(XlsxError::Limit(format!(
                "Total decompressed bytes exceeds max_uncompressed_bytes ({})",
                self.max_total_bytes
            )));
        }
        if self.bytes_read > self.ratio_grace
            && self.compressed_size > 0
            && (self.bytes_read as f64) / (self.compressed_size as f64) > self.max_ratio
        {
            return Err(XlsxError::Limit(format!(
                "Decompression ratio for {} exceeds max_compression_ratio ({})",
                self.entry_name, self.max_ratio
            )));
        }
        self.hasher.update(&buf[..n]);
        Ok(n)
    }
}

struct WrittenZipEntry {
    name_bytes: Vec<u8>,
    method: u16,
    crc32: u32,
    comp_size: u64,
    uncomp_size: u64,
    local_header_offset: u64,
    flags: u16,
}

struct CountingWriter<W: Write> {
    inner: W,
    written: u64,
}

impl<W: Write> Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.written += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

enum StreamEncoderState<W: Write> {
    Store(CountingWriter<W>),
    Deflate(DeflateEncoder<CountingWriter<W>>),
    Precompressed(CountingWriter<W>),
}

pub struct ZipStreamWriter<W: Write> {
    writer: Option<CountingWriter<W>>,
    entries: Vec<WrittenZipEntry>,
    compression_level: u32,
    force_zip64: bool,
    active: Option<ActiveStreamEntry<W>>,
}

struct ActiveStreamEntry<W: Write> {
    name_bytes: Vec<u8>,
    local_header_offset: u64,
    method: u16,
    crc: CrcHasher,
    uncomp_size: u64,
    comp_start_written: u64,
    encoder: StreamEncoderState<W>,
}

impl<W: Write> ZipStreamWriter<W> {
    pub fn new(inner: W, compression_level: u32, force_zip64: bool) -> Self {
        Self {
            writer: Some(CountingWriter { inner, written: 0 }),
            entries: Vec::new(),
            compression_level,
            force_zip64,
            active: None,
        }
    }

    pub fn write_entry(&mut self, name: &str, data: &[u8]) -> Result<(), XlsxError> {
        if self.active.is_some() {
            return Err(XlsxError::Format(
                "Cannot write_entry while streaming entry is open".to_owned(),
            ));
        }
        let uncomp_size = data.len() as u64;
        let method = if self.compression_level == 0 {
            0u16
        } else {
            8u16
        };
        let mut crc_h = CrcHasher::new();
        crc_h.update(data);
        let crc = crc_h.finalize();

        let comp_owned: Vec<u8>;
        let comp_slice: &[u8] = if method == 0 {
            data
        } else {
            let mut enc = DeflateEncoder::new(
                Vec::with_capacity(data.len() / 2),
                Compression::new(self.compression_level.min(9)),
            );
            enc.write_all(data)?;
            comp_owned = enc.finish()?;
            &comp_owned
        };
        self.write_precompressed_entry(name, comp_slice, uncomp_size, crc, method)
    }

    pub fn write_precompressed_entry(
        &mut self,
        name: &str,
        comp_slice: &[u8],
        uncomp_size: u64,
        crc: u32,
        method: u16,
    ) -> Result<(), XlsxError> {
        if self.active.is_some() {
            return Err(XlsxError::Format(
                "Cannot write_precompressed_entry while streaming entry is open".to_owned(),
            ));
        }
        let name_bytes = name.as_bytes().to_vec();
        let comp_size = comp_slice.len() as u64;

        let w = self.writer.as_mut().unwrap();
        let local_header_offset = w.written;
        let needs_zip64 = self.force_zip64
            || uncomp_size >= U32_MAX
            || comp_size >= U32_MAX
            || local_header_offset >= U32_MAX;

        let extra_len: u16 = if needs_zip64 { 20 } else { 0 };
        let mut lfh = Vec::with_capacity(30 + name_bytes.len() + extra_len as usize);
        lfh.extend_from_slice(&SIG_LOCAL.to_le_bytes());
        lfh.extend_from_slice(&(if needs_zip64 { 45u16 } else { 20u16 }).to_le_bytes());
        lfh.extend_from_slice(&0x0800u16.to_le_bytes());
        lfh.extend_from_slice(&method.to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes());
        lfh.extend_from_slice(&0x5421u16.to_le_bytes());
        lfh.extend_from_slice(&crc.to_le_bytes());
        lfh.extend_from_slice(
            &(if needs_zip64 {
                U32_MAX as u32
            } else {
                comp_size as u32
            })
            .to_le_bytes(),
        );
        lfh.extend_from_slice(
            &(if needs_zip64 {
                U32_MAX as u32
            } else {
                uncomp_size as u32
            })
            .to_le_bytes(),
        );
        lfh.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        lfh.extend_from_slice(&extra_len.to_le_bytes());
        lfh.extend_from_slice(&name_bytes);
        if needs_zip64 {
            lfh.extend_from_slice(&0x0001u16.to_le_bytes());
            lfh.extend_from_slice(&16u16.to_le_bytes());
            lfh.extend_from_slice(&uncomp_size.to_le_bytes());
            lfh.extend_from_slice(&comp_size.to_le_bytes());
        }
        w.write_all(&lfh)?;
        w.write_all(comp_slice)?;

        self.entries.push(WrittenZipEntry {
            name_bytes,
            method,
            crc32: crc,
            comp_size,
            uncomp_size,
            local_header_offset,
            flags: 0x0800,
        });
        Ok(())
    }

    pub fn begin_stream_entry(&mut self, name: &str) -> Result<(), XlsxError> {
        if self.active.is_some() {
            return Err(XlsxError::Format(
                "A streaming ZIP entry is already open".to_owned(),
            ));
        }
        let name_bytes = name.as_bytes().to_vec();
        let method = if self.compression_level == 0 {
            0u16
        } else {
            8u16
        };
        let mut w = self.writer.take().unwrap();
        let local_header_offset = w.written;

        let mut lfh = Vec::with_capacity(30 + name_bytes.len());
        lfh.extend_from_slice(&SIG_LOCAL.to_le_bytes());
        lfh.extend_from_slice(&(if self.force_zip64 { 45u16 } else { 20u16 }).to_le_bytes());
        lfh.extend_from_slice(&0x0808u16.to_le_bytes());
        lfh.extend_from_slice(&method.to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes());
        lfh.extend_from_slice(&0x5421u16.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes());
        lfh.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes());
        lfh.extend_from_slice(&name_bytes);
        w.write_all(&lfh)?;

        let comp_start_written = w.written;
        let encoder = if method == 0 {
            StreamEncoderState::Store(w)
        } else {
            StreamEncoderState::Deflate(DeflateEncoder::new(
                w,
                Compression::new(self.compression_level.min(9)),
            ))
        };

        self.active = Some(ActiveStreamEntry {
            name_bytes,
            local_header_offset,
            method,
            crc: CrcHasher::new(),
            uncomp_size: 0,
            comp_start_written,
            encoder,
        });
        Ok(())
    }

    pub fn begin_precompressed_stream_entry(&mut self, name: &str) -> Result<(), XlsxError> {
        if self.active.is_some() {
            return Err(XlsxError::Format(
                "A streaming ZIP entry is already open".to_owned(),
            ));
        }
        let name_bytes = name.as_bytes().to_vec();
        let method = if self.compression_level == 0 {
            0u16
        } else {
            8u16
        };
        let mut w = self.writer.take().unwrap();
        let local_header_offset = w.written;

        let mut lfh = Vec::with_capacity(30 + name_bytes.len());
        lfh.extend_from_slice(&SIG_LOCAL.to_le_bytes());
        lfh.extend_from_slice(&(if self.force_zip64 { 45u16 } else { 20u16 }).to_le_bytes());
        lfh.extend_from_slice(&0x0808u16.to_le_bytes());
        lfh.extend_from_slice(&method.to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes());
        lfh.extend_from_slice(&0x5421u16.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes());
        lfh.extend_from_slice(&0u32.to_le_bytes());
        lfh.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        lfh.extend_from_slice(&0u16.to_le_bytes());
        lfh.extend_from_slice(&name_bytes);
        w.write_all(&lfh)?;

        let comp_start_written = w.written;
        self.active = Some(ActiveStreamEntry {
            name_bytes,
            local_header_offset,
            method,
            crc: CrcHasher::new(),
            uncomp_size: 0,
            comp_start_written,
            encoder: StreamEncoderState::Precompressed(w),
        });
        Ok(())
    }

    pub fn write_precompressed_stream_chunk(
        &mut self,
        comp_data: &[u8],
        uncomp_len: u64,
        chunk_crc: &CrcHasher,
    ) -> Result<(), XlsxError> {
        let active = self
            .active
            .as_mut()
            .ok_or_else(|| XlsxError::Format("No streaming ZIP entry open".to_owned()))?;
        if uncomp_len > 0 {
            active.crc.combine(chunk_crc);
            active.uncomp_size += uncomp_len;
        }
        if !comp_data.is_empty() {
            match &mut active.encoder {
                StreamEncoderState::Precompressed(w) => w.write_all(comp_data)?,
                _ => {
                    return Err(XlsxError::Format(
                        "Active ZIP entry is not precompressed".to_owned(),
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn write_stream_chunk(&mut self, data: &[u8]) -> Result<(), XlsxError> {
        if data.is_empty() {
            return Ok(());
        }
        let active = self
            .active
            .as_mut()
            .ok_or_else(|| XlsxError::Format("No streaming ZIP entry open".to_owned()))?;
        active.uncomp_size += data.len() as u64;
        active.crc.update(data);
        match &mut active.encoder {
            StreamEncoderState::Store(w) => w.write_all(data)?,
            StreamEncoderState::Deflate(d) => d.write_all(data)?,
            StreamEncoderState::Precompressed(_) => {
                return Err(XlsxError::Format(
                    "Cannot write raw chunk to precompressed ZIP entry".to_owned(),
                ));
            }
        }
        Ok(())
    }

    pub fn end_stream_entry(&mut self) -> Result<(), XlsxError> {
        let active = self
            .active
            .take()
            .ok_or_else(|| XlsxError::Format("No streaming ZIP entry open".to_owned()))?;
        let mut w = match active.encoder {
            StreamEncoderState::Store(w) => w,
            StreamEncoderState::Deflate(d) => d.finish()?,
            StreamEncoderState::Precompressed(w) => w,
        };
        let comp_size = w.written - active.comp_start_written;
        let crc = active.crc.finalize();
        let use_z64_dd = self.force_zip64 || comp_size >= U32_MAX || active.uncomp_size >= U32_MAX;

        w.write_all(&SIG_DATA_DESC.to_le_bytes())?;
        w.write_all(&crc.to_le_bytes())?;
        if use_z64_dd {
            w.write_all(&comp_size.to_le_bytes())?;
            w.write_all(&active.uncomp_size.to_le_bytes())?;
        } else {
            w.write_all(&(comp_size as u32).to_le_bytes())?;
            w.write_all(&(active.uncomp_size as u32).to_le_bytes())?;
        }

        self.writer = Some(w);
        self.entries.push(WrittenZipEntry {
            name_bytes: active.name_bytes,
            method: active.method,
            crc32: crc,
            comp_size,
            uncomp_size: active.uncomp_size,
            local_header_offset: active.local_header_offset,
            flags: 0x0808,
        });
        Ok(())
    }

    pub fn finish(mut self) -> Result<W, XlsxError> {
        if self.active.is_some() {
            return Err(XlsxError::Format(
                "Cannot finish ZIP while streaming entry is open".to_owned(),
            ));
        }
        let mut w = self.writer.take().unwrap();
        let cd_start = w.written;

        for e in &self.entries {
            let need_u = self.force_zip64 || e.uncomp_size >= U32_MAX;
            let need_c = self.force_zip64 || e.comp_size >= U32_MAX;
            let need_o = self.force_zip64 || e.local_header_offset >= U32_MAX;
            let has_z64 = need_u || need_c || need_o;
            let z64_payload: u16 = (if need_u { 8 } else { 0 })
                + (if need_c { 8 } else { 0 })
                + (if need_o { 8 } else { 0 });
            let extra_len: u16 = if has_z64 { 4 + z64_payload } else { 0 };

            w.write_all(&SIG_CD.to_le_bytes())?;
            w.write_all(&(if has_z64 { 45u16 } else { 20u16 }).to_le_bytes())?;
            w.write_all(&(if has_z64 { 45u16 } else { 20u16 }).to_le_bytes())?;
            w.write_all(&e.flags.to_le_bytes())?;
            w.write_all(&e.method.to_le_bytes())?;
            w.write_all(&0u16.to_le_bytes())?;
            w.write_all(&0x5421u16.to_le_bytes())?;
            w.write_all(&e.crc32.to_le_bytes())?;
            w.write_all(
                &(if need_c {
                    U32_MAX as u32
                } else {
                    e.comp_size as u32
                })
                .to_le_bytes(),
            )?;
            w.write_all(
                &(if need_u {
                    U32_MAX as u32
                } else {
                    e.uncomp_size as u32
                })
                .to_le_bytes(),
            )?;
            w.write_all(&(e.name_bytes.len() as u16).to_le_bytes())?;
            w.write_all(&extra_len.to_le_bytes())?;
            w.write_all(&0u16.to_le_bytes())?;
            w.write_all(&0u16.to_le_bytes())?;
            w.write_all(&0u16.to_le_bytes())?;
            w.write_all(&0u32.to_le_bytes())?;
            w.write_all(
                &(if need_o {
                    U32_MAX as u32
                } else {
                    e.local_header_offset as u32
                })
                .to_le_bytes(),
            )?;
            w.write_all(&e.name_bytes)?;
            if has_z64 {
                w.write_all(&0x0001u16.to_le_bytes())?;
                w.write_all(&z64_payload.to_le_bytes())?;
                if need_u {
                    w.write_all(&e.uncomp_size.to_le_bytes())?;
                }
                if need_c {
                    w.write_all(&e.comp_size.to_le_bytes())?;
                }
                if need_o {
                    w.write_all(&e.local_header_offset.to_le_bytes())?;
                }
            }
        }

        let cd_size = w.written - cd_start;
        let count = self.entries.len() as u64;
        let need_z64_eocd =
            self.force_zip64 || count >= U16_MAX || cd_size >= U32_MAX || cd_start >= U32_MAX;

        if need_z64_eocd {
            let z64_off = w.written;
            w.write_all(&SIG_ZIP64_EOCD.to_le_bytes())?;
            w.write_all(&44u64.to_le_bytes())?;
            w.write_all(&45u16.to_le_bytes())?;
            w.write_all(&45u16.to_le_bytes())?;
            w.write_all(&0u32.to_le_bytes())?;
            w.write_all(&0u32.to_le_bytes())?;
            w.write_all(&count.to_le_bytes())?;
            w.write_all(&count.to_le_bytes())?;
            w.write_all(&cd_size.to_le_bytes())?;
            w.write_all(&cd_start.to_le_bytes())?;

            w.write_all(&SIG_ZIP64_LOCATOR.to_le_bytes())?;
            w.write_all(&0u32.to_le_bytes())?;
            w.write_all(&z64_off.to_le_bytes())?;
            w.write_all(&1u32.to_le_bytes())?;
        }

        w.write_all(&SIG_EOCD.to_le_bytes())?;
        w.write_all(&0u16.to_le_bytes())?;
        w.write_all(&0u16.to_le_bytes())?;
        w.write_all(
            &(if need_z64_eocd {
                U16_MAX as u16
            } else {
                count as u16
            })
            .to_le_bytes(),
        )?;
        w.write_all(
            &(if need_z64_eocd {
                U16_MAX as u16
            } else {
                count as u16
            })
            .to_le_bytes(),
        )?;
        w.write_all(
            &(if need_z64_eocd {
                U32_MAX as u32
            } else {
                cd_size as u32
            })
            .to_le_bytes(),
        )?;
        w.write_all(
            &(if need_z64_eocd {
                U32_MAX as u32
            } else {
                cd_start as u32
            })
            .to_le_bytes(),
        )?;
        w.write_all(&0u16.to_le_bytes())?;
        w.flush()?;
        Ok(w.inner)
    }
}
