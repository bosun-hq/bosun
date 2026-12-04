//! Strict in-memory POSIX ustar / PAX uncompressed tar indexer for `site` artifacts.
//! Never extracts tar member paths to the filesystem.

use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
};

pub(crate) const MAX_SITE_FILES: usize = 2_000;
pub(crate) const MAX_SITE_CONTENT_BYTES: u64 = 50 * 1024 * 1024;
pub(crate) const MAX_SITE_ARCHIVE_BYTES: u64 = 52 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TarSpan {
    pub(crate) offset: u64,
    pub(crate) len: u64,
}

#[derive(Debug)]
pub(crate) struct TarIndex {
    pub(crate) members: HashMap<String, TarSpan>,
}

impl TarIndex {
    pub(crate) fn scan(file: &mut File) -> Result<Self, String> {
        let total_len = file
            .metadata()
            .map_err(|_| "Could not stat site archive".to_owned())?
            .len();
        if total_len == 0 || total_len % 512 != 0 {
            return Err("Site tar archive must be non-empty and 512-byte aligned".into());
        }
        if total_len > MAX_SITE_ARCHIVE_BYTES {
            return Err("Site archive exceeds maximum size".into());
        }

        file.seek(SeekFrom::Start(0))
            .map_err(|_| "Could not seek site archive".to_owned())?;

        let mut offset: u64 = 0;
        let mut header = [0u8; 512];
        let mut has_pax = false;
        let mut pax_path: Option<String> = None;
        let mut members = HashMap::new();
        let mut content_bytes: u64 = 0;

        while offset + 512 <= total_len {
            file.seek(SeekFrom::Start(offset))
                .map_err(|_| "Could not seek tar header".to_owned())?;
            file.read_exact(&mut header)
                .map_err(|_| "Could not read tar header".to_owned())?;

            if header.iter().all(|&b| b == 0) {
                if has_pax {
                    return Err("Dangling PAX header at end of archive".into());
                }
                // Verify all remaining blocks after the EOF zero block are also zero.
                let mut tail_off = offset + 512;
                let mut tail_buf = [0u8; 4096];
                while tail_off < total_len {
                    let to_read = ((total_len - tail_off) as usize).min(tail_buf.len());
                    file.read_exact(&mut tail_buf[..to_read])
                        .map_err(|_| "Could not read tar EOF padding".to_owned())?;
                    if tail_buf[..to_read].iter().any(|&b| b != 0) {
                        return Err("Tar archive contains non-zero trailing data after EOF".into());
                    }
                    tail_off += to_read as u64;
                }
                break;
            }

            if !verify_checksum(&header)? {
                return Err("Tar header checksum mismatch".into());
            }

            let size = parse_octal(&header[124..136])?;
            let typeflag = header[156];
            let data_start = offset
                .checked_add(512)
                .ok_or_else(|| "Tar offset overflow".to_owned())?;
            let padded = size
                .checked_add(511)
                .map(|v| (v / 512) * 512)
                .ok_or_else(|| "Tar member size overflow".to_owned())?;
            let next_offset = data_start
                .checked_add(padded)
                .ok_or_else(|| "Tar next offset overflow".to_owned())?;
            if next_offset > total_len {
                return Err("Tar member extends past end of archive".into());
            }

            if typeflag == b'x' {
                if has_pax {
                    return Err("Consecutive PAX headers are not allowed".into());
                }
                if size > 16 * 1024 {
                    return Err("PAX header exceeds size limit".into());
                }
                let mut pax_buf = vec![0u8; size as usize];
                file.read_exact(&mut pax_buf)
                    .map_err(|_| "Could not read PAX header".to_owned())?;
                pax_path = parse_pax_path(&pax_buf)?;
                has_pax = true;
                offset = next_offset;
                continue;
            }

            let raw_name = read_cstr(&header[0..100])?;
            let is_ustar = &header[257..263] == b"ustar\0" || &header[257..265] == b"ustar  \0";
            let raw_prefix = if is_ustar {
                read_cstr(&header[345..500])?
            } else {
                String::new()
            };
            has_pax = false;
            let combined = match pax_path.take() {
                Some(p) => p,
                None if !raw_prefix.is_empty() => format!("{raw_prefix}/{raw_name}"),
                None => raw_name,
            };
            let normalized = combined.strip_prefix("./").unwrap_or(&combined);

            if typeflag == b'5' {
                if size != 0 {
                    return Err("Tar directory entry must have zero size".into());
                }
                let dir_clean = normalized.strip_suffix('/').unwrap_or(normalized);
                if !dir_clean.is_empty() && dir_clean != "." && !is_safe_rel_path(dir_clean) {
                    return Err("Tar contains invalid directory path".into());
                }
                offset = next_offset;
                continue;
            }

            if typeflag != b'0' && typeflag != 0 {
                return Err("Tar contains unsupported member type".into());
            }

            if !is_safe_rel_path(normalized) {
                return Err("Tar contains unsafe member path".into());
            }
            if members.contains_key(normalized) {
                return Err("Tar contains duplicate member path".into());
            }
            if members.len() >= MAX_SITE_FILES {
                return Err("Site exceeds file count limit".into());
            }
            content_bytes = content_bytes
                .checked_add(size)
                .ok_or_else(|| "Site content size overflow".to_owned())?;
            if content_bytes > MAX_SITE_CONTENT_BYTES {
                return Err("Site content exceeds size limit".into());
            }

            members.insert(
                normalized.to_owned(),
                TarSpan {
                    offset: data_start,
                    len: size,
                },
            );
            offset = next_offset;
        }

        if has_pax {
            return Err("Dangling PAX header at end of archive".into());
        }
        if members.is_empty() {
            return Err("Site tar archive contains no regular files".into());
        }
        Ok(Self { members })
    }
}

pub(crate) fn is_safe_rel_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > 512
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    path.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn read_cstr(slice: &[u8]) -> Result<String, String> {
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    std::str::from_utf8(&slice[..end])
        .map(str::to_owned)
        .map_err(|_| "Tar header contains invalid UTF-8".to_owned())
}

fn parse_octal(slice: &[u8]) -> Result<u64, String> {
    let raw = read_cstr(slice)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(0);
    }
    if !trimmed.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
        return Err("Malformed tar octal field".into());
    }
    u64::from_str_radix(trimmed, 8).map_err(|_| "Malformed tar octal field".to_owned())
}

fn verify_checksum(header: &[u8; 512]) -> Result<bool, String> {
    let expected = parse_octal(&header[148..156])?;
    let sum: u64 = header
        .iter()
        .enumerate()
        .map(|(i, &b)| {
            if (148..156).contains(&i) {
                0x20u64
            } else {
                u64::from(b)
            }
        })
        .sum();
    Ok(sum == expected)
}

pub(crate) fn parse_pax_path(data: &[u8]) -> Result<Option<String>, String> {
    let mut pos: usize = 0;
    let mut path = None;
    while pos < data.len() {
        let Some(rel_space) = data[pos..].iter().position(|&b| b == b' ') else {
            return Err("Malformed PAX record".into());
        };
        let len_end = pos
            .checked_add(rel_space)
            .ok_or_else(|| "PAX offset overflow".to_owned())?;
        let len_str = std::str::from_utf8(&data[pos..len_end])
            .map_err(|_| "Invalid PAX length".to_owned())?;
        if len_str.is_empty() || !len_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Malformed PAX record length".into());
        }
        let rec_len: usize = len_str
            .parse()
            .map_err(|_| "Malformed PAX record length".to_owned())?;
        let body_start = len_end
            .checked_add(1)
            .ok_or_else(|| "PAX offset overflow".to_owned())?;
        let end = pos
            .checked_add(rec_len)
            .ok_or_else(|| "PAX record length overflow".to_owned())?;
        if end <= body_start || end > data.len() {
            return Err("Truncated PAX record".into());
        }
        let body = &data[body_start..end];
        if *body.last().unwrap_or(&0) != b'\n' {
            return Err("PAX record missing trailing newline".into());
        }
        let text = std::str::from_utf8(&body[..body.len() - 1])
            .map_err(|_| "PAX record invalid UTF-8".to_owned())?;
        if let Some((k, v)) = text.split_once('=')
            && k == "path"
        {
            path = Some(v.to_owned());
        }
        pos = end;
    }
    Ok(path)
}
