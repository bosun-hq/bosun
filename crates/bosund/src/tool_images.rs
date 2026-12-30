//! Extracts, validates, confines, and seals raster images emitted by runtime tool results
//! (Claude Read/screenshots/MCP, Codex imageView/imageGeneration/MCP, ACP image blocks) as
//! encrypted Bosun thread attachments.
//!
//! Wire compatibility target: `apps/bosund/src/adapters/tool-images.ts`.

use std::collections::HashSet;
use std::ffi::CString;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::{AsRawFd, FromRawFd};
use std::path::{Component, Path, PathBuf};

use base64::alphabet::STANDARD as B64_STANDARD_ALPHABET;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use base64::engine::DecodePaddingMode;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use tracing::warn;

use crate::config::user_home;
use crate::crypto::{base32_encode, random_bytes, sha256_parts};
use crate::files::denied_project_component;
use crate::s3_storage::{DaemonBlobBackend, S3StorageError};

// ---------------------------------------------------------------------------
// Constants & Types
// ---------------------------------------------------------------------------

pub const MAX_TOOL_IMAGE_BYTES: usize = 10_000_000;
pub const MAX_TOOL_IMAGE_PIXELS: u64 = 100_000_000;
pub const MAX_TOOL_IMAGE_DIMENSION: u32 = 32_768;
pub const MAX_TOOL_GIF_FRAMES: usize = 600;
pub const MAX_TOOL_GIF_TOTAL_PIXELS: u64 = 400_000_000;
pub const MAX_TOOL_IMAGES_PER_RESULT: usize = 12;

const MAX_WALK_DEPTH: usize = 8;

const LENIENT_B64_ENGINE: GeneralPurpose = GeneralPurpose::new(
    &B64_STANDARD_ALPHABET,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VerifiedRasterImage {
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedImage {
    pub bytes: Vec<u8>,
    pub name: String,
    pub mime: &'static str,
    pub width: u32,
    pub height: u32,
}

// ---------------------------------------------------------------------------
// Raster Image Magic & Safety Detection
// ---------------------------------------------------------------------------

fn matches_at(bytes: &[u8], offset: usize, expected: &[u8]) -> bool {
    bytes
        .get(offset..offset + expected.len())
        .is_some_and(|slice| slice == expected)
}

fn u16_be(bytes: &[u8], off: usize) -> u16 {
    u16::from_be_bytes([bytes[off], bytes[off + 1]])
}

fn u16_le(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

fn u32_be(bytes: &[u8], off: usize) -> u32 {
    u32::from_be_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut i = 2usize;
    while i + 3 < bytes.len() {
        if bytes[i] != 0xff {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i] == 0xff {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0xd8 || marker == 0xd9 || marker == 0x01 || (0xd0..=0xd7).contains(&marker) {
            continue;
        }
        if i + 1 >= bytes.len() {
            break;
        }
        let length = usize::from(u16_be(bytes, i));
        if length < 2 || i + length > bytes.len() {
            break;
        }
        if matches!(
            marker,
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
        ) {
            if i + 6 >= bytes.len() {
                break;
            }
            let height = u32::from(u16_be(bytes, i + 3));
            let width = u32::from(u16_be(bytes, i + 5));
            return if width > 0 && height > 0 {
                Some((width, height))
            } else {
                None
            };
        }
        i += length;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 25 {
        return None;
    }
    if matches_at(bytes, 12, b"VP8 ") {
        if bytes.len() < 30 || bytes[23] != 0x9d || bytes[24] != 0x01 || bytes[25] != 0x2a {
            return None;
        }
        let width = u32::from(u16_le(bytes, 26) & 0x3fff);
        let height = u32::from(u16_le(bytes, 28) & 0x3fff);
        return if width > 0 && height > 0 {
            Some((width, height))
        } else {
            None
        };
    }
    if matches_at(bytes, 12, b"VP8L") {
        if bytes[20] != 0x2f {
            return None;
        }
        let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
        let width = (bits & 0x3fff) + 1;
        let height = ((bits >> 14) & 0x3fff) + 1;
        return if width > 0 && height > 0 {
            Some((width, height))
        } else {
            None
        };
    }
    if matches_at(bytes, 12, b"VP8X") {
        if bytes.len() < 30 {
            return None;
        }
        let width =
            1 + (u32::from(bytes[24]) | (u32::from(bytes[25]) << 8) | (u32::from(bytes[26]) << 16));
        let height =
            1 + (u32::from(bytes[27]) | (u32::from(bytes[28]) << 8) | (u32::from(bytes[29]) << 16));
        return if width > 0 && height > 0 {
            Some((width, height))
        } else {
            None
        };
    }
    None
}

/// Counts GIF image descriptors safely (bounded scan, stops once `limit` is reached).
fn count_gif_frames(bytes: &[u8], limit: usize) -> usize {
    if bytes.len() < 13 {
        return 0;
    }
    let mut pos = 13usize;
    let packed = bytes[10];
    if (packed & 0x80) != 0 {
        pos = pos.saturating_add(3usize * (1usize << ((packed & 0x07) + 1)));
    }
    let mut frames = 0usize;
    while pos < bytes.len() && frames < limit {
        let intro = bytes[pos];
        pos += 1;
        if intro == 0x3b {
            break; // trailer
        }
        if intro == 0x2c {
            if pos + 9 > bytes.len() {
                break;
            }
            let img_packed = bytes[pos + 8];
            pos += 9;
            if (img_packed & 0x80) != 0 {
                pos = pos.saturating_add(3usize * (1usize << ((img_packed & 0x07) + 1)));
            }
            if pos >= bytes.len() {
                break;
            }
            pos += 1; // LZW minimum code size
            while pos < bytes.len() {
                let sub_len = usize::from(bytes[pos]);
                pos += 1;
                if sub_len == 0 {
                    break;
                }
                pos = pos.saturating_add(sub_len);
            }
            frames += 1;
        } else if intro == 0x21 {
            if pos >= bytes.len() {
                break;
            }
            pos += 1; // extension label
            while pos < bytes.len() {
                let sub_len = usize::from(bytes[pos]);
                pos += 1;
                if sub_len == 0 {
                    break;
                }
                pos = pos.saturating_add(sub_len);
            }
        } else {
            break;
        }
    }
    frames.max(1)
}

/// Verifies magic bytes, parses pixel dimensions, and enforces byte, pixel, and GIF frame safety caps.
pub fn detect_raster_image(bytes: &[u8]) -> Option<VerifiedRasterImage> {
    if bytes.len() < 10 || bytes.len() > MAX_TOOL_IMAGE_BYTES {
        return None;
    }

    let (mime, width, height) = if matches_at(
        bytes,
        0,
        &[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ) && matches_at(bytes, 12, b"IHDR")
        && bytes.len() >= 24
    {
        ("image/png", u32_be(bytes, 16), u32_be(bytes, 20))
    } else if matches_at(bytes, 0, &[0xff, 0xd8, 0xff]) {
        let (w, h) = jpeg_dimensions(bytes)?;
        ("image/jpeg", w, h)
    } else if matches_at(bytes, 0, b"GIF87a") || matches_at(bytes, 0, b"GIF89a") {
        (
            "image/gif",
            u32::from(u16_le(bytes, 6)),
            u32::from(u16_le(bytes, 8)),
        )
    } else if matches_at(bytes, 0, b"RIFF") && matches_at(bytes, 8, b"WEBP") {
        let (w, h) = webp_dimensions(bytes)?;
        ("image/webp", w, h)
    } else {
        return None;
    };

    if width == 0 || height == 0 {
        return None;
    }
    if width > MAX_TOOL_IMAGE_DIMENSION || height > MAX_TOOL_IMAGE_DIMENSION {
        return None;
    }
    let pixels = u64::from(width).checked_mul(u64::from(height))?;
    if pixels > MAX_TOOL_IMAGE_PIXELS {
        return None;
    }
    if mime == "image/gif" {
        let frames = count_gif_frames(bytes, MAX_TOOL_GIF_FRAMES + 1);
        if frames > MAX_TOOL_GIF_FRAMES {
            return None;
        }
        let total_pixels = pixels.saturating_mul(frames as u64);
        if total_pixels > MAX_TOOL_GIF_TOTAL_PIXELS {
            return None;
        }
    }

    Some(VerifiedRasterImage {
        mime,
        width,
        height,
    })
}

// ---------------------------------------------------------------------------
// Data URI Scanner, Safe Naming & Base64 Decoding
// ---------------------------------------------------------------------------

fn starts_with_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .as_bytes()
        .get(..needle.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(needle.as_bytes()))
}

fn is_data_uri_subtype_forbidden(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, ';' | '"' | '\'' | '<' | '>' | '(' | ')' | ',')
}

fn is_data_uri_param_forbidden(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, ';' | ',' | '"' | '\'' | '<' | '>' | '(' | ')')
}

fn is_b64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-')
}

/// Scans `text` for any `data:image/...;base64,<payload>` URI (matching `ANY_DATA_IMAGE_URI`),
/// invoking `on_payload` for each match and replacing the URI with `[image]`.
fn scan_data_image_uris(text: &str, mut on_payload: impl FnMut(&str)) -> String {
    // Fast-path check before allocating.
    let mut has_candidate = false;
    for (idx, _) in text.char_indices() {
        if starts_with_ignore_ascii_case(&text[idx..], "data:image/") {
            has_candidate = true;
            break;
        }
    }
    if !has_candidate {
        return text.to_owned();
    }

    let mut out = String::with_capacity(text.len());
    let mut pos = 0usize;
    let bytes = text.as_bytes();

    while pos < text.len() {
        if starts_with_ignore_ascii_case(&text[pos..], "data:image/") {
            if let Some((end_pos, payload)) = match_data_image_uri_at(text, bytes, pos) {
                on_payload(payload);
                out.push_str("[image]");
                pos = end_pos;
                continue;
            }
        }
        let ch = text[pos..].chars().next().unwrap();
        out.push(ch);
        pos += ch.len_utf8();
    }
    out
}

fn match_data_image_uri_at<'a>(
    text: &'a str,
    bytes: &[u8],
    start: usize,
) -> Option<(usize, &'a str)> {
    let mut p = start + "data:image/".len();
    // Subtype: 1+ chars not in `;\s"'<>(),`
    let subtype_start = p;
    while p < text.len() {
        let ch = text[p..].chars().next()?;
        if is_data_uri_subtype_forbidden(ch) {
            break;
        }
        p += ch.len_utf8();
    }
    if p == subtype_start {
        return None;
    }

    // Zero or more `;param` segments, ending with `;base64,<payload>`
    loop {
        if bytes.get(p) != Some(&b';') {
            return None;
        }
        if starts_with_ignore_ascii_case(&text[p..], ";base64,") {
            let payload_start = p + ";base64,".len();
            let mut payload_end = payload_start;
            while payload_end < bytes.len() && is_b64_char(bytes[payload_end]) {
                payload_end += 1;
            }
            if payload_end > payload_start {
                return Some((payload_end, &text[payload_start..payload_end]));
            }
            return None;
        }
        // Consume one `;[^;,\s"'<>()]+` parameter
        p += 1;
        let param_start = p;
        while p < text.len() {
            let ch = text[p..].chars().next()?;
            if is_data_uri_param_forbidden(ch) {
                break;
            }
            p += ch.len_utf8();
        }
        if p == param_start {
            return None;
        }
    }
}

/// Replaces any `data:image/...;base64,...` URI in `text` with `[image]`.
pub fn strip_data_image_uris(text: &str) -> String {
    scan_data_image_uris(text, |_| {})
}

fn decode_base64_image(raw: &str) -> Option<Vec<u8>> {
    let cleaned: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    let max_b64_len = (MAX_TOOL_IMAGE_BYTES * 4).div_ceil(3) + 8;
    if cleaned.is_empty() || cleaned.len() > max_b64_len {
        return None;
    }
    if !cleaned.bytes().all(is_b64_char) {
        return None;
    }
    let standard = cleaned.replace('-', "+").replace('_', "/");
    let decoded = LENIENT_B64_ENGINE.decode(&standard).ok()?;
    if decoded.is_empty() || decoded.len() > MAX_TOOL_IMAGE_BYTES {
        return None;
    }
    Some(decoded)
}

fn mime_ext(mime: &str) -> &'static str {
    match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => "bin",
    }
}

fn ext_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

fn posix_basename(raw: &str) -> &str {
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "";
    }
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
}

/// Produces a safe filename whose extension matches the verified raster MIME type.
pub fn safe_image_name(hint: Option<&str>, mime: &str, index: usize) -> String {
    let ext = mime_ext(mime);
    if let Some(h) = hint {
        let raw_leaf = posix_basename(h);
        let leaf: String = raw_leaf
            .chars()
            .filter(|&c| {
                let code = c as u32;
                code > 0x1f && code != 0x7f && c != '/' && c != '\\'
            })
            .collect::<String>()
            .trim()
            .to_owned();
        if !leaf.is_empty() && leaf != "." && leaf != ".." {
            if let Some(dot) = leaf.rfind('.') {
                let stem = &leaf[..dot];
                let current_ext = &leaf[dot + 1..];
                if !current_ext.is_empty()
                    && current_ext.len() <= 10
                    && current_ext.bytes().all(|b| b.is_ascii_alphanumeric())
                {
                    let lower_ext = current_ext.to_ascii_lowercase();
                    if ext_mime(&lower_ext) == Some(mime) {
                        return leaf;
                    }
                    return if stem.is_empty() {
                        format!("image-{}.{ext}", index + 1)
                    } else {
                        format!("{stem}.{ext}")
                    };
                }
            }
            return format!("{leaf}.{ext}");
        }
    }
    format!("image-{}.{ext}", index + 1)
}

// ---------------------------------------------------------------------------
// JSON Payload Image Extraction & Sanitization
// ---------------------------------------------------------------------------

struct ImageCollector<'a> {
    images: Vec<ExtractedImage>,
    seen: HashSet<[u8; 32]>,
    default_hint: Option<&'a str>,
}

impl<'a> ImageCollector<'a> {
    fn new(default_hint: Option<&'a str>) -> Self {
        Self {
            images: Vec::new(),
            seen: HashSet::new(),
            default_hint,
        }
    }

    fn collect_bytes(&mut self, bytes: Option<Vec<u8>>, hint: Option<&str>) -> bool {
        let Some(bytes) = bytes else {
            return false;
        };
        if self.images.len() >= MAX_TOOL_IMAGES_PER_RESULT {
            return false;
        }
        let Some(verified) = detect_raster_image(&bytes) else {
            return false;
        };
        let digest = sha256_parts(&[&bytes]);
        if !self.seen.insert(digest) {
            return true;
        }
        let name = safe_image_name(hint.or(self.default_hint), verified.mime, self.images.len());
        self.images.push(ExtractedImage {
            bytes,
            name,
            mime: verified.mime,
            width: verified.width,
            height: verified.height,
        });
        true
    }

    fn collect_data_url(&mut self, text: &str, hint: Option<&str>) -> String {
        scan_data_image_uris(text, |payload| {
            let decoded = decode_base64_image(payload);
            self.collect_bytes(decoded, hint);
        })
    }

    fn walk(&mut self, node: &Value, depth: usize) -> Value {
        if depth > MAX_WALK_DEPTH {
            return node.clone();
        }
        match node {
            Value::Null | Value::Bool(_) | Value::Number(_) => node.clone(),
            Value::String(s) => Value::String(self.collect_data_url(s, None)),
            Value::Array(items) => {
                Value::Array(items.iter().map(|entry| self.walk(entry, depth + 1)).collect())
            }
            Value::Object(obj) => self.walk_object(obj, depth),
        }
    }

    fn walk_object(&mut self, obj: &Map<String, Value>, depth: usize) -> Value {
        let type_str = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let hint: Option<String> = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| {
                obj.get("filename")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .or_else(|| {
                obj.get("path")
                    .and_then(Value::as_str)
                    .map(|p| posix_basename(p).to_owned())
            });
        let hint_ref = hint.as_deref();

        // 1. Anthropic content block: { type: "image", source: { type: "base64", media_type, data } }
        if type_str == "image" {
            if let Some(source) = obj.get("source").and_then(Value::as_object) {
                if source.get("type").and_then(Value::as_str) == Some("base64") {
                    if let Some(data) = source.get("data").and_then(Value::as_str) {
                        self.collect_bytes(decode_base64_image(data), hint_ref);
                        return json!({ "type": "text", "text": "[image]" });
                    }
                }
            }
        }

        // 2. MCP / ACP / generic image block:
        // { type: "image" | "output_image" | "inputImage" | "input_image", data | b64_json | imageUrl | image_url | url }
        if matches!(
            type_str,
            "image" | "output_image" | "inputImage" | "input_image"
        ) {
            if let Some(data) = obj.get("data").and_then(Value::as_str) {
                let raw = if starts_with_ignore_ascii_case(data, "data:image/") {
                    match data.find(',') {
                        Some(idx) => &data[idx + 1..],
                        None => data,
                    }
                } else {
                    data
                };
                self.collect_bytes(decode_base64_image(raw), hint_ref);
                return json!({ "type": "text", "text": "[image]" });
            }
            if let Some(b64_json) = obj.get("b64_json").and_then(Value::as_str) {
                self.collect_bytes(decode_base64_image(b64_json), hint_ref);
                return json!({ "type": "text", "text": "[image]" });
            }
            let url = obj
                .get("imageUrl")
                .and_then(Value::as_str)
                .or_else(|| obj.get("image_url").and_then(Value::as_str))
                .or_else(|| obj.get("url").and_then(Value::as_str));
            if let Some(url) = url {
                if starts_with_ignore_ascii_case(url, "data:image/") {
                    let _ = self.collect_data_url(url, hint_ref);
                    return json!({ "type": "text", "text": "[image]" });
                }
            }
        }

        // 3. Generic object keys (`b64_json`, `imageBase64`, `image_base64`) and recursive walk
        let mut out = Map::with_capacity(obj.len());
        for (k, v) in obj {
            if matches!(k.as_str(), "b64_json" | "imageBase64" | "image_base64") {
                if let Some(s) = v.as_str() {
                    self.collect_bytes(decode_base64_image(s), hint_ref);
                    out.insert(k.clone(), Value::String("[image]".to_owned()));
                    continue;
                }
            }
            out.insert(k.clone(), self.walk(v, depth + 1));
        }
        Value::Object(out)
    }
}

/// Extracts validated raster images from Claude / Codex / MCP / ACP JSON payloads,
/// returning `(extracted_images, sanitized_value)` with raw base64 replaced by `[image]`.
pub fn extract_tool_images(value: &Value, name_hint: Option<&str>) -> (Vec<ExtractedImage>, Value) {
    let mut collector = ImageCollector::new(name_hint);
    let sanitized = collector.walk(value, 0);
    (collector.images, sanitized)
}

// ---------------------------------------------------------------------------
// Confined Local File Readers (O_NOFOLLOW Descriptor Descent + Bounded Reads)
// ---------------------------------------------------------------------------

fn denied_image_component(component: &str) -> bool {
    if denied_project_component(component) {
        return true;
    }
    let lower = component.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".ssh" | ".aws" | ".gnupg" | ".kube" | ".docker"
    )
}

pub(crate) fn read_bounded_regular_file(mut file: File, max_bytes: usize) -> Option<Vec<u8>> {
    let meta = file.metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let declared = meta.len();
    if declared == 0 || declared > max_bytes as u64 {
        return None;
    }
    let cap = (declared as usize).min(max_bytes);
    let mut buf = Vec::with_capacity(cap);
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let remaining = max_bytes + 1 - buf.len();
        let to_read = chunk.len().min(remaining);
        let n = file.read(&mut chunk[..to_read]).ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > max_bytes {
            return None;
        }
    }
    if buf.is_empty() {
        return None;
    }
    Some(buf)
}

/// Descends component-by-component below `base_real` using `openat(..., O_NOFOLLOW | O_CLOEXEC)`
/// to eliminate symlink TOCTOU escapes.
pub(crate) fn open_confined_regular_file(base_real: &Path, components: &[&str]) -> Option<File> {
    if components.is_empty() {
        return None;
    }
    let base_c = CString::new(base_real.as_os_str().as_bytes()).ok()?;
    let root_fd = unsafe {
        libc::open(
            base_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return None;
    }
    let mut cur_dir = unsafe { File::from_raw_fd(root_fd) };

    for &dir_seg in &components[..components.len() - 1] {
        let seg_c = CString::new(dir_seg).ok()?;
        let next_fd = unsafe {
            libc::openat(
                cur_dir.as_raw_fd(),
                seg_c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if next_fd < 0 {
            return None;
        }
        cur_dir = unsafe { File::from_raw_fd(next_fd) };
    }

    let leaf_c = CString::new(*components.last().unwrap()).ok()?;
    let leaf_fd = unsafe {
        libc::openat(
            cur_dir.as_raw_fd(),
            leaf_c.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if leaf_fd < 0 {
        return None;
    }
    Some(unsafe { File::from_raw_fd(leaf_fd) })
}

fn read_confined_image_under(
    base_dir: &Path,
    candidate_path: &Path,
    lexical_path: Option<&Path>,
    check_denied: bool,
) -> Option<ExtractedImage> {
    let base_real = fs::canonicalize(base_dir).ok()?;
    if !base_real.is_dir() {
        return None;
    }

    if check_denied {
        if let Some(lex) = lexical_path {
            for comp in lex.components() {
                if let Component::Normal(name) = comp {
                    if name.to_str().is_none_or(denied_image_component) {
                        return None;
                    }
                }
            }
        }
    }

    let target_real = fs::canonicalize(candidate_path).ok()?;
    if target_real == base_real || !target_real.starts_with(&base_real) {
        return None;
    }
    let rel = target_real.strip_prefix(&base_real).ok()?;

    let mut parts: Vec<&str> = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_str()?;
                if s.is_empty() || s.contains('\0') || (check_denied && denied_image_component(s)) {
                    return None;
                }
                parts.push(s);
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }

    let file = open_confined_regular_file(&base_real, &parts)?;
    let bytes = read_bounded_regular_file(file, MAX_TOOL_IMAGE_BYTES)?;
    let verified = detect_raster_image(&bytes)?;
    let leaf = parts.last().copied();
    Some(ExtractedImage {
        bytes,
        name: safe_image_name(leaf, verified.mime, 0),
        mime: verified.mime,
        width: verified.width,
        height: verified.height,
    })
}

/// Safely reads a raster image strictly inside `project_root`:
/// - Canonicalizes root and target and blocks `../` traversal and symlink escapes.
/// - Rejects denied components (`.git`, `.env*`, `.ssh`, `.aws`, `.netrc`, private keys, etc.).
/// - Uses `O_NOFOLLOW` descriptor descent and reads bounded `<= MAX_TOOL_IMAGE_BYTES`.
/// - Validates magic bytes, dimensions, and GIF frame caps via `detect_raster_image`.
pub fn read_confined_project_image(project_root: &Path, raw_path: &str) -> Option<ExtractedImage> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return None;
    }
    let raw = Path::new(raw_path);
    let root_real = fs::canonicalize(project_root).ok()?;
    let candidate = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        root_real.join(raw)
    };
    let lexical = if raw.is_absolute() {
        raw.strip_prefix(project_root)
            .ok()
            .or_else(|| raw.strip_prefix(&root_real).ok())
            .unwrap_or(raw)
    } else {
        raw
    };
    read_confined_image_under(&root_real, &candidate, Some(lexical), true)
}

/// Reads `components` below `root`, none of which may be a link.
pub(crate) fn read_image_at(root: &Path, components: &[&str]) -> Option<ExtractedImage> {
    let root = fs::canonicalize(root).ok()?;
    let bytes = read_bounded_regular_file(open_confined_regular_file(&root, components)?, MAX_TOOL_IMAGE_BYTES)?;
    let VerifiedRasterImage { mime, width, height } = detect_raster_image(&bytes)?;
    Some(ExtractedImage { bytes, name: safe_image_name(components.last().copied(), mime, 0), mime, width, height })
}

fn codex_generated_images_dir() -> PathBuf {
    let codex_home = std::env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home().join(".codex"));
    codex_home.join("generated_images")
}

fn read_codex_generated_image_in(allowed_dir: &Path, saved_path: &str) -> Option<ExtractedImage> {
    if saved_path.is_empty() || saved_path.contains('\0') {
        return None;
    }
    let expanded = if let Some(rest) = saved_path.strip_prefix("~/") {
        user_home().join(rest)
    } else {
        PathBuf::from(saved_path)
    };
    if !expanded.is_absolute() {
        return None;
    }
    read_confined_image_under(allowed_dir, &expanded, None, true)
}

/// Reads a Codex-saved generated image ONLY if its canonical path is strictly inside
/// `~/.codex/generated_images/` (or `$CODEX_HOME/generated_images/`), is a regular file
/// bounded `<= MAX_TOOL_IMAGE_BYTES`, and passes `detect_raster_image`.
pub fn read_codex_generated_image_file(saved_path: &str) -> Option<ExtractedImage> {
    let allowed_dir = codex_generated_images_dir();
    read_codex_generated_image_in(&allowed_dir, saved_path)
}

/// Reads a materialized user attachment image file bounded `<= MAX_TOOL_IMAGE_BYTES`,
/// validates via `detect_raster_image`, and returns `(standard_base64, mime, width, height)`
/// for Claude Anthropic and ACP image content blocks.
pub fn encode_image_file_base64(path: &Path) -> Option<(String, &'static str, u32, u32)> {
    let file = File::open(path).ok()?;
    let bytes = read_bounded_regular_file(file, MAX_TOOL_IMAGE_BYTES)?;
    let verified = detect_raster_image(&bytes)?;
    let b64 = STANDARD.encode(&bytes);
    Some((b64, verified.mime, verified.width, verified.height))
}

// ---------------------------------------------------------------------------
// Seal Tool Images via DaemonBlobBackend
// ---------------------------------------------------------------------------

fn new_attachment_id() -> String {
    let bytes = random_bytes::<17>();
    format!("att_{}", &base32_encode(&bytes)[..26])
}

pub enum ToolImageDestination<'a> {
    Local,
    Relay { managed_thread: Option<&'a str> },
}

/// Encrypts and stores extracted images through `DaemonBlobBackend`, returning canonical JSON
/// attachment metadata `{ id: "att_...", name, mime, size, blob, fileKey, storageId?, width, height }`.
/// Individual upload errors are skipped cleanly without failing the run.
pub async fn seal_tool_images(
    images: &[ExtractedImage],
    backend: &DaemonBlobBackend,
    destination: ToolImageDestination<'_>,
) -> Vec<Value> {
    seal_tool_images_with_outcome(images, backend, destination).await.0
}

fn is_access_denied(err: &S3StorageError) -> bool {
    matches!(err, S3StorageError::AccessDenied(_) | S3StorageError::ServerError { status: 401 | 403, .. })
}

/// Preserve successful attachments while reporting access failures once per batch.
/// Never include provider diagnostics, object identifiers or credentials in the outcome.
pub(crate) async fn seal_tool_images_with_outcome(
    images: &[ExtractedImage],
    backend: &DaemonBlobBackend,
    destination: ToolImageDestination<'_>,
) -> (Vec<Value>, bool) {
    let mut access_denied = false;
    let mut sealed = Vec::with_capacity(images.len());
    for img in images {
        let stored = match destination {
            ToolImageDestination::Local => backend
                .store_local_attachment_blob(&img.bytes)
                .map(|reference| (reference, None)),
            ToolImageDestination::Relay { managed_thread } => {
                backend.store_synced_tool_image(managed_thread, &img.bytes).await
            }
        };
        match stored {
            Ok((reference, refused)) => {
                // The account's storage takes it later. Only the person can give the key of an own one its rights.
                access_denied |= reference.storage_id.is_some() && refused.as_ref().is_some_and(is_access_denied);
                let mut map = Map::new();
                map.insert("id".to_owned(), Value::String(new_attachment_id()));
                map.insert("name".to_owned(), Value::String(img.name.clone()));
                map.insert("mime".to_owned(), Value::String(img.mime.to_owned()));
                map.insert("size".to_owned(), Value::from(img.bytes.len() as u64));
                map.insert("blob".to_owned(), Value::String(reference.blob));
                map.insert("fileKey".to_owned(), Value::String(reference.file_key));
                if let Some(sid) = reference.storage_id {
                    map.insert("storageId".to_owned(), Value::String(sid));
                }
                if refused.is_some() {
                    map.insert("writerLocal".to_owned(), Value::Bool(true));
                }
                map.insert("width".to_owned(), Value::from(img.width));
                map.insert("height".to_owned(), Value::from(img.height));
                sealed.push(Value::Object(map));
            }
            Err(err) => {
                access_denied |= is_access_denied(&err);
                warn!(code = err.code(), "failed to store a tool image attachment");
            }
        }
    }
    (sealed, access_denied)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local_relay::LocalEncryptedBlobStore;
    use crate::s3_storage::{DaemonUserS3Storage, S3Provider, UserS3StorageConfig};
    use crate::thread_ops::AttachmentMeta;
    use chrono::Utc;
    use std::os::unix::fs::symlink;
    use std::sync::Arc;

    // Valid 1x1 red PNG
    const PNG_1X1_B64: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    // Valid 2x1 PNG (distinct digest)
    const PNG_2X1_B64: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    fn png_1x1() -> Vec<u8> {
        STANDARD.decode(PNG_1X1_B64).unwrap()
    }

    fn png_2x1() -> Vec<u8> {
        STANDARD.decode(PNG_2X1_B64).unwrap()
    }

    fn minimal_jpeg(width: u16, height: u16) -> Vec<u8> {
        let mut b = vec![
            0xff, 0xd8, // SOI
            0xff, 0xe0, 0x00, 0x10, // APP0 len=16
            b'J', b'F', b'I', b'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
            0xff, 0xc0, 0x00, 0x0b, // SOF0 len=11
            0x08, // precision
        ];
        b.extend_from_slice(&height.to_be_bytes());
        b.extend_from_slice(&width.to_be_bytes());
        b.extend_from_slice(&[0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]); // 1 component + EOI
        b
    }

    fn minimal_gif(width: u16, height: u16, frames: usize) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"GIF89a");
        b.extend_from_slice(&width.to_le_bytes());
        b.extend_from_slice(&height.to_le_bytes());
        b.extend_from_slice(&[0x00, 0x00, 0x00]); // no GCT
        for _ in 0..frames {
            b.push(0x2c); // image descriptor
            b.extend_from_slice(&[0, 0, 0, 0, 1, 0, 1, 0, 0]);
            b.push(0x02); // LZW min code size
            b.push(0x00); // block terminator
        }
        b.push(0x3b); // trailer
        b
    }

    fn minimal_vp8l_webp(width: u32, height: u32) -> Vec<u8> {
        let mut b = vec![0u8; 25];
        b[..20].copy_from_slice(&[
            b'R', b'I', b'F', b'F', 17, 0, 0, 0, b'W', b'E', b'B', b'P', b'V', b'P', b'8', b'L',
            5, 0, 0, 0,
        ]);
        b[20] = 0x2f;
        let bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
        b[21..25].copy_from_slice(&bits.to_le_bytes());
        b
    }

    #[test]
    fn detect_raster_image_validates_png_jpeg_gif_webp_and_rejects_bombs_and_svg() {
        assert_eq!(
            detect_raster_image(&png_1x1()),
            Some(VerifiedRasterImage {
                mime: "image/png",
                width: 1,
                height: 1
            })
        );
        assert_eq!(
            detect_raster_image(&minimal_jpeg(64, 48)),
            Some(VerifiedRasterImage {
                mime: "image/jpeg",
                width: 64,
                height: 48
            })
        );
        assert_eq!(
            detect_raster_image(&minimal_gif(16, 12, 2)),
            Some(VerifiedRasterImage {
                mime: "image/gif",
                width: 16,
                height: 12
            })
        );
        assert_eq!(
            detect_raster_image(&minimal_vp8l_webp(24, 10)),
            Some(VerifiedRasterImage {
                mime: "image/webp",
                width: 24,
                height: 10
            })
        );

        // Reject SVG, HTML, truncated, oversized pixel bomb, >600-frame GIF bomb
        assert_eq!(detect_raster_image(b"<svg><script>alert(1)</script></svg>"), None);
        assert_eq!(detect_raster_image(b"<html>not an image</html>"), None);
        assert_eq!(detect_raster_image(&png_1x1()[..12]), None);

        let mut pixel_bomb = png_1x1();
        pixel_bomb[16..20].copy_from_slice(&20_000u32.to_be_bytes());
        pixel_bomb[20..24].copy_from_slice(&10_000u32.to_be_bytes());
        assert_eq!(detect_raster_image(&pixel_bomb), None);

        assert_eq!(detect_raster_image(&minimal_gif(1, 1, 650)), None);

        // Safe image name normalization
        assert_eq!(safe_image_name(Some("photo.png"), "image/jpeg", 0), "photo.jpg");
        assert_eq!(safe_image_name(Some("dump.bin"), "image/png", 0), "dump.png");
        assert_eq!(safe_image_name(Some("photo.JPEG"), "image/jpeg", 0), "photo.JPEG");
        assert_eq!(safe_image_name(Some("capture"), "image/webp", 0), "capture.webp");

        // WebP VP8 (lossy) and VP8X (extended) detection
        let mut vp8 = vec![0u8; 30];
        vp8[..16].copy_from_slice(b"RIFF\x16\x00\x00\x00WEBPVP8 ");
        vp8[23..26].copy_from_slice(&[0x9d, 0x01, 0x2a]);
        vp8[26..28].copy_from_slice(&320u16.to_le_bytes());
        vp8[28..30].copy_from_slice(&240u16.to_le_bytes());
        assert_eq!(
            detect_raster_image(&vp8),
            Some(VerifiedRasterImage {
                mime: "image/webp",
                width: 320,
                height: 240
            })
        );

        let mut vp8x = vec![0u8; 30];
        vp8x[..16].copy_from_slice(b"RIFF\x16\x00\x00\x00WEBPVP8X");
        vp8x[24..27].copy_from_slice(&[99, 0, 0]); // width = 100
        vp8x[27..30].copy_from_slice(&[49, 0, 0]); // height = 50
        assert_eq!(
            detect_raster_image(&vp8x),
            Some(VerifiedRasterImage {
                mime: "image/webp",
                width: 100,
                height: 50
            })
        );
    }

    #[test]
    fn extract_tool_images_handles_anthropic_mcp_b64_json_data_uris_and_dedup() {
        let payload = json!([
            {
                "type": "text",
                "text": format!("Inline shot: data:image/png;base64,{PNG_2X1_B64} and data:image/svg+xml;charset=utf-8;base64,PHN2Zy8+")
            },
            {
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/png",
                    "data": PNG_1X1_B64
                }
            },
            {
                "type": "image",
                "name": "mcp_dup.png",
                "data": PNG_1X1_B64
            },
            {
                "type": "output_image",
                "name": "gen.png",
                "b64_json": PNG_2X1_B64
            },
            {
                "wrapper": {
                    "imageBase64": PNG_1X1_B64
                }
            }
        ]);

        let (images, sanitized) = extract_tool_images(&payload, Some("capture.png"));
        // Deduplicated to the 2 distinct PNGs (PNG_2X1 and PNG_1X1)
        assert_eq!(images.len(), 2);
        assert_eq!(images[0].mime, "image/png");
        assert_eq!((images[0].width, images[0].height), (2, 1));
        assert_eq!((images[1].width, images[1].height), (1, 1));

        let serialized = serde_json::to_string(&sanitized).unwrap();
        assert!(!serialized.contains(PNG_1X1_B64));
        assert!(!serialized.contains(PNG_2X1_B64));
        assert!(!serialized.contains("PHN2Zy8+"));
        assert_eq!(sanitized[0]["text"], "Inline shot: [image] and [image]");
        assert_eq!(sanitized[1], json!({ "type": "text", "text": "[image]" }));
        assert_eq!(sanitized[2], json!({ "type": "text", "text": "[image]" }));
        assert_eq!(sanitized[3], json!({ "type": "text", "text": "[image]" }));
        assert_eq!(sanitized[4]["wrapper"]["imageBase64"], "[image]");

        assert_eq!(
            strip_data_image_uris("a DATA:IMAGE/heic;base64,AAAAIGZ0eXBoZWlj b"),
            "a [image] b"
        );
    }

    #[test]
    fn read_confined_project_image_and_codex_generated_and_encode_base64() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let codex_gen = tempfile::tempdir().unwrap();

        fs::create_dir_all(root.path().join("assets")).unwrap();
        fs::create_dir_all(root.path().join(".git")).unwrap();
        fs::create_dir_all(root.path().join(".ssh")).unwrap();
        fs::create_dir_all(root.path().join(".aws")).unwrap();

        let chart_path = root.path().join("assets/chart.png");
        fs::write(&chart_path, png_1x1()).unwrap();
        fs::write(root.path().join(".env.png"), png_1x1()).unwrap();
        fs::write(root.path().join(".git/leak.png"), png_1x1()).unwrap();
        fs::write(root.path().join(".ssh/leak.png"), png_1x1()).unwrap();
        fs::write(root.path().join(".aws/leak.png"), png_1x1()).unwrap();

        let outside_img = outside.path().join("secret.png");
        fs::write(&outside_img, png_1x1()).unwrap();
        symlink(&outside_img, root.path().join("assets/escape.png")).unwrap();

        // Valid in-project image succeeds
        let ok = read_confined_project_image(root.path(), "assets/chart.png").unwrap();
        assert_eq!(ok.name, "chart.png");
        assert_eq!(ok.mime, "image/png");
        assert_eq!((ok.width, ok.height), (1, 1));

        // Reject traversal, outside absolute path, symlink escape, and denied components
        assert!(read_confined_project_image(root.path(), "../secret.png").is_none());
        assert!(read_confined_project_image(root.path(), outside_img.to_str().unwrap()).is_none());
        assert!(read_confined_project_image(root.path(), "assets/escape.png").is_none());
        assert!(read_confined_project_image(root.path(), ".env.png").is_none());
        assert!(read_confined_project_image(root.path(), ".git/leak.png").is_none());
        assert!(read_confined_project_image(root.path(), ".ssh/leak.png").is_none());
        assert!(read_confined_project_image(root.path(), ".aws/leak.png").is_none());

        // Codex generated image confinement
        let gen_file = codex_gen.path().join("gen_01.png");
        fs::write(&gen_file, png_2x1()).unwrap();
        symlink(&outside_img, codex_gen.path().join("escape_gen.png")).unwrap();

        let ok_gen =
            read_codex_generated_image_in(codex_gen.path(), gen_file.to_str().unwrap()).unwrap();
        assert_eq!((ok_gen.width, ok_gen.height), (2, 1));
        assert!(
            read_codex_generated_image_in(codex_gen.path(), outside_img.to_str().unwrap())
                .is_none()
        );
        assert!(read_codex_generated_image_in(
            codex_gen.path(),
            codex_gen.path().join("escape_gen.png").to_str().unwrap()
        )
        .is_none());

        // encode_image_file_base64 returns exact standard base64 + verified metadata
        let (b64, mime, w, h) = encode_image_file_base64(&chart_path).unwrap();
        assert_eq!(b64, PNG_1X1_B64);
        assert_eq!(mime, "image/png");
        assert_eq!((w, h), (1, 1));
    }

    #[tokio::test]
    async fn seal_tool_images_emits_attachment_meta_with_blob_file_key_dimensions_and_storage_id() {
        let dir = tempfile::tempdir().unwrap();
        let now_fn = Arc::new(|| Utc::now().timestamp_millis());
        let local_blobs = Arc::new(LocalEncryptedBlobStore::new(dir.path(), now_fn).unwrap());
        let user_s3 = Arc::new(DaemonUserS3Storage::new(
            dir.path().to_path_buf(),
            "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        ));
        let backend = DaemonBlobBackend::new(user_s3.clone(), local_blobs.clone(), None);

        let img = ExtractedImage {
            bytes: png_1x1(),
            name: "plot.png".to_owned(),
            mime: "image/png",
            width: 1,
            height: 1,
        };
        let sealed = seal_tool_images(&[img.clone()], &backend, ToolImageDestination::Local).await;
        assert_eq!(sealed.len(), 1);
        let item = &sealed[0];
        assert!(item["id"].as_str().unwrap().starts_with("att_"));
        assert_eq!(item["name"], "plot.png");
        assert_eq!(item["mime"], "image/png");
        assert_eq!(item["size"], img.bytes.len() as u64);
        assert_eq!(item["width"], 1);
        assert_eq!(item["height"], 1);
        assert!(item.get("storageId").is_none());

        // Deserializes cleanly into thread_ops::AttachmentMeta
        let meta: AttachmentMeta = serde_json::from_value(item.clone()).unwrap();
        assert!(local_blobs.has(&meta.blob));

        // Now enable User S3 against a loopback mock server and confirm storageId is populated
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            if let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = s.read(&mut buf).await;
                let _ = s
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });

        let stg_id = "stg_bbbbbbbbbbbbbbbbbbbbbbbbbb";
        user_s3
            .set_config(Some(UserS3StorageConfig {
                v: 1,
                storage_id: stg_id.to_owned(),
                enabled: true,
                provider: S3Provider::Minio,
                endpoint: format!("http://127.0.0.1:{port}"),
                region: "us-east-1".to_owned(),
                bucket: "bosun-blobs".to_owned(),
                prefix: "bosun/".to_owned(),
                access_key_id: "AKIA_TEST".to_owned(),
                secret_access_key: "SECRET_TEST".to_owned(),
                force_path_style: true,
                allow_insecure_local: true,
                updated_at: 1_760_000_000_000,
                key_rotated_at: None,
            }))
            .unwrap();

        // The same daemon can keep Local Mode images local while a remote account's S3 is active.
        let local = seal_tool_images(&[img.clone()], &backend, ToolImageDestination::Local).await;
        assert!(local[0].get("storageId").is_none());
        let local_meta: AttachmentMeta = serde_json::from_value(local[0].clone()).unwrap();
        assert!(local_blobs.has(&local_meta.blob));

        let sealed_s3 = seal_tool_images(
            &[img],
            &backend,
            ToolImageDestination::Relay { managed_thread: None },
        ).await;
        assert_eq!(sealed_s3.len(), 1);
        assert_eq!(sealed_s3[0]["storageId"], stg_id);
        assert_eq!(sealed_s3[0]["width"], 1);
        assert_eq!(sealed_s3[0]["height"], 1);
        let meta_s3: AttachmentMeta = serde_json::from_value(sealed_s3[0].clone()).unwrap();
        assert_eq!(meta_s3.storage_id.as_deref(), Some(stg_id));

        srv.abort();
    }
}
