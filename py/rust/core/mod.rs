pub mod dates;
pub mod formula;
pub mod ooxml;
pub mod reader;
pub mod simd_xml;
pub mod writer;
pub mod xml;
pub mod zip;

use std::fmt;
use std::io;

#[derive(Clone, Debug)]
pub struct SecurityLimits {
    pub max_uncompressed_bytes: u64,
    pub max_entry_uncompressed_bytes: u64,
    pub max_compression_ratio: f64,
    pub ratio_grace_bytes: u64,
    pub max_entries: usize,
    pub max_shared_strings: usize,
}

impl Default for SecurityLimits {
    fn default() -> Self {
        Self {
            max_uncompressed_bytes: 2 * 1024 * 1024 * 1024,
            max_entry_uncompressed_bytes: 1024 * 1024 * 1024,
            max_compression_ratio: 100.0,
            ratio_grace_bytes: 10 * 1024 * 1024,
            max_entries: 65_536,
            max_shared_strings: 10_000_000,
        }
    }
}

#[derive(Debug)]
pub enum XlsxError {
    Format(String),
    Security(String),
    Limit(String),
    Io(io::Error),
}

impl fmt::Display for XlsxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Format(msg) | Self::Security(msg) | Self::Limit(msg) => f.write_str(msg),
            Self::Io(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for XlsxError {}

impl From<io::Error> for XlsxError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

/// Cap default automatic parallelism at `max(1, OS cores - 1)` per ADR-003.
pub fn default_threads() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        1
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::thread::available_parallelism()
            .map(|n| n.get().saturating_sub(1).max(1))
            .unwrap_or(1)
    }
}
