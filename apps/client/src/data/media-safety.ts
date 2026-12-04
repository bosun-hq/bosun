// Content-first file inspection, decode safety limits, and project-path normalization for P2.6-C.
// Never trusts file extensions alone, never executes SVG/HTML, never escapes §5.6 project boundaries,
// and never exposes absolute host paths or usernames.

export const MAX_IMAGE_PIXELS = 100_000_000; // 100 megapixels
export const MAX_IMAGE_DIMENSION = 32_768;
export const MAX_GIF_FRAMES = 600;
export const MAX_GIF_TOTAL_PIXELS = 400_000_000;
export const MAX_FS_BLOB_BYTES = 32 * 1024 * 1024; // 32 MiB (§5.6 protocol limit)
export const MAX_AUTO_LOAD_IMAGES_PER_MESSAGE = 12;

export type RasterMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export type MagicFileInfo =
  | { kind: "raster"; mime: RasterMime; width: number; height: number; frames?: number }
  | { kind: "pdf"; mime: "application/pdf" }
  | { kind: "heic"; mime: "image/heic" }
  | { kind: "svg"; mime: "image/svg+xml" }
  | { kind: "html"; mime: "text/html" }
  | { kind: "audio" | "video"; mime: string; format: string }
  | { kind: "text"; mime: "text/plain" }
  | { kind: "binary"; mime: "application/octet-stream" };

export type RasterValidation =
  | { ok: true; mime: RasterMime; width: number; height: number; frames?: number }
  | {
    ok: false;
    code: "mismatch" | "too_many_pixels" | "too_many_frames" | "unsupported_format" | "corrupted";
    message: string;
    detectedKind?: MagicFileInfo["kind"];
  };

export type ProjectImageResolution =
  | { kind: "remote" }
  | { kind: "project"; relativePath: string; name: string }
  | {
    kind: "denied";
    reason: "outside_project" | "protected" | "scratch" | "unsupported_scheme" | "invalid_path";
    message: string;
  };

const PRIVATE_KEY_EXTENSION = /\.(?:key|pem|p12|pfx|ppk|jks)$/i;
const SSH_PRIVATE_KEY = /^id_(?:rsa|dsa|ecdsa(?:_sk)?|ed25519(?:_sk)?)$/i;

/** Mirrors `apps/bosund/src/files/path-policy.ts` denylist on the client before sending any request. */
export function isDeniedProjectComponent(component: string): boolean {
  const name = component.toLowerCase();
  return name === ".git" || name.startsWith(".env") || name === ".netrc" ||
    PRIVATE_KEY_EXTENSION.test(name) || SSH_PRIVATE_KEY.test(name);
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "svg"]);
const RASTER_EXTENSIONS: Record<string, RasterMime> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function extensionOf(name: string | undefined): string {
  if (!name) return "";
  let cleaned = name.trim();
  const hashIdx = cleaned.indexOf("#");
  if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
  const queryIdx = cleaned.indexOf("?");
  if (queryIdx >= 0) cleaned = cleaned.slice(0, queryIdx);
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(cleaned);
  return m?.[1]?.toLowerCase() ?? "";
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(path));
}

function matchesAt(bytes: Uint8Array, offset: number, sig: readonly number[]): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, sig: string): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig.charCodeAt(i)) return false;
  }
  return true;
}

function u16be(b: Uint8Array, off: number): number { return ((b[off]! << 8) | b[off + 1]!) >>> 0; }
function u16le(b: Uint8Array, off: number): number { return (b[off]! | (b[off + 1]! << 8)) >>> 0; }
function u32be(b: Uint8Array, off: number): number {
  return (((b[off]! << 24) >>> 0) | (b[off + 1]! << 16) | (b[off + 2]! << 8) | b[off + 3]!) >>> 0;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue; }
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;
    const marker = bytes[i++]!;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= bytes.length) break;
    const length = u16be(bytes, i);
    if (length < 2 || i + length > bytes.length) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (i + 6 >= bytes.length) break;
      const height = u16be(bytes, i + 3);
      const width = u16be(bytes, i + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    i += length;
  }
  return undefined;
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 25) return undefined;
  if (asciiAt(bytes, 12, "VP8 ")) {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = u16le(bytes, 26) & 0x3fff;
    const height = u16le(bytes, 28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (asciiAt(bytes, 12, "VP8L")) {
    if (bytes[20] !== 0x2f) return undefined;
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (asciiAt(bytes, 12, "VP8X")) {
    if (bytes.length < 30) return undefined;
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return undefined;
}

/** Counts GIF image descriptors safely (bounded scan, stops once cap+1 is reached). */
function countGifFrames(bytes: Uint8Array, limit = MAX_GIF_FRAMES + 1): number {
  if (bytes.length < 13) return 0;
  let pos = 13;
  const packed = bytes[10]!;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }
  let frames = 0;
  while (pos < bytes.length && frames < limit) {
    const intro = bytes[pos++]!;
    if (intro === 0x3b) break; // trailer
    if (intro === 0x2c) {
      // Image descriptor (9 bytes) + optional LCT + LZW min code size + sub-blocks
      if (pos + 9 > bytes.length) break;
      const imgPacked = bytes[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (pos >= bytes.length) break;
      pos += 1; // LZW minimum code size
      while (pos < bytes.length) {
        const subLen = bytes[pos++]!;
        if (subLen === 0) break;
        pos += subLen;
      }
      frames++;
    } else if (intro === 0x21) {
      // Extension block
      if (pos >= bytes.length) break;
      pos += 1; // label
      while (pos < bytes.length) {
        const subLen = bytes[pos++]!;
        if (subLen === 0) break;
        pos += subLen;
      }
    } else {
      break;
    }
  }
  return Math.max(1, frames);
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function sniffUtf8Head(bytes: Uint8Array): string | undefined {
  const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return undefined;
  }
  try {
    // Trim potential cut multi-byte UTF-8 sequence at end of 4096 slice.
    let end = sample.length;
    if (bytes.length > sample.length) {
      while (end > 0 && (sample[end - 1]! & 0xc0) === 0x80) end--;
      if (end > 0 && (sample[end - 1]! & 0x80) !== 0) end--;
    }
    return utf8Fatal.decode(sample.subarray(0, end));
  } catch {
    return undefined;
  }
}

/** Identifies file format strictly from magic bytes / content inspection (never trusting extension). */
export function detectMagicFile(bytes: Uint8Array): MagicFileInfo {
  // PNG
  if (matchesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) && asciiAt(bytes, 12, "IHDR") && bytes.length >= 24) {
    return { kind: "raster", mime: "image/png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  // JPEG
  if (matchesAt(bytes, 0, [0xff, 0xd8, 0xff])) {
    const dim = jpegDimensions(bytes);
    if (dim) return { kind: "raster", mime: "image/jpeg", width: dim.width, height: dim.height };
  }
  // GIF
  if ((asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) && bytes.length >= 10) {
    return { kind: "raster", mime: "image/gif", width: u16le(bytes, 6), height: u16le(bytes, 8), frames: countGifFrames(bytes) };
  }
  // WebP
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) {
    const dim = webpDimensions(bytes);
    if (dim) return { kind: "raster", mime: "image/webp", width: dim.width, height: dim.height };
  }
  // PDF
  if (asciiAt(bytes, 0, "%PDF-")) {
    return { kind: "pdf", mime: "application/pdf" };
  }
  // ISO BMFF (HEIC/HEIF vs MP4/MOV/M4A)
  if (bytes.length >= 12 && asciiAt(bytes, 4, "ftyp")) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!).toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1", "heim", "heis"].includes(brand)) {
      return { kind: "heic", mime: "image/heic" };
    }
    if (brand === "m4a " || brand === "m4b ") {
      return { kind: "audio", mime: "audio/mp4", format: "M4A" };
    }
    if (brand === "qt  ") {
      return { kind: "video", mime: "video/quicktime", format: "MOV" };
    }
    return { kind: "video", mime: "video/mp4", format: "MP4" };
  }
  // WebM / Matroska
  if (matchesAt(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    return { kind: "video", mime: "video/webm", format: "WebM" };
  }
  // Audio formats: WAV, OGG, FLAC, MP3
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE")) {
    return { kind: "audio", mime: "audio/wav", format: "WAV" };
  }
  if (asciiAt(bytes, 0, "OggS")) {
    return { kind: "audio", mime: "audio/ogg", format: "OGG" };
  }
  if (asciiAt(bytes, 0, "fLaC")) {
    return { kind: "audio", mime: "audio/flac", format: "FLAC" };
  }
  if (asciiAt(bytes, 0, "ID3") || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)) {
    return { kind: "audio", mime: "audio/mpeg", format: "MP3" };
  }

  // UTF-8 text: detect SVG and HTML explicitly (never execute as active documents!)
  const head = sniffUtf8Head(bytes);
  if (head !== undefined) {
    const trimmed = head.replace(/^\uFEFF/, "").trimStart();
    if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(trimmed)) {
      return { kind: "svg", mime: "image/svg+xml" };
    }
    if (/^(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>])/i.test(trimmed)) {
      return { kind: "html", mime: "text/html" };
    }
    return { kind: "text", mime: "text/plain" };
  }
  return { kind: "binary", mime: "application/octet-stream" };
}

/**
 * Validates bytes BEFORE native image decoding:
 * 1. Verifies real magic bytes (never trusts file extension!).
 * 2. Flags explicit mismatches (e.g., `.png` containing HTML/text/binary).
 * 3. Refuses SVG/HTML/HEIC from raster decoding with explicit Chinese reasons.
 * 4. Enforces 100 MP pixel cap, 32768 max edge, and GIF animation frame/memory cap.
 */
export function validateRasterBytes(bytes: Uint8Array, nameHint?: string, expectedMime?: string): RasterValidation {
  if (bytes.length === 0) {
    return { ok: false, code: "corrupted", message: "文件内容为空，无法解码" };
  }
  const magic = detectMagicFile(bytes);
  const ext = extensionOf(nameHint);
  const expectedFromExt = RASTER_EXTENSIONS[ext];

  if (magic.kind === "heic") {
    return { ok: false, code: "unsupported_format", detectedKind: "heic", message: "HEIC 格式暂不支持直接预览，可保存后查看" };
  }
  if (magic.kind === "svg") {
    return { ok: false, code: "unsupported_format", detectedKind: "svg", message: "SVG 不会直接渲染执行，可查看源码或保存" };
  }
  if (magic.kind === "html") {
    if (expectedFromExt || (expectedMime && expectedMime.startsWith("image/"))) {
      return { ok: false, code: "mismatch", detectedKind: "html", message: "文件扩展名与实际内容不符（实际为 HTML），已拒绝解码" };
    }
    return { ok: false, code: "unsupported_format", detectedKind: "html", message: "HTML 不会直接渲染执行，可查看源码或保存" };
  }
  if (magic.kind !== "raster") {
    if (expectedFromExt || (expectedMime && /^image\/(?:png|jpeg|gif|webp)$/i.test(expectedMime))) {
      return { ok: false, code: "mismatch", detectedKind: magic.kind, message: "文件扩展名与实际内容不符，已拒绝解码" };
    }
    return { ok: false, code: "unsupported_format", detectedKind: magic.kind, message: "格式不支持直接图片预览" };
  }

  // Extension claims one raster format (e.g. .png) while magic bytes are a completely different format?
  // Note: allow .jpg/.jpeg mismatch with image/jpeg, and allow cross-raster only if declared MIME matches magic;
  // reject non-matching declared raster extension vs magic header for security clarity when explicitly mismatched.
  if (expectedFromExt && expectedFromExt !== magic.mime) {
    return {
      ok: false,
      code: "mismatch",
      detectedKind: "raster",
      message: `文件扩展名（.${ext}）与实际内容（${magic.mime}）不符，已拒绝解码`,
    };
  }

  const { width, height, frames } = magic;
  if (width <= 0 || height <= 0) {
    return { ok: false, code: "corrupted", message: "图片尺寸头无效，已拒绝解码" };
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
    return {
      ok: false,
      code: "too_many_pixels",
      message: `图片像素过大（${width}×${height}，上限 1 亿像素），已拒绝解码`,
    };
  }
  if (frames !== undefined && (frames > MAX_GIF_FRAMES || width * height * frames > MAX_GIF_TOTAL_PIXELS)) {
    return {
      ok: false,
      code: "too_many_frames",
      message: "动图帧数或解码内存占用过大，已拒绝解码",
    };
  }
  return { ok: true, mime: magic.mime, width, height, ...(frames !== undefined && { frames }) };
}

/** Normalize a POSIX-like path, returning undefined if traversal attempts to escape above root. */
function normalizeRelativeSegments(raw: string): string[] | undefined {
  const parts: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    if (/[\u0000-\u001f\u007f\\]/.test(segment) || /[\uD800-\uDFFF]/u.test(segment)) return undefined;
    parts.push(segment);
  }
  return parts;
}

function normalizeRoot(root: string): string {
  const trimmed = root.trim().replace(/\/+$/, "");
  if (!trimmed.startsWith("/")) return "";
  const parts: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return "/" + parts.join("/");
}

/**
 * Resolves a Markdown image/link `src` against the thread's project root.
 * - `http:` / `https:` -> `{ kind: "remote" }` (keeps existing click-to-load rule!)
 * - `file://`, in-project absolute path, or relative path -> `{ kind: "project", relativePath, name }`
 * - Out-of-project paths, `.git`, `.env*`, private keys, scratch threads, or unsafe schemes -> `{ kind: "denied", ... }`
 * Never returns absolute host paths or usernames!
 */
export function resolveProjectImagePath(
  rawSrc: string,
  projectRoot: string,
  options?: { scratch?: boolean; baseDir?: string },
): ProjectImageResolution {
  const trimmed = rawSrc.trim();
  if (!trimmed) return { kind: "denied", reason: "invalid_path", message: "路径无效，无法读取" };
  if (/^https?:/i.test(trimmed)) return { kind: "remote" };
  if (/^(?:data|javascript|vbscript|blob|about|mailto):/i.test(trimmed)) {
    return { kind: "denied", reason: "unsupported_scheme", message: "不支持的资源协议，已拒绝加载" };
  }

  let candidate = trimmed;
  // Strip optional query/fragment (e.g. ?v=1 or #hash) only after checking scheme
  const hashIdx = candidate.indexOf("#");
  if (hashIdx >= 0) candidate = candidate.slice(0, hashIdx);
  const queryIdx = candidate.indexOf("?");
  if (queryIdx >= 0) candidate = candidate.slice(0, queryIdx);

  if (/^file:/i.test(candidate)) {
    // Only allow local file:///... or file://localhost/...
    if (/^file:\/\/localhost\//i.test(candidate)) {
      candidate = candidate.slice("file://localhost".length);
    } else if (/^file:\/\/\//i.test(candidate)) {
      candidate = candidate.slice("file://".length);
    } else {
      return { kind: "denied", reason: "outside_project", message: "目录外路径，无法读取" };
    }
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return { kind: "denied", reason: "invalid_path", message: "路径编码无效，无法读取" };
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    return { kind: "denied", reason: "unsupported_scheme", message: "不支持的资源协议，已拒绝加载" };
  } else if (candidate.includes("%")) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      // Keep raw string if literal '%' (e.g. `100% chart.png`)
    }
  }

  if (!candidate || /[\u0000-\u001f\u007f]/.test(candidate) || candidate.includes("\\")) {
    return { kind: "denied", reason: "invalid_path", message: "路径包含非法字符，无法读取" };
  }
  if (options?.scratch) {
    return { kind: "denied", reason: "scratch", message: "临时线程无项目目录，无法读取" };
  }

  let relativeRaw: string;
  if (candidate.startsWith("/") || candidate.startsWith("~/") || candidate === "~") {
    const normRoot = normalizeRoot(projectRoot);
    if (!normRoot || candidate.startsWith("~")) {
      return { kind: "denied", reason: "outside_project", message: "目录外路径，无法读取" };
    }
    const normCandidate = normalizeRoot(candidate);
    const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
    if (!normCandidate || !normCandidate.startsWith(prefix)) {
      return { kind: "denied", reason: "outside_project", message: "目录外路径，无法读取" };
    }
    relativeRaw = normCandidate.slice(prefix.length);
  } else {
    const base = options?.baseDir?.trim().replace(/^\/+|\/+$/g, "");
    relativeRaw = base ? `${base}/${candidate}` : candidate;
  }

  const segments = normalizeRelativeSegments(relativeRaw);
  if (!segments || segments.length === 0) {
    return { kind: "denied", reason: "outside_project", message: "目录外路径，无法读取" };
  }
  if (segments.some(isDeniedProjectComponent)) {
    return { kind: "denied", reason: "protected", message: "受保护文件，禁止读取" };
  }
  const relativePath = segments.join("/");
  if (new TextEncoder().encode(relativePath).length > 4096) {
    return { kind: "denied", reason: "invalid_path", message: "路径过长，无法读取" };
  }
  return { kind: "project", relativePath, name: segments[segments.length - 1]! };
}
